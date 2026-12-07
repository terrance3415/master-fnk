import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import { encryptBlobChunked } from "../web/src/blobs.mjs";
import {
  createFilmKey, createVault, decryptBytes, encryptBytes, generatePhrase, migrateLibrary,
  MigrationStorageError, migrationStorageWrite, openFilmKey, recover, unlock,
} from "../web/src/vault.mjs";

const FAST = { N: 1024, r: 8, p: 1, dkLen: 32 };
const encode = (text) => new TextEncoder().encode(text);
const clone = (value) => structuredClone(value);
const ids = (project) => [
  ...(project.clips || []).map((clip) => clip.fileId),
  project.music?.fileId,
  project.output?.fileId,
].filter(Boolean);

async function fixture() {
  const phrase = generatePhrase();
  const created = await createVault("full-password", phrase, FAST);
  const storage = new Map();
  const plain = {
    shared: encode("shared legacy video"),
    music: encode("music"),
    output: new Uint8Array(1024 * 1024 + 19).fill(87),
  };
  storage.set("file:shared", await encryptBytes(created.vaultKey, plain.shared));
  storage.set("file:music", await encryptBytes(created.vaultKey, plain.music));
  const meta = await encryptBlobChunked(created.vaultKey, new Blob([plain.output], { type: "video/mp4" }), async (i, part) => {
    storage.set(`file:output:${i}`, part);
  });
  storage.set("file:output:meta", meta);
  const projects = [
    { id: "one", clips: [{ fileId: "shared" }, { fileId: "shared" }], music: { fileId: "music" }, output: { fileId: "output" } },
    { id: "two", clips: [{ fileId: "shared" }], music: null, output: null },
  ];
  return { phrase, created, storage, plain, projects };
}

function harness(fixture, failAt = Infinity, timing = "before") {
  const storage = new Map([...fixture.storage].map(([key, value]) => [key, clone(value)]));
  let library = clone(fixture.projects);
  let writes = 0;
  const journalKey = "migration:slot";
  async function write(action) {
    writes++;
    if (writes === failAt && timing === "before") throw new Error("crash");
    action();
    if (writes === failAt && timing === "after") throw new Error("crash");
  }
  const options = {
    vaultKey: fixture.created.vaultKey, journalKey,
    get: async (key) => clone(storage.get(key)),
    set: async (key, value) => write(() => storage.set(key, clone(value))),
    del: async (key) => write(() => {
      if (key.startsWith("file:")) {
        const oldId = key.split(":")[1];
        assert.ok(!library.some((project) => ids(project).includes(oldId)), `still referenced: ${oldId}`);
      }
      storage.delete(key);
    }),
    saveLibrary: async (next) => migrationStorageWrite(() => write(() => { library = clone(next); })),
  };
  return { storage, options, get library() { return clone(library); }, get writes() { return writes; } };
}

async function verify(fixture, h) {
  const projects = h.library;
  assert.equal(projects.length, 2);
  assert.notEqual(projects[0].clips[0].fileId, projects[1].clips[0].fileId);
  assert.equal(projects[0].clips[0].fileId, projects[0].clips[1].fileId);
  for (const project of projects) {
    const filmKey = await openFilmKey(fixture.created.vaultKey, project.filmKey);
    const file = h.storage.get(`file:${project.clips[0].fileId}`);
    assert.deepEqual(await decryptBytes(filmKey, file), fixture.plain.shared);
    await assert.rejects(() => decryptBytes(fixture.created.vaultKey, file));
  }
  const filmKey = await openFilmKey(fixture.created.vaultKey, projects[0].filmKey);
  const otherKey = await openFilmKey(fixture.created.vaultKey, projects[1].filmKey);
  await assert.rejects(() => decryptBytes(otherKey, h.storage.get(`file:${projects[0].clips[0].fileId}`)));
  assert.deepEqual(await decryptBytes(filmKey, h.storage.get(`file:${projects[0].music.fileId}`)), fixture.plain.music);
  const outputId = projects[0].output.fileId;
  const meta = h.storage.get(`file:${outputId}:meta`);
  assert.deepEqual(meta, fixture.storage.get("file:output:meta"));
  const pieces = [];
  for (let i = 0; i < meta.chunks; i++) pieces.push(await decryptBytes(filmKey, h.storage.get(`file:${outputId}:${i}`)));
  assert.deepEqual(Buffer.concat(pieces.map((piece) => Buffer.from(piece))), Buffer.from(fixture.plain.output));
  for (const old of ["file:shared", "file:music", "file:output:0", "file:output:1", "file:output:meta"]) {
    assert.equal(h.storage.has(old), false, old);
  }
  assert.equal(h.storage.has("migration:slot"), false);
}

