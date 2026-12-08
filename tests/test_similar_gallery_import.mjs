import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import { galleryKey, importBatches, similarFilms, totalBytes } from "../web/src/gallery.mjs";
import { decryptBlobChunked, decryptToSink, encryptBlobChunked } from "../web/src/blobs.mjs";
import { createFilmKey, decryptBytes, encryptBytes, openFilmKey } from "../web/src/vault.mjs";

const source = await readFile(new URL("../web/src/main.js", import.meta.url), "utf8");
const section = (start, end) => source.slice(source.indexOf(start), source.indexOf(end, source.indexOf(start)));
const importSource = section("async function rememberGalleryFile(", "\nfunction blobFor(");
const inspectSource = section("function inspectFile(", "\nasync function loadLibrary(");
const handlerSource = section('  async "similar-import"()', '  async "share-locked"()');
const galleryHandlerSource = section('  async "gallery-import"()', '  async "find-duplicates"()');
const writeQueueSource = section("let vaultWrites = Promise.resolve();", "\nasync function persistNow()");
const guardsSource = section('const limitedActions =', '\nfunction fileName(');
const factory = new Function("env", `
  const { state, freeStorageBytes, spaceMessage, totalBytes, loadGalleryCache, stayAwake,
    knownPrints, paint, fetch, galleryUrl, File, fingerprint, filmKeyFor, encryptBytes,
    encryptBlobChunked, decryptBlobChunked, decryptToSink, decryptBytes, openFilmKey,
    kvGet, kvSet, kvDel, deleteStored, libraryKey, persistNow,
    galleryKey, friendly, importBatches, blankDraft, similarFilms, hydrate, upsert,
    document, URL, navigator } = env;
  let sessionGeneration = 0;
  ${writeQueueSource}
  ${inspectSource}
  ${importSource}
  const actions = env.actions;
  ${guardsSource}
  return { rememberGalleryFile, importGalleryVideos, action: { ${handlerSource} }["similar-import"],
    galleryAction: { ${galleryHandlerSource} }["gallery-import"], actions, persist };
`);

async function harness({ items, groups, selected, failure, duplicate = new Set(), missingAnchor = false, lowSpace = false, inspectFailure, failWriteSuffix, failPersistAfterCommit = false, failPersistBeforeCommit = false, failReload = false, partialCommit = false, largeAnchor = false, failAnchorChunk = false, beforePersist }) {
  const vaultKey = crypto.getRandomValues(new Uint8Array(32));
  const store = new Map();
  const state = {
    vaultKey, library: [], blobs: new Map(), galleryCache: {}, screen: "similar", error: "",
    similar: { groups, selected: new Set(selected) },
  };
  let peak = 0;
  let activeUrls = 0;
  let peakUrls = 0;
  const urls = new Map();
  let persisted;
  let actionWrites = 0;
  let reads = 0;
  const nativeSet = state.blobs.set.bind(state.blobs);
  state.blobs.set = (key, blob) => {
    nativeSet(key, blob);
    peak = Math.max(peak, new Set(state.blobs.values()).size);
    return state.blobs;
  };
  for (const group of groups) {
    if (!group.clip || state.library.some((p) => p.id === group.clip.projectId)) continue;
    const key = await createFilmKey(vaultKey);
    if (largeAnchor) {
      const file = new Blob([new Uint8Array(33 * 1024 * 1024).fill(17)], { type: "video/mp4" });
      const meta = await encryptBlobChunked(key.key, file, async (i, part) => store.set(`${group.clip.fileId}:${i}`, part));
      store.set(`${group.clip.fileId}:meta`, meta);
    } else {
      const file = new TextEncoder().encode(`anchor ${group.clip.fileId}`);
      store.set(group.clip.fileId, await encryptBytes(key.key, file));
    }
    key.key.fill(0);
    state.library.push({ id: group.clip.projectId, filmKey: key.fullWrap, clips: [group.clip] });
  }
  const originalLibrary = structuredClone(state.library);
  const env = {
    state, totalBytes, galleryKey, importBatches, similarFilms, File,
    freeStorageBytes: async () => null, spaceMessage: () => lowSpace ? "Not enough space for that video" : null,
    loadGalleryCache: async () => ({}), stayAwake: async () => {},
    knownPrints: () => new Set(duplicate), paint: () => {},
    galleryUrl: (id) => id,
    fetch: async (id) => {
      reads++;
      if (id === failure) return { ok: false };
      return { ok: true, blob: async () => new Blob([new Uint8Array(65536).fill(id % 251)]) };
    },
    fingerprint: async (file) => file.name,
    filmKeyFor: async (project) => {
      if (project.filmKey) return openFilmKey(vaultKey, project.filmKey);
      const created = await createFilmKey(vaultKey);
      project.filmKey = created.fullWrap;
      return created.key;
    },
    encryptBytes, decryptBytes, openFilmKey, encryptBlobChunked, decryptBlobChunked, decryptToSink,
    libraryKey: () => "library",
    kvGet: async (key) => {
      if (key === "library") {
        if (failReload) throw new Error("reload failed");
        return encryptBytes(vaultKey, new TextEncoder().encode(JSON.stringify({ projects: persisted || originalLibrary, people: [] })));
      }
      const id = key.slice(5);
      if ((missingAnchor === true && id.startsWith("anchor-")) || (missingAnchor && id.startsWith(`${missingAnchor}:`)) || id === missingAnchor) throw new Error("anchor missing");
      if (failAnchorChunk && id === "anchor-1:1") throw new Error("anchor chunk failed");
      return store.get(id);
    },
    kvSet: async (key, value) => {
      store.set(key.slice(5), value);
      if (failWriteSuffix && key.endsWith(failWriteSuffix)) throw new Error("storage write failed");
    },
    kvDel: async (key) => { store.delete(key.slice(5)); },
    deleteStored: async (id) => {
      const meta = store.get(`${id}:meta`);
      for (let index = 0; index < (meta?.chunks || 0); index++) store.delete(`${id}:${index}`);
      store.delete(`${id}:meta`);
      store.delete(id);
    },
    hydrate: async (project) => {
      assert.ok(project.name?.startsWith("Similar clips"), "anchors must not use normal hydration");
      const clip = project.clips[0];
      if (state.blobs.has(clip.fileId)) return;
      if (store.has(`${clip.fileId}:meta`)) return;
      const key = await openFilmKey(vaultKey, project.filmKey);
      try {
        state.blobs.set(clip.fileId, new Blob([await decryptBytes(key, store.get(clip.fileId))]));
      } finally { key.fill(0); }
    },
    blankDraft: () => ({ id: crypto.randomUUID(), clips: [], music: null, output: null }),
    upsert: (project) => state.library.unshift(structuredClone(project)),
    persistNow: async () => {
      if (state.migrationPaused) throw new Error("Writable full vault access is required.");
      if (beforePersist) await beforePersist();
      if (failPersistBeforeCommit) throw new Error("persistence failure");
      persisted = structuredClone(partialCommit ? state.library.filter((p) => p.name === "Similar clips 1" || p.id.startsWith("owner-")) : state.library);
      if (failPersistAfterCommit) throw new Error("ambiguous persistence failure");
    },
    actions: {
      "delete-project": () => { actionWrites++; },
      "limited-code": () => { actionWrites++; },
      "new-film": () => { actionWrites++; },
      "lock": () => {},
    },
    friendly: (error) => error.message,
    navigator: { storage: { getDirectory: () => { throw new Error("unexpected OPFS access"); } } },
    document: {
      createElement: () => ({
        duration: 2, videoWidth: 640, videoHeight: 480,
        set src(value) { queueMicrotask(() => urls.get(value)?.name === inspectFailure ? this.onerror() : this.onloadedmetadata()); },
      }),
    },
    URL: {
      createObjectURL: (file) => { activeUrls++; peakUrls = Math.max(peakUrls, activeUrls); urls.set("blob:test", file); return "blob:test"; },
      revokeObjectURL: (url) => { activeUrls--; urls.delete(url); },
    },
  };
  const { action, galleryAction, rememberGalleryFile, actions, persist } = factory(env);
  return { state, store, vaultKey, action, actions, persist, galleryAction, rememberGalleryFile, stats: () => ({ peak, peakUrls, activeUrls, reads, persisted, actionWrites }) };
}

const item = (id) => ({ id, key: `${id}:1`, modified: 1, name: `video-${id}.mp4` });
const anchor = (id) => ({ fileId: `anchor-${id}`, id: `clip-${id}`, projectId: `owner-${id}`, projectName: "Original", type: "video/mp4" });