test("migration resumes before and after every write, including shared and chunked files", async () => {
  const f = await fixture();
  const baseline = harness(f);
  await migrateLibrary({ ...baseline.options, projects: baseline.library });
  await verify(f, baseline);
  const count = baseline.writes;
  for (const timing of ["before", "after"]) {
    for (let failAt = 1; failAt <= count; failAt++) {
      const h = harness(f, failAt, timing);
      await assert.rejects(() => migrateLibrary({ ...h.options, projects: h.library }), /crash/, `${timing} ${failAt}`);
      await migrateLibrary({ ...h.options, projects: h.library });
      await verify(f, h);
      assert.deepEqual(await migrateLibrary({ ...h.options, projects: h.library }), h.library);
    }
  }
});

test("migration verifies stored ciphertext before switching and leaves originals on errors", async () => {
  const f = await fixture();
  const h = harness(f);
  const set = h.options.set;
  h.options.set = async (key, value) => {
    if (key.startsWith("file:") && value.ct) {
      value.ct = new Uint8Array(value.ct);
      value.ct[0] ^= 1;
    }
    await set(key, value);
  };
  await assert.rejects(() => migrateLibrary({ ...h.options, projects: h.library }));
  assert.deepEqual(h.library, f.projects);
  assert.ok(h.storage.has("file:shared"));
  h.options.set = set;
  await migrateLibrary({ ...h.options, projects: h.library });
  await verify(f, h);

  const missing = harness(f);
  missing.storage.delete("file:output:1");
  await assert.rejects(() => migrateLibrary({ ...missing.options, projects: missing.library }));
  assert.deepEqual(missing.library, f.projects);
  assert.ok(missing.storage.has("file:shared"));
});

test("encrypted per-slot journal and full and recovery keys protect migrated films", async () => {
  const f = await fixture();
  const h = harness(f, 2);
  await assert.rejects(() => migrateLibrary({ ...h.options, projects: h.library }), /crash/);
  const journal = h.storage.get("migration:slot");
  assert.ok(journal);
  assert.equal(JSON.stringify(journal).includes("shared"), false);
  const otherKey = crypto.getRandomValues(new Uint8Array(32));
  await assert.rejects(() => migrateLibrary({ ...h.options, projects: h.library, vaultKey: otherKey }));
  await migrateLibrary({ ...h.options, projects: h.library });
  const password = await unlock(f.created.record, "full-password", 0);
  const recovered = await recover(f.created.record, f.phrase.join(" "), "new-password", 0);
  const fullKey = await openFilmKey(password.vaultKey, h.library[0].filmKey);
  const recoveryKey = await openFilmKey(recovered.vaultKey, h.library[0].filmKey);
  assert.deepEqual(fullKey, recoveryKey);
  await assert.rejects(() => openFilmKey(otherKey, h.library[0].filmKey));
  await verify(f, h);
});

test("originals referenced by any already migrated project are retained", async () => {
  const f = await fixture();
  f.projects[1].filmKey = { iv: "already", ct: "migrated" };
  const h = harness(f);
  await migrateLibrary({ ...h.options, projects: h.library });
  assert.ok(h.storage.has("file:shared"));
  assert.equal(h.library[1].clips[0].fileId, "shared");
  assert.notEqual(h.library[0].clips[0].fileId, "shared");
  assert.equal(h.storage.has("file:music"), false);
  assert.equal(h.storage.has("file:output:meta"), false);
});