test("large similar import retains at most one temporary file and encrypts directly for each film", async () => {
  const items = Array.from({ length: 160 }, (_, i) => item(i + 1));
  const groups = [{ clip: anchor(1), matches: items.slice(0, 79) }, { clip: anchor(2), matches: items.slice(79) }];
  const h = await harness({ items, groups, selected: items.map((x) => x.key) });
  await h.action();
  const { peak, peakUrls, activeUrls, persisted, reads } = h.stats();
  assert.equal(reads, 160);
  assert.equal(peak, 1, "the editor hydration is simulated with one file");
  assert.equal(peakUrls, 1);
  assert.equal(activeUrls, 0);
  assert.equal(h.state.blobs.size, 1, "opening the first film hydrates one file in this harness");
  const films = persisted.filter((project) => project.name?.startsWith("Similar clips")).reverse();
  assert.deepEqual(films.map((film) => film.clips.length), [...Array(20).fill(8), 2]);
  const ordered = films.flatMap((film) => film.clips);
  assert.equal(ordered[0].id, "clip-1");
  assert.equal(ordered[80].id, "clip-2");
  const firstKey = await openFilmKey(h.vaultKey, films[0].filmKey);
  const secondKey = await openFilmKey(h.vaultKey, films[1].filmKey);
  for (const film of films) {
    const key = await openFilmKey(h.vaultKey, film.filmKey);
    for (const clip of film.clips) {
      const ciphertext = h.store.get(clip.fileId);
      const plaintext = await decryptBytes(key, ciphertext);
      assert.ok(plaintext.length > 0);
      await assert.rejects(() => decryptBytes(h.vaultKey, ciphertext));
    }
    key.fill(0);
  }
  await assert.rejects(() => decryptBytes(secondKey, h.store.get(films[0].clips[1].fileId)));
  assert.notDeepEqual(firstKey, secondKey);
  assert.ok(h.store.has("anchor-1"), "original anchor remains intact");
  firstKey.fill(0);
  secondKey.fill(0);
});

test("selection, repeated matches, duplicate skips and read failures keep the existing ordering", async () => {
  const items = Array.from({ length: 12 }, (_, i) => item(i + 1));
  const groups = [
    { clip: anchor(1), matches: items.slice(0, 6) },
    { clip: anchor(1), matches: [items[0], ...items.slice(6)] },
    { clip: anchor(2), matches: [] },
  ];
  const h = await harness({ items, groups, selected: items.filter((x) => x.id !== 2).map((x) => x.key), duplicate: new Set(["video-3.mp4"]), failure: 12 });
  await h.action();
  const films = h.stats().persisted.filter((project) => project.name?.startsWith("Similar clips")).reverse();
  assert.deepEqual(films.flatMap((film) => film.clips.map((clip) => clip.sourceKey || clip.id)),
    ["clip-1", "1:1", "4:1", "5:1", "6:1", "7:1", "8:1", "9:1", "10:1", "11:1", "clip-2"]);
  for (const film of films) {
    const key = await openFilmKey(h.vaultKey, film.filmKey);
    for (const clip of film.clips) {
      const plaintext = await decryptBytes(key, h.store.get(clip.fileId));
      if (clip.sourceKey) assert.equal(plaintext[0], Number(clip.sourceKey.split(":")[0]));
      await assert.rejects(() => decryptBytes(h.vaultKey, h.store.get(clip.fileId)));
    }
    key.fill(0);
  }
  assert.match(h.state.error, /Imported 9 of 11/);
  assert.equal(h.stats().activeUrls, 0);
  assert.ok(h.store.has("anchor-1"));
});

test("single successful import becomes an Imported film; anchor copy failure never saves a broken film", async () => {
  const items = [item(1), item(2)];
  const h = await harness({ items, groups: [{ clip: null, matches: items }], selected: items.map((x) => x.key), failure: 2 });
  await h.action();
  const film = h.stats().persisted.find((project) => project.name?.startsWith("Imported "));
  const key = await openFilmKey(h.vaultKey, film.filmKey);
  assert.ok((await decryptBytes(key, h.store.get(film.clips[0].fileId))).length);
  assert.match(h.state.error, /Imported 1 of 2/);

  const broken = await harness({ items, groups: [{ clip: anchor(1), matches: items }, { clip: anchor(2), matches: [] }], selected: items.map((x) => x.key), missingAnchor: "anchor-2" });
  await broken.action();
  assert.equal(broken.stats().persisted, undefined);
  assert.equal(broken.state.library.length, 2);
  assert.ok(broken.store.has("anchor-1"));
  assert.ok(broken.store.has("anchor-2"));
  assert.equal(broken.store.size, 2, "failed anchor copy removes imported and previously copied ciphertext");
  assert.match(broken.state.error, /anchor missing/);
});

test("low space and metadata errors stop safely without retaining object URLs", async () => {
  const items = [item(1), item(2), item(3)];
  const groups = [{ clip: null, matches: items }];
  const low = await harness({ items, groups, selected: items.map((x) => x.key), lowSpace: true });
  await low.action();
  assert.equal(low.stats().reads, 0);
  assert.equal(low.stats().persisted, undefined);
  assert.equal(low.stats().activeUrls, 0);
  assert.match(low.state.error, /Not enough space/);
  const bad = await harness({ items, groups, selected: items.map((x) => x.key), inspectFailure: "video-2.mp4" });
  await bad.action();
  assert.equal(bad.stats().reads, 2);
  assert.equal(bad.stats().activeUrls, 0);
  assert.match(bad.state.error, /could not be opened.*Imported 1 of 3/);
  assert.equal(bad.stats().persisted.find((project) => project.name?.startsWith("Imported ")).clips.length, 1);
});

test("failed chunk and metadata writes remove all attempted ciphertext", async () => {
  for (const suffix of [":1", ":meta"]) {
    const h = await harness({ items: [], groups: [], selected: [], failWriteSuffix: suffix });
    const file = new File([new Uint8Array(9 * 1024 * 1024)], "large.mp4", { type: "video/mp4" });
    await assert.rejects(() => h.rememberGalleryFile(file, h.vaultKey), /storage write failed/);
    assert.equal(h.store.size, 0, suffix);
    assert.equal(h.state.blobs.size, 0);
  }
});

test("ambiguous library commit never removes potentially committed media", async () => {
  const items = [item(1), item(2)];
  const h = await harness({ items, groups: [{ clip: anchor(1), matches: items }], selected: items.map((x) => x.key), failPersistAfterCommit: true });
  await h.action();
  const film = h.stats().persisted.find((project) => project.name === "Similar clips");
  const key = await openFilmKey(h.vaultKey, film.filmKey);
  for (const clip of film.clips) assert.ok((await decryptBytes(key, h.store.get(clip.fileId))).length);
  assert.ok(h.store.has("anchor-1"));
  assert.equal(h.state.screen, "library");
  assert.match(h.state.error, /ambiguous persistence failure/);
  assert.ok(h.state.library.some((p) => p.id === film.id));
  key.fill(0);
});

test("failed persistence removes only confirmed unreferenced files, including the single-import path", async () => {
  const items = [item(1), item(2)];
  for (const single of [false, true]) {
    const groups = [{ clip: single ? null : anchor(1), matches: items }];
    const h = await harness({ items, groups, selected: items.map((x) => x.key), failure: single ? 2 : undefined, failPersistBeforeCommit: true });
    await h.action();
    assert.equal(h.state.screen, "library");
    assert.match(h.state.error, /persistence failure/);
    assert.equal(h.state.library.length, single ? 0 : 1);
    assert.equal(h.store.size, single ? 0 : 1);
    if (!single) assert.ok(h.store.has("anchor-1"));
  }
});

test("failed durable reload preserves all potentially committed files", async () => {
  const items = [item(1), item(2)];
  const h = await harness({ items, groups: [{ clip: anchor(1), matches: items }], selected: items.map((x) => x.key), failPersistAfterCommit: true, failReload: true });
  await h.action();
  const film = h.stats().persisted.find((project) => project.name === "Similar clips");
  assert.equal(h.state.screen, "library");
  assert.match(h.state.error, /ambiguous persistence failure/);
  assert.equal(h.state.migrationPaused, true);
  assert.equal(h.state.galleryReloadRequired, true);
  assert.match(h.state.error, /read-only/);
  assert.equal(h.state.library.length, 1, "do not show unverified in-memory imports");
  const key = await openFilmKey(h.vaultKey, film.filmKey);
  for (const clip of film.clips) assert.ok((await decryptBytes(key, h.store.get(clip.fileId))).length);
  assert.ok(h.store.has("anchor-1"));
  key.fill(0);
});