test("invalid chunk sizes and failed journal readback never switch references", async () => {
  const f = await fixture();
  const h = harness(f);
  h.storage.get("file:output:meta").bytes++;
  await assert.rejects(() => migrateLibrary({ ...h.options, projects: h.library }), /invalid size/);
  assert.deepEqual(h.library, f.projects);
  assert.ok(h.storage.has("file:output:0"));
  assert.ok(h.storage.has("file:output:1"));

  const lost = harness(f);
  const set = lost.options.set;
  lost.options.set = async (key, value) => {
    if (key !== "migration:slot") await set(key, value);
  };
  await assert.rejects(() => migrateLibrary({ ...lost.options, projects: lost.library }), /journal could not be saved/);
  assert.deepEqual(lost.library, f.projects);
  assert.ok(lost.storage.has("file:shared"));
});

async function assertReadable(f, h, key) {
  for (const project of h.library) {
    const filmKey = project.filmKey ? await openFilmKey(key, project.filmKey) : key;
    const data = h.storage.get(`file:${project.clips[0].fileId}`);
    assert.deepEqual(await decryptBytes(filmKey, data), f.plain.shared);
  }
}

test("journal and blob write failures pause with readable mixed films and resume on full and recovery unlock", async () => {
  for (const fail of ["journal-before", "journal-after", "blob", "library-after"]) {
    for (const credential of ["full", "recovery"]) {
      const f = await fixture();
      const h = harness(f);
      let journals = 0;
      let failed = false;
      const set = h.options.set;
      const save = h.options.saveLibrary;
      h.options.set = async (key, value) => {
        if (key === "migration:slot") journals++;
        const shouldFail = !failed && journals === 2 &&
          ((key === "migration:slot" && fail.startsWith("journal")) ||
           (key.startsWith("file:") && fail === "blob"));
        if (shouldFail) {
          failed = true;
          if (fail === "journal-after") await set(key, value);
          throw new DOMException("storage full", "QuotaExceededError");
        }
        await set(key, value);
      };
      h.options.saveLibrary = async (projects) => {
        await save(projects);
        if (!failed && journals === 2 && fail === "library-after") {
          failed = true;
          await migrationStorageWrite(() => { throw new Error("I/O failure"); });
        }
      };
      await assert.rejects(() => migrateLibrary({ ...h.options, projects: h.library }), MigrationStorageError);
      assert.equal(failed, true, fail);
      if (fail !== "library-after") assert.ok(h.library[0].filmKey && !h.library[1].filmKey);
      const opened = credential === "full"
        ? await unlock(f.created.record, "full-password", 0)
        : await recover(f.created.record, f.phrase.join(" "), "new-password", 0);
      await assertReadable(f, h, opened.vaultKey);
      await migrateLibrary({ ...h.options, projects: h.library, vaultKey: opened.vaultKey });
      await verify(f, h);
    }
  }
});

test("a stale journal is abandoned without deleting files referenced by later edits", async () => {
  for (const change of ["references", "deleted", "switched"]) {
    const f = await fixture();
    const h = harness(f, change === "switched" ? 7 : 2, change === "switched" ? "after" : "before");
    await assert.rejects(() => migrateLibrary({ ...h.options, projects: h.library }));
    const edited = h.library;
    if (change === "deleted") edited.shift();
    else if (change === "references") edited[0].clips.pop();
    else {
      assert.ok(edited[0].filmKey);
      edited[0].clips.pop();
    }
    await h.options.saveLibrary(edited);
    await migrateLibrary({ ...h.options, projects: h.library });
    for (const project of h.library) {
      const key = await openFilmKey(f.created.vaultKey, project.filmKey);
      assert.deepEqual(await decryptBytes(key, h.storage.get(`file:${project.clips[0].fileId}`)), f.plain.shared);
    }
  }
});

test("decrypt, journal verification and read errors are not classified as storage write failures", async () => {
  const f = await fixture();
  const h = harness(f, 2);
  await assert.rejects(() => migrateLibrary({ ...h.options, projects: h.library }), MigrationStorageError);
  h.storage.get("migration:slot").ct[0] ^= 1;
  await assert.rejects(() => migrateLibrary({ ...h.options, projects: h.library }),
    (error) => error.code === "decrypt" && !(error instanceof MigrationStorageError));
  const readFailure = harness(f);
  readFailure.options.get = async () => { throw new Error("read I/O failure"); };
  await assert.rejects(() => migrateLibrary({ ...readFailure.options, projects: readFailure.library }),
    (error) => error.message === "read I/O failure" && !(error instanceof MigrationStorageError));
});