test("queued and forged writes are blocked when ambiguous save readback fails", async () => {
  let releasePersist;
  let started;
  const entered = new Promise((resolve) => { started = resolve; });
  const gate = new Promise((resolve) => { releasePersist = resolve; });
  const items = [item(1), item(2)];
  const h = await harness({
    items, groups: [{ clip: anchor(1), matches: items }], selected: items.map((x) => x.key),
    failPersistAfterCommit: true, failReload: true,
    beforePersist: async () => { started(); await gate; },
  });
  const importing = h.action();
  await entered;
  const queuedPersist = h.persist().then(() => null, (err) => err);
  const queuedDelete = h.actions["delete-project"]();
  const queuedLimitedCode = h.actions["limited-code"]();
  releasePersist();
  await importing;
  assert.match((await queuedPersist).message, /Writable full vault access/);
  await queuedDelete;
  await queuedLimitedCode;
  h.actions["new-film"]();
  h.actions["delete-project"]();
  assert.equal(h.stats().actionWrites, 0);
  assert.equal(h.state.migrationPaused, true);
  const film = h.stats().persisted.find((project) => project.name === "Similar clips");
  assert.ok(film);
  const key = await openFilmKey(h.vaultKey, film.filmKey);
  for (const clip of film.clips) assert.ok((await decryptBytes(key, h.store.get(clip.fileId))).length);
  key.fill(0);

  const realPersistNow = new Function("state", `
    ${section("async function persistNow()", "\nasync function limitedRecord(")}
    return persistNow;
  `)(h.state);
  await assert.rejects(() => realPersistNow(), /Writable full vault access/);
  h.state.previewUrls = [];
  const clearSession = new Function("state", "URL", `
    let sessionGeneration = 0;
    ${section("function clearSession()", "\nfunction readPasswords(")}
    return clearSession;
  `)(h.state, { revokeObjectURL() {} });
  clearSession();
  assert.equal(h.state.galleryReloadRequired, false);
  assert.equal(h.state.vaultKey, null);
  await assert.rejects(() => realPersistNow(), /Writable full vault access/);
});

test("durable references protect committed files while unreferenced copies are removed", async () => {
  const items = Array.from({ length: 10 }, (_, i) => item(i + 1));
  const h = await harness({
    items, groups: [{ clip: anchor(1), matches: items }], selected: items.map((x) => x.key),
    failPersistAfterCommit: true, partialCommit: true,
  });
  await h.action();
  const film = h.state.library.find((project) => project.name === "Similar clips 1");
  assert.equal(film.clips.length, 8);
  assert.equal(h.store.size, 9, "original and eight durable clips survive");
  const key = await openFilmKey(h.vaultKey, film.filmKey);
  for (const clip of film.clips) assert.ok((await decryptBytes(key, h.store.get(clip.fileId))).length);
  assert.ok(h.store.has("anchor-1"));
  key.fill(0);
});

test("large anchors stream through ciphertext without OPFS, including partial read and write failures", async () => {
  const items = [item(1)];
  for (const mode of ["success", "read failure", "meta failure"]) {
    const h = await harness({
      items, groups: [{ clip: anchor(1), matches: items }], selected: items.map((x) => x.key),
      largeAnchor: true, failAnchorChunk: mode === "read failure",
      failWriteSuffix: mode === "meta failure" ? ":meta" : undefined,
    });
    await h.action();
    assert.ok(h.store.has("anchor-1:0"));
    assert.ok(h.store.has("anchor-1:meta"));
    if (mode === "success") {
      const film = h.stats().persisted.find((project) => project.name === "Similar clips");
      const copied = film.clips[0].fileId;
      assert.notEqual(copied, "anchor-1");
      const meta = h.store.get(`${copied}:meta`);
      assert.equal(meta.bytes, 33 * 1024 * 1024);
      const key = await openFilmKey(h.vaultKey, film.filmKey);
      let bytes = 0;
      await decryptToSink(key, meta, async (i) => h.store.get(`${copied}:${i}`), async (plain) => {
        assert.ok(plain.every((byte) => byte === 17));
        bytes += plain.length;
      });
      assert.equal(bytes, meta.bytes);
      key.fill(0);
      assert.equal(h.state.screen, "edit");
    } else {
      assert.equal(h.state.screen, "library");
      assert.equal(h.stats().persisted, undefined);
      assert.equal(h.store.size, 34, "only the original 33 chunks and metadata remain");
      assert.match(h.state.error, mode === "read failure" ? /anchor chunk failed/ : /storage write failed/);
    }
  }
});

test("regular gallery import retains its eight-clip batching and destination keys", async () => {
  const items = Array.from({ length: 10 }, (_, i) => item(i + 1));
  const h = await harness({ items, groups: [], selected: [] });
  h.state.galleryFrom = "library";
  h.state.gallery = { items, selected: new Set(items.map((entry) => entry.id)) };
  await h.galleryAction();
  const films = h.stats().persisted.filter((film) => film.name?.startsWith("Imported ")).reverse();
  assert.deepEqual(films.map((film) => film.clips.length), [8, 2]);
  for (const film of films) {
    const key = await openFilmKey(h.vaultKey, film.filmKey);
    for (const clip of film.clips) assert.equal((await decryptBytes(key, h.store.get(clip.fileId)))[0], Number(clip.sourceKey.split(":")[0]));
    key.fill(0);
  }
  assert.equal(h.stats().activeUrls, 0);
  assert.equal(h.state.blobs.size, 0);
});