test("loadLibrary opens a mixed library read-only after failed writes and resumes after recovery", async () => {
  const source = await readFile(new URL("../web/src/main.js", import.meta.url), "utf8");
  const start = source.indexOf("async function loadLibrary() {");
  const end = source.indexOf('\nwindow.addEventListener("beforeinstallprompt"', start);
  assert.ok(start >= 0 && end > start);
  for (const failedKey of ["journal", "blob"]) {
    const f = await fixture();
    const film = await createFilmKey(f.created.vaultKey);
    f.storage.set("file:modern", await encryptBytes(film.key, f.plain.shared));
    const projects = [
      { id: "modern", filmKey: film.fullWrap, clips: [{ fileId: "modern" }] },
      { id: "legacy", clips: [{ fileId: "shared" }] },
    ];
    const slot = f.created.slotId;
    const libKey = `lib:${slot}`;
    f.storage.set(libKey, await encryptBytes(f.created.vaultKey,
      encode(JSON.stringify({ projects, people: [{ name: "Person" }] }))));
    const state = { limited: false, record: f.created.record, slotId: slot,
      vaultKey: f.created.vaultKey, migrationPaused: false };
    let fail = true;
    const get = async (key) => clone(f.storage.get(key));
    const set = async (key, value) => {
      if (fail && (failedKey === "journal" ? key.startsWith("migration:") : key.startsWith("file:"))) {
        throw new DOMException("storage full", "QuotaExceededError");
      }
      f.storage.set(key, clone(value));
    };
    const del = async (key) => { f.storage.delete(key); };
    const load = new Function("state", "kvGet", "kvSet", "kvDel", "libraryKey", "decryptBytes",
      "encryptBytes", "migrateLibrary", "MigrationStorageError", "migrationStorageWrite",
      `${source.slice(start, end)}; return loadLibrary;`)(
      state, get, set, del, () => libKey, decryptBytes, encryptBytes, migrateLibrary,
      MigrationStorageError, migrationStorageWrite);
    const full = await unlock(f.created.record, "full-password", 0);
    state.vaultKey = full.vaultKey;
    await load();
    assert.equal(state.migrationPaused, true);
    assert.deepEqual(state.people, [{ name: "Person" }]);
    assert.ok(state.library[0].filmKey);
    assert.ok(!state.library[1].filmKey);
    for (const project of state.library) {
      const key = project.filmKey ? await openFilmKey(full.vaultKey, project.filmKey) : full.vaultKey;
      assert.deepEqual(await decryptBytes(key, await get(`file:${project.clips[0].fileId}`)), f.plain.shared);
    }
    fail = false;
    state.migrationPaused = false;
    const recovered = await recover(f.created.record, f.phrase.join(" "), "new-password", 0);
    state.vaultKey = recovered.vaultKey;
    await load();
    assert.equal(state.migrationPaused, false);
    assert.ok(state.library.every((project) => project.filmKey));
    for (const project of state.library) {
      const key = await openFilmKey(recovered.vaultKey, project.filmKey);
      assert.deepEqual(await decryptBytes(key, await get(`file:${project.clips[0].fileId}`)), f.plain.shared);
    }
  }
});

test("paused library ignores a retained tag filter so every film remains visible", async () => {
  const source = await readFile(new URL("../web/src/main.js", import.meta.url), "utf8");
  const start = source.indexOf("  library() {");
  const end = source.indexOf('  "limited-film"() {', start);
  assert.ok(start >= 0 && end > start);
  const state = {
    limited: false, migrationPaused: true, tagQuery: "unmatched",
    library: [
      { id: "one", name: "Migrated film", clips: [], filmKey: { iv: "iv", ct: "ct" } },
      { id: "two", name: "Legacy film", clips: [] },
    ],
    homeTheme: "jean", people: [],
  };
  const render = new Function("state", "esc", "installCard", "nativeGallery", "matchesTags",
    `return ({${source.slice(start, end)}}).library();`);
  const html = render(state, String, () => "", () => false, () => false);
  assert.match(html, /Migrated film/);
  assert.match(html, /Legacy film/);
  assert.match(html, /read-only/);
  state.migrationPaused = false;
  const filtered = render(state, String, () => "", () => false, () => false);
  assert.doesNotMatch(filtered, /Migrated film|Legacy film/);
});
