import { encryptBlobChunked, decryptBlobChunked, decryptToSink, freeStorageBytes, spaceMessage } from "./blobs.mjs";
import { detectChapters } from "./chapters.mjs";
import { suggestCorrection } from "./color.mjs";
import { detectBeats } from "./audio.mjs";
import { encodeCanvasFilm, sweepRenders } from "./encode.mjs";
import { FPS, PRESETS, RESOLUTIONS, applyPreset, buildTimeline, enhanceEstimate, insertClipAt, outputSize } from "./filmmath.mjs";
import { FLIGHT_MS, LAND_AT_MS, flightSrc } from "./flight.mjs";
import { encryptBytes as nencEncrypt } from "./nenc.mjs";
import { renderFilm, sampleCorner } from "./render.mjs";
import { kvGet, wipeDb } from "./store.mjs";
import { cuesFromScript, toSrt, toVtt } from "./subs.mjs";
import { describeFrames } from "./tagger.mjs";
import { TAGGER_ID, editTags, groupSimilar, matchesTags } from "./tags.mjs";
import {
  SIMILAR_THRESHOLD,
  formatDuration,
  galleryKey,
  groupGalleryOnly,
  importBatches,
  importedKeys,
  matchGallery,
  scanQueue,
  scannedGallery,
  similarFilms,
  totalBytes,
} from "./gallery.mjs";
import { clipRefs, deletionPlan, duplicateGroups, fingerprint, possibleDuplicates, refKey } from "./dupes.mjs";
import {
  MIN_PASSWORD,
  PRODUCTION_SCRYPT,
  createVault,
  decryptBytes,
  encryptBytes,
  formatWait,
  generatePhrase,
  phraseQuizIndexes,
  recover,
  unlock,
  createFilmKey,
  openFilmKey,
  shareFilmKey,
  setLimitedCode,
  limitedKeyForFullSession,
  migrateLibrary,
  MigrationStorageError,
  migrationStorageWrite,
} from "./vault.mjs";

const STUDIO = {
  video: { label: "Video", color: "#C84F7A", bg: "./v17/bg_video_jean.jpg", fig: "./v17/fig_jean_landed.png", fly: "./v17/fig_jean_flying.png" },
  music: { label: "Music", color: "#5AC484", bg: "./v17/bg_music_rogue.jpg", fig: "./v17/fig_rogue_landed.png", fly: "./v17/fig_rogue_flying.png" },
  captured: { label: "Captured", color: "#4E58B9", bg: "./v17/bg_captured_storm.jpg", fig: "./v17/fig_storm_landed.png", fly: "./v17/fig_storm_flying.png" },
  export: { label: "Export", color: "#F4EFE6", bg: "./v17/bg_export_trio.jpg" },
};
let flightToken = 0;
let sessionGeneration = 0;

function reducedMotion() {
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

function scheduleLanding(mode) {
  const token = ++flightToken;
  const theme = STUDIO[mode];
  window.setTimeout(() => {
    if (token !== flightToken) return;
    document.querySelectorAll(`[data-flight="${mode}"]`).forEach((img) => {
      img.src = theme.fig;
    });
  }, LAND_AT_MS);
  window.setTimeout(() => {
    if (token !== flightToken) return;
    document.querySelectorAll(".flying").forEach((node) => node.classList.remove("flying"));
  }, FLIGHT_MS);
}

const app = document.getElementById("app");
async function durableBatch(entries) {
  const db = await new Promise((resolve, reject) => {
    const request = indexedDB.open("master-fnk", 1);
    request.onupgradeneeded = () => {
      if (!request.result.objectStoreNames.contains("kv")) request.result.createObjectStore("kv");
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  try {
    await new Promise((resolve, reject) => {
      const tx = db.transaction("kv", "readwrite");
      const store = tx.objectStore("kv");
      for (const [key, value, remove] of entries) {
        if (remove) store.delete(key);
        else store.put(value, key);
      }
      tx.oncomplete = resolve;
      tx.onabort = tx.onerror = () => reject(tx.error || new Error("Could not save vault data."));
    });
  } finally {
    db.close();
  }
}
const durableWrite = (key, value, remove = false) => durableBatch([[key, value, remove]]);
const kvSet = (key, value) => durableWrite(key, value);
const kvDel = (key) => durableWrite(key, null, true);
const state = {
  screen: "working",
  working: "Opening…",
  error: "",
  record: null,
  vaultKey: null,
  limitedKey: null,
  limited: false,
  slotId: null,
  tagQuery: "",
  people: [],
  tagging: null,
  pending: null,
  quiz: [],
  library: [],
  draft: null,
  blobs: new Map(),
  done: null,
  homeTheme: "jean",
  decoyHint: false,
  installEvent: null,
  timer: 0,
  abort: null,
  notice: "",
  migrationPaused: false,
  galleryReloadRequired: false,
  recoveryPasswordUnsaved: false,
  gallery: null,
  galleryFrom: "library",
  galleryCache: null,
  scanning: null,
  similar: null,
  wake: null,
  dupes: null,
  checking: null,
  previewUrls: [],
};

function esc(value) {
  return String(value ?? "").replace(/[&<>"']/g, (ch) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;",
  }[ch]));
}

function paint() {
  const flight = state.flight;
  const previousBg = state.transitionFrom && STUDIO[state.transitionFrom]?.bg;
  app.innerHTML = screens[state.screen] ? screens[state.screen]() : screens.working();
  state.notice = "";
  state.flight = null;
  const previousMode = state.transitionFrom;
  state.transitionFrom = null;
  if (previousBg && !reducedMotion()) {
    const studio = app.querySelector(".studio");
    const nextColor = studio && getComputedStyle(studio).getPropertyValue("--mode").trim();
    if (studio && nextColor && previousMode !== state.draft?.studioMode) {
      studio.style.setProperty("--mode", STUDIO[previousMode].color);
      requestAnimationFrame(() => studio.style.setProperty("--mode", nextColor));
    }
    const stage = app.querySelector(".stage");
    const background = stage?.querySelector(".stage-bg");
    if (background && background.getAttribute("src") !== previousBg) {
      const previous = document.createElement("img");
      previous.className = "stage-bg stage-bg-previous";
      previous.src = previousBg;
      previous.alt = "";
      stage.insertBefore(previous, background);
      background.classList.add("crossfade");
      background.addEventListener("animationend", () => {
        previous.remove();
        background.classList.remove("crossfade");
      }, { once: true });
    }
  }
  if (flight && STUDIO[flight] && !reducedMotion()) scheduleLanding(flight);
  const wait = document.querySelector("[data-wait]");
  if (wait && state.record) startCountdown(state.record.passwordLockedUntil || state.record.recoveryLockedUntil || 0);
}

function installCard() {
  const standalone = window.matchMedia("(display-mode: standalone)").matches || navigator.standalone;
  if (standalone || localStorage.getItem("fnk-install-hide") === "1") return "";
  const ios = /iphone|ipad|ipod/i.test(navigator.userAgent);
  return `<section class="card install stack">
    <strong>Install on this phone</strong>
    <p class="note">${ios
      ? "Tap the Share button, then <b>Add to Home Screen</b>."
      : "In Chrome, tap the menu, then <b>Install app</b> or <b>Add to Home screen</b>."}</p>
    <div class="row">
      <button type="button" class="btn primary ${state.installEvent ? "" : "hidden"}" data-action="install">Install app</button>
      <button type="button" class="btn ghost" data-action="hide-install">Not now</button>
    </div>
  </section>`;
}

function field(id, label, type, extra = "") {
  return `<label>${esc(label)}<input id="${id}" name="${id}" type="${type}" ${extra} autocomplete="${type === "password" ? "current-password" : "off"}"></label>`;
}

const screens = {
  working() {
    return `<h1>Master FNK</h1><p class="lede">${esc(state.working)}</p>`;
  },
  blocked() {
    return `<h1>Master FNK</h1><p class="error">${esc(state.error || "This browser is blocking saved data. Leave private mode and open the app again.")}</p>`;
  },
  setup() {
    return `<h1>Master FNK</h1>
      <p class="lede">A private movie studio on this phone. Set a password before anything else. Nothing is uploaded.</p>
      ${installCard()}
      <form class="stack" data-action="create-lock">
        ${field("password", "Password", "password", `minlength="${MIN_PASSWORD}" required`)}
        ${field("password2", "Repeat the password", "password", `minlength="${MIN_PASSWORD}" required`)}
        ${field("second", "Second password, optional", "password", `minlength="${MIN_PASSWORD}"`)}
        ${field("second2", "Repeat the second password", "password", "")}
        <p class="note">At least ${MIN_PASSWORD} characters. You will get 12 recovery words next. They are shown once.</p>
        <p class="note">The second password opens a separate ordinary film library. Choose any password you like. A wrong password still just waits longer. The two passwords are not compared.</p>
        ${state.error ? `<p class="error" role="alert">${esc(state.error)}</p>` : ""}
        <button class="btn primary" type="submit">Create the lock</button>
      </form>
      <p class="footer">On this phone only. No account. No cloud.</p>`;
  },
  phrase() {
    const words = state.pending?.phrase || [];
    return `<h1>Write these down</h1>
      <p class="lede">These 12 words reset a forgotten password. They will not be shown again. If you lose them and the password, the films on this phone cannot be opened.</p>
      <ol class="words">${words.map((word, i) => `<li><b>${i + 1}</b> ${esc(word)}</li>`).join("")}</ol>
      <button type="button" class="btn ghost" data-action="copy-phrase">Copy the words</button>
      <form class="stack" data-action="confirm-phrase">
        <p>Type these words to prove you saved them.</p>
        ${state.quiz.map((index) => `<label>Word ${index + 1}<input data-quiz="${index}" type="text" autocapitalize="off" autocomplete="off" spellcheck="false" required></label>`).join("")}
        ${state.error ? `<p class="error" role="alert">${esc(state.error)}</p>` : ""}
        <button class="btn primary" type="submit">Save the lock</button>
      </form>`;
  },
  unlock() {
    const until = state.record?.passwordLockedUntil || 0;
    const locked = until > Date.now();
    return `<div class="vault-locked">
      <header class="topbar"><h1>Master FNK</h1><h2>Vault</h2></header>
      <div class="vault-lock-panel">
      <p class="lede">Enter the password for this phone.</p>
      ${installCard()}
      <form class="stack" data-action="unlock">
        ${field("password", "Password", "password", "required")}
        <p class="note" data-wait>${locked ? `Try again in ${esc(formatWait((until - Date.now()) / 1000))}.` : ""}</p>
        ${state.error ? `<p class="error" role="alert">${esc(state.error)}</p>` : ""}
        <button class="btn primary" type="submit" ${locked ? "disabled" : ""}>Unlock</button>
      </form>
      <button type="button" class="btn ghost" data-action="decoy">Open decoy vault</button>
      ${state.decoyHint ? `<p class="note">Enter the second password you chose when creating the vault. If you did not set one, a decoy vault is not available.</p>` : ""}
      <button type="button" class="btn ghost" data-action="show-recover">Forgot the password</button>
      <button type="button" class="btn danger" data-action="show-erase">Erase the lock and films on this phone</button>
      </div></div>`;
  },
  recover() {
    const until = state.record?.recoveryLockedUntil || 0;
    const locked = until > Date.now();
    return `<header class="topbar"><button type="button" class="icon" data-action="show-unlock">Back</button><h2>Recovery</h2></header>
      <form class="stack" data-action="recover">
        <label>The 12 words<textarea id="phrase" rows="4" required style="min-height:96px;border-radius:12px;border:1px solid var(--line);background:#0c0b0a;padding:12px;font-size:16px"></textarea></label>
        ${field("password", "New password", "password", `minlength="${MIN_PASSWORD}" required`)}
        ${field("password2", "Repeat the new password", "password", `minlength="${MIN_PASSWORD}" required`)}
        <p class="note" data-wait>${locked ? `Try again in ${esc(formatWait((until - Date.now()) / 1000))}.` : "A wrong phrase waits longer each time."}</p>
        ${state.error ? `<p class="error" role="alert">${esc(state.error)}</p>` : ""}
        <button class="btn primary" type="submit" ${locked ? "disabled" : ""}>Set a new password</button>
      </form>`;
  },
  erase() {
    return `<header class="topbar"><button type="button" class="icon" data-action="show-unlock">Back</button><h2>Erase</h2></header>
      <p class="lede">This deletes the password and every saved film on this phone. It cannot be undone.</p>
      <form class="stack" data-action="erase">
        <label>Type ERASE<input id="confirm" type="text" autocomplete="off" required></label>
        ${state.error ? `<p class="error" role="alert">${esc(state.error)}</p>` : ""}
        <button class="btn danger" type="submit">Erase everything</button>
      </form>`;
  },
  gallery() {
    const g = state.gallery;
    const imported = importedKeys(state.library);
    const chosen = g.items.filter((item) => g.selected.has(item.id)).length;
    const head = `<header class="topbar"><button type="button" class="icon" data-action="gallery-back">Back</button><h2>Phone videos</h2></header>`;
    if (g.status === "denied") {
      return `${head}
        <p class="lede">Master FNK needs permission to see the videos on this phone. They are only read here; nothing is uploaded.</p>
        <button type="button" class="btn primary" data-action="gallery-allow">Allow video access</button>
        <button type="button" class="btn ghost" data-action="gallery-settings">Open app settings</button>
        <button type="button" class="btn ghost" data-action="gallery-picker">Pick with the system picker instead</button>`;
    }
    return `${head}
      <p class="lede">${g.items.length} video${g.items.length === 1 ? "" : "s"} on this phone${g.status === "partial" ? " that you shared with Master FNK" : ""}.</p>
      ${g.status === "partial" ? `<button type="button" class="btn ghost" data-action="gallery-allow">Choose more videos</button>` : ""}
      ${state.error ? `<p class="error" role="alert">${esc(state.error)}</p>` : ""}
      <div class="row gal-actions">
        <button type="button" class="btn" data-action="gallery-select-all">${chosen && chosen === g.items.filter((item) => !imported.has(galleryKey(item))).length ? "Clear" : "Select all"}</button>
        <button type="button" class="btn primary" data-action="gallery-import" data-gallery-count ${chosen ? "" : "disabled"}>Import selected (${chosen})</button>
      </div>
      <p class="note">Imported videos are copied into the locked vault, so each one takes about twice its size while it is copied. Up to 8 go in each film; more become extra “Imported” films.</p>
      <button type="button" class="btn ghost" data-action="gallery-picker">Pick with the system picker instead</button>
      <div class="gal-grid">${g.items.map((item) => galleryTile(item, g.selected.has(item.id), "gallery-pick", item.id, imported.has(galleryKey(item)))).join("") || `<p class="note">No videos found.</p>`}</div>`;
  },
  similar() {
    const s = state.similar;
    const count = s.groups.reduce((sum, group) => sum + group.matches.filter((item) => s.selected.has(item.key)).length, 0);
    return `<header class="topbar"><button type="button" class="icon" data-action="similar-back">Back</button><h2>Similar on this phone</h2></header>
      ${s.untagged ? `<p class="note">Nothing in the app is tagged yet, so these are phone videos that look alike. Tag videos on this phone first to match them against your films.</p>` : `<p class="lede">Phone videos that match clips in your films.</p>`}
      ${state.error ? `<p class="error" role="alert">${esc(state.error)}</p>` : ""}
      ${s.groups.map((group, index) => `<section class="card stack">
          <strong>${group.clip ? `${esc(group.clip.name || "Clip")}${group.clip.projectName ? ` · ${esc(group.clip.projectName)}` : ""}` : `Phone group ${index + 1}`}</strong>
          ${group.clip?.tags?.length ? `<span class="note">${esc(group.clip.tags.slice(0, 5).join(", "))}</span>` : ""}
          <div class="gal-grid">${group.matches.map((item) => galleryTile(item, s.selected.has(item.key), "similar-pick", item.key, false)).join("")}</div>
        </section>`).join("")}
      <button type="button" class="btn primary" data-action="similar-import" data-similar-count>Import matches and make Similar clips (${count})</button>
      <p class="note">Each film holds up to 8 clips. More become Similar clips 1, 2, and so on.</p>`;
  },
  dupes() {
    const d = state.dupes;
    const chosen = d.selected.size;
    const mb = (bytes) => `${Math.max(0.1, bytes / (1024 * 1024)).toFixed(1)} MB`;
    const when = (item) => (item.addedAt ? new Date(item.addedAt).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" }) : "before 1.1.2");
    const groupHtml = (group, index) => `<section class="card stack">
        <strong>${group.kind === "exact" ? `Duplicate set ${index + 1}` : `Possible duplicates ${index + 1}`}</strong>
        ${group.kind === "possible" ? `<span class="note">Same length and size, but the files are not identical. Nothing is selected.</span>` : ""}
        ${group.items.map((item) => {
          const key = refKey(item);
          const keep = key === group.keep;
          const thumb = d.thumbs.get(item.fileId);
          return `<label class="dupe-row">
            <input type="checkbox" data-dupe-pick="${esc(key)}" ${d.selected.has(key) ? "checked" : ""}>
            ${thumb ? `<img src="${thumb}" alt="">` : `<span class="dupe-thumb"></span>`}
            <span><b>${esc(item.projectName)}</b>${keep ? ` <em class="keep">Keep</em>` : ""}<br><span class="note">${esc(item.name || "clip")} · ${esc(when(item))} · ${mb(item.size)}</span></span>
          </label>`;
        }).join("")}
      </section>`;
    return `<header class="topbar"><button type="button" class="icon" data-action="dupes-back">Back</button><h2>Duplicates</h2></header>
      ${state.error ? `<p class="error" role="alert">${esc(state.error)}</p>` : ""}
      ${d.groups.length ? `<p class="lede">${d.exact} duplicate set${d.exact === 1 ? "" : "s"}${d.possible ? ` and ${d.possible} possible` : ""}. The oldest copy is kept.</p>` : `<p class="lede">No duplicates in your films.</p>`}
      ${d.groups.map(groupHtml).join("")}
      ${d.groups.length ? `<button type="button" class="btn danger" data-action="delete-dupes" data-dupe-count ${chosen ? "" : "disabled"}>Delete selected copies (${chosen})</button>
      <p class="note">A copy is removed from its film. Its locked file is deleted only when no other film uses it.</p>` : ""}`;
  },
  library() {
    const readOnly = state.limited || state.migrationPaused;
    const films = state.library.filter((project) => {
      const tags = (project.clips || []).flatMap((clip) => clip.tags || []);
      if (readOnly || !state.tagQuery) return true;
      return matchesTags({ tags }, state.tagQuery) || (project.name || "").toLowerCase().includes(state.tagQuery.toLowerCase());
    });
    const cards = films.length
      ? films.map((project) => `<article class="card stack">
          <strong>${esc(project.name || "Untitled film")}</strong>
          <span class="note">${esc(project.status === "ready" ? `${project.output?.width || ""}×${project.output?.height || ""} ready` : "Draft")}</span>
          <div class="row">
            <button type="button" class="btn" data-action="open-project" data-id="${esc(project.id)}">${project.status === "ready" ? "Play" : "Continue"}</button>
            ${!readOnly ? `<button type="button" class="btn ghost" data-action="delete-project" data-id="${esc(project.id)}">Delete</button>
            <button type="button" class="btn ghost" role="switch" aria-checked="${project.limitedShared ? "true" : "false"}" data-action="toggle-limited" data-id="${esc(project.id)}">Show with limited code</button>` : ""}
          </div>
        </article>`).join("")
      : `<p class="lede">No films yet.</p>`;
    return `<header class="topbar"><h2>Your films · ${state.limited ? "Limited access" : "Vault open"}</h2>${!readOnly ? `<button type="button" class="btn" data-action="import-media">Import</button>` : ""}<button type="button" class="icon" data-action="lock">Lock</button></header>
      <section class="home-art home-${state.homeTheme}" aria-label="Master FNK home artwork"></section>
      <div class="home-themes" role="group" aria-label="Home artwork">
        ${["jean", "rogue", "storm"].map((theme) => `<button type="button" class="chip ${state.homeTheme === theme ? "on" : ""}" data-action="home-theme" data-theme="${theme}" aria-pressed="${state.homeTheme === theme}">${theme[0].toUpperCase() + theme.slice(1)}</button>`).join("")}
      </div>
      <div class="vault-open-art" role="img" aria-label="Storm vault artwork"></div>
      ${installCard()}
      ${state.migrationPaused ? `<p class="error" role="alert">${state.galleryReloadRequired ? "The import save could not be verified because the library could not be read. Films are read-only to protect them. Fix storage, then lock and unlock to reload the library." : "Film migration is paused because a storage write failed, possibly due to low space. Your films are read-only to protect them. Free space or fix storage, then lock and unlock with your full password or recovery phrase to resume."}</p>` : ""}
      ${state.recoveryPasswordUnsaved ? `<p class="error" role="alert">The new password could not be confirmed saved. After fixing storage, use your recovery phrase; your previous password may no longer work.</p>` : ""}
      ${!readOnly ? `<button type="button" class="btn ghost" data-action="limited-code">Set or change limited code</button>` : ""}
      ${!readOnly ? `
      <label>Find by tag<input id="tag-query" type="text" value="${esc(state.tagQuery || "")}" placeholder="beach night"></label>
      <button type="button" class="btn" data-action="apply-tag-filter">Filter</button>
      ${state.notice ? `<p class="note notice" role="status">${esc(state.notice)}</p>` : ""}
      ${state.error ? `<p class="error" role="alert">${esc(state.error)}</p>` : ""}
      <button type="button" class="btn ghost" data-action="group-similar">${state.scanning ? `Scanning phone videos ${state.scanning.done} of ${state.scanning.total}` : "Group similar videos"}</button>
      <button type="button" class="btn ghost" data-action="find-duplicates">${state.checking ? `Checking ${state.checking.done} of ${state.checking.total}` : "Find duplicates"}</button>
      ${nativeGallery() ? `<p class="note">Group similar also checks every video on this phone, here on the phone. Only the tags are saved, locked in the vault.</p>` : ""}
      <button type="button" class="btn" data-action="tag-library">${state.tagging ? "Tagging…" : "Tag videos on this phone"}</button>
      <p class="note">Tagging uses a vision model stored with the app. It stays on this phone. You can leave and come back; finished videos are skipped.</p>
      ${(state.people || []).map((person) => `<label>${esc(person.name)}<input data-person="${esc(person.id)}" type="text" value="${esc(person.name)}" maxlength="40"></label>`).join("")}
      ` : `${state.error ? `<p class="error" role="alert">${esc(state.error)}</p>` : ""}`}
      <div class="stack">${cards}</div>
      ${!readOnly ? `<button type="button" class="btn primary" data-action="new-film">Make a film</button>` : ""}
      <p class="footer">Saved films stay encrypted on this phone. Closing the app locks it.</p>`;
  },
  "limited-film"() {
    const project = state.draft;
    return `<header class="topbar"><button type="button" class="icon" data-action="show-library">Films</button><h2>${esc(project?.name || "Film")}</h2></header>
      <div class="stack">${state.previewUrls.map(({ url, kind, name }) => kind === "image"
        ? `<img src="${esc(url)}" alt="${esc(name)}">`
        : `<video controls playsinline src="${esc(url)}"></video>`).join("")}</div>`;
  },
  edit() {
    const draft = state.draft;
    const mode = STUDIO[draft.studioMode] ? draft.studioMode : "video";
    const theme = STUDIO[mode];
    const flying = state.flight === mode && !reducedMotion();
    const figure = flightSrc(theme, !flying, 0);
    const plan = buildTimeline(draft.clips, draft);
    const videos = draft.clips.map((clip, index) => ({ clip, index })).filter((item) => item.clip.kind === "video");
    const photos = draft.clips.map((clip, index) => ({ clip, index })).filter((item) => item.clip.kind === "image");
    const panel = {
      video: `<section class="card stack">
          <button type="button" class="btn" data-action="pick-video">Add a video</button>
          ${videos.map((item) => clipCard(item.clip, item.index, draft)).join("") || `<p class="note">No videos yet. They play in order, with a fade between them.</p>`}
        </section>`,
      music: `<section class="card stack">
          <button type="button" class="btn" data-action="pick-music">${draft.music ? "Change music" : "Add music"}</button>
          ${draft.music ? `<p class="note">Music: ${esc(draft.music.name)}</p>` : `<p class="note">No song yet. The clip’s own sound can stay.</p>`}
          <div class="chips" aria-label="Clip sound">
            ${[["keep", "Keep sound"], ["duck", "Duck under song"], ["soften", "Softer TV"], ["mute", "Mute clip"]].map(([id, label]) => `<button type="button" class="chip ${(draft.audioMode || "keep") === id ? "on" : ""}" data-action="pick-audio" data-audio="${id}">${label}</button>`).join("")}
          </div>
          ${slider("cleanup", "Mic cleanup", draft.cleanup || 0)}
          ${slider("widen", "Stereo width", draft.widen || 0)}
          <label class="check"><input type="checkbox" data-field="beatSync" ${draft.beatSync ? "checked" : ""}> Snap cuts to the song’s beats</label>
        </section>`,
      captured: `<section class="card stack">
          <button type="button" class="btn" data-action="pick-photo">Add a photo</button>
          ${photos.map((item) => clipCard(item.clip, item.index, draft)).join("") || `<p class="note">No photos yet.</p>`}
        </section>`,
      export: `<section class="stack">
          <div class="export-rows">
            <div class="export-row video">Video · ${videos.length}</div>
            <div class="export-row music">Music · ${draft.music ? esc(draft.music.name) : "None"}</div>
            <div class="export-row captured">Captured · ${photos.length}</div>
          </div>
          <label>Name on the film<input id="film-name" data-field="name" type="text" maxlength="60" value="${esc(draft.name || "")}" placeholder="Optional title"></label>
          <div class="looks">
            ${Object.values(PRESETS).map((preset) => `<button type="button" class="look ${draft.look === preset.id ? "on" : ""}" data-action="pick-look" data-look="${preset.id}"><i class="swatch ${preset.id}"></i><b>${esc(preset.label)}</b><span>${esc(preset.blurb)}</span></button>`).join("")}
          </div>
          <div class="chips">
            ${Object.entries(RESOLUTIONS).map(([id, item]) => `<button type="button" class="chip ${draft.resolution === id ? "on" : ""}" data-action="pick-res" data-res="${id}">${esc(item.label)}</button>`).join("")}
          </div>
          <div class="chips" aria-label="Frame shape">
            ${["16:9", "9:16", "1:1"].map((aspect) => `<button type="button" class="chip ${draft.aspect === aspect ? "on" : ""}" data-action="pick-aspect" data-aspect="${aspect}">${aspect}</button>`).join("")}
          </div>
          <div class="chips" aria-label="Framing">
            ${[["fit", "Fit"], ["fill", "Fill"], ["crop", "Crop"]].map(([id, label]) => `<button type="button" class="chip ${draft.frame === id ? "on" : ""}" data-action="pick-frame" data-frame="${id}">${label}</button>`).join("")}
          </div>
          ${slider("denoise", "Denoise", draft.denoise)}
          ${slider("sharpen", "Sharpen", draft.sharpen)}
          ${slider("grain", "Film grain", draft.grain)}
          <div class="chips" aria-label="Slow motion">
            ${[1, 2, 4].map((value) => `<button type="button" class="chip ${draft.slowMo === value ? "on" : ""}" data-action="pick-slow" data-slow="${value}">${value === 1 ? "Normal" : `${value}× slow`}</button>`).join("")}
          </div>
          <label class="check"><input type="checkbox" data-field="letterbox" ${draft.letterbox ? "checked" : ""}> Wide movie bars (2.39:1)</label>
          ${slider("exposure", "Exposure", (Number(draft.exposure) + 1) / 2)}
          ${slider("temperature", "Warmth", (Number(draft.temperature) + 1) / 2)}
          ${slider("tint", "Tint", (Number(draft.tint) + 1) / 2)}
          ${slider("contrast", "Contrast", (Number(draft.contrast) + 1) / 2)}
          ${slider("cinematic", "Teal and orange", draft.cinematic || 0)}
          <button type="button" class="btn" data-action="auto-color">Auto color</button>
          <label class="check"><input type="checkbox" data-field="smooth" ${draft.smooth ? "checked" : ""}> Smooth low frame rates (slower)</label>
          <label class="check"><input type="checkbox" data-field="enhance" ${draft.enhance ? "checked" : ""}> Enhance small clips up to 720p</label>
          <label>Captions<textarea id="caption-script" rows="3">${esc((draft.cues || []).map((cue) => cue.text).join(" "))}</textarea></label>
          <p class="note plan">${plan.error ? esc(plan.error) : `${plan.duration.toFixed(1)}s · ${plan.frameCount} frames · ${esc(RESOLUTIONS[draft.resolution].label)}${plan.message ? ` · ${esc(plan.message)}` : ""}${enhanceNote(plan)}`}</p>
          <button type="button" class="btn primary" data-action="create-film" ${plan.error || !draft.clips.length ? "disabled" : ""}>Create video</button>
        </section>`,
    }[mode];
    return `<div class="studio mode-${mode}">
      <header class="studio-bar">
        <button type="button" class="icon" data-action="show-library">Back</button>
        <strong>master-fnk</strong>
        <span class="edit-mark">Edit</span>
        <button type="button" class="export-pill" data-action="import-media">Import</button>
        <button type="button" class="export-pill" data-action="pick-studio" data-studio="export">Export</button>
      </header>
      <div class="stage">
        <img class="stage-bg" src="${theme.bg}" alt="">
        ${figure ? `<img class="stage-fig ${flying ? "flying" : ""}" data-flight="${flying ? mode : ""}" src="${figure}" alt="">` : ""}
      </div>
      <nav class="mode-nav" aria-label="Editor mode">
        ${Object.entries(STUDIO).flatMap(([id, item]) => {
          const tab = `<button type="button" class="mode-btn ${id} ${mode === id ? "on" : ""} ${mode === id && flying ? "flying" : ""}" data-action="pick-studio" data-studio="${id}"><i></i><span>${item.label}</span>${mode === id && figure ? `<img data-flight="${flying ? mode : ""}" src="${figure}" alt="">` : ""}</button>`;
          return id === "export"
            ? [`<button type="button" class="mode-btn import" data-action="import-media"><i></i><span>Import</span></button>`, tab]
            : [tab];
        }).join("")}
      </nav>
      <input id="media-input" class="hidden" type="file" accept="video/*,image/*" multiple>
      <input id="music-input" class="hidden" type="file" accept="audio/*">
      ${state.error ? `<p class="error" role="alert">${esc(state.error)}</p>` : ""}
      ${state.notice ? `<p class="note notice" role="status">${esc(state.notice)}</p>` : ""}
      ${panel}
    </div>`;
  },
  render() {
    return `<div class="studio mode-export">
      <header class="studio-bar">
        <button type="button" class="icon" data-action="cancel-render">Stop</button>
        <strong>master-fnk</strong>
        <span class="edit-mark">Edit</span>
      </header>
      <div class="stage">
        <img class="stage-bg" src="${STUDIO.export.bg}" alt="">
        <div class="export-float">
          <p data-progress-label>${esc(state.working || "Starting…")}</p>
          <div class="progress" aria-hidden="true"><span data-progress-bar></span></div>
        </div>
        <div class="export-rows">
          <div class="export-row video">Video</div>
          <div class="export-row music">Music</div>
          <div class="export-row captured">Captured</div>
        </div>
      </div>
      <p class="note">The screen stays on while this runs. Enhance builds about 8 sharp pictures per second of film, so a minute can take a while. If it stops, start it again: finished Enhance pictures are kept, locked, and reused.</p>
    </div>`;
  },
  done() {
    const done = state.done || {};
    return `<header class="topbar"><button type="button" class="icon" data-action="show-library">Films</button><h2>Ready</h2></header>
      <div class="compare">
        <video class="preview" data-compare="after" controls playsinline src="${done.url || ""}"></video>
        ${done.originalUrl ? `<video class="preview compare-before" data-compare="before" playsinline muted src="${done.originalUrl}"></video>` : ""}
      </div>
      ${done.originalUrl ? `<label class="slider">Compare<input id="compare-slider" type="range" min="0" max="100" value="100"><span class="val">After</span></label>` : ""}
      <p><b>${esc(done.width)}×${esc(done.height)}</b> · ${Number(done.duration || 0).toFixed(1)}s · H.264</p>
      ${(done.notes || []).map((note) => `<p class="note">${esc(note)}</p>`).join("")}
      ${!state.limited && !state.migrationPaused ? `<div class="stack">
        <button type="button" class="btn share" data-action="show-share">Share a locked copy</button>
        <p class="note">Asks for a share password. The file is a .nenc. It is not the vault password. The other person opens it in the Android app or with the Python tool.</p>
        <button type="button" class="btn ghost" data-action="download">Download an unprotected copy</button>
        <p class="note">Unprotected. Anyone with this file can watch it.</p>
        <button type="button" class="btn ghost" data-action="export-subs">Export subtitles</button>
        <button type="button" class="btn ghost" data-action="new-film">Make another</button>
      </div>` : ""}
      <p class="footer">Saved in the vault on this phone. Download keeps a copy in your gallery or files.</p>`;
  },
  share() {
    return `<div class="share-screen">
      <header class="topbar"><button type="button" class="icon" data-action="show-done">Back</button><h2>Share</h2></header>
      <section class="share-panel stack">
        <h2>Share a locked copy</h2>
        <p>Encrypt before sharing · On</p>
        <p class="note">Choose Messages, Email, Files, or another destination in your device’s share sheet. A separate share password protects the .nenc file.</p>
        ${state.error ? `<p class="error" role="alert">${esc(state.error)}</p>` : ""}
        <button type="button" class="btn share" data-action="share-locked">Encrypt and share</button>
        <button type="button" class="btn ghost" data-action="download">Download an unprotected copy</button>
        <p class="note">Unprotected downloads can be watched by anyone with the file.</p>
      </section>
    </div>`;
  },
};

function clipCard(clip, index, draft) {
  const tags = (clip.tags || []).map((tag) => `<button type="button" class="chip" data-action="drop-tag" data-index="${index}" data-tag="${esc(tag.label)}">${esc(tag.label)}${tag.confidence === "low" ? "?" : ""}</button>`).join(" ");
  const chapters = (clip.chapters || []).map((chapter, chapterIndex) => `<button type="button" class="chip" data-action="rename-chapter" data-index="${index}" data-chapter="${chapterIndex}">${esc(chapter.title)} ${Number(chapter.time).toFixed(1)}s</button>`).join(" ");
  const videoBits = clip.kind !== "video" ? "" : `
    <div class="row">
      <label>Start sec<input data-clip="${index}" data-trim="trimIn" type="number" min="0" step="0.1" value="${Number(clip.trimIn || 0).toFixed(1)}"></label>
      <label>End sec<input data-clip="${index}" data-trim="trimOut" type="number" min="0" step="0.1" value="${Number(clip.trimOut || clip.duration || 0).toFixed(1)}"></label>
    </div>
    <div class="row">
      <label>Cut from<input data-clip="${index}" data-trim="cutIn" type="number" min="0" step="0.1" value="${clip.cutIn ?? ""}" placeholder="optional"></label>
      <label>Cut to<input data-clip="${index}" data-trim="cutOut" type="number" min="0" step="0.1" value="${clip.cutOut ?? ""}" placeholder="optional"></label>
    </div>
    <div class="row">
      <label>Insert clip #<input data-clip="${index}" data-trim="insertIndex" type="number" min="1" step="1" placeholder="2"></label>
      <label>At second<input data-clip="${index}" data-trim="insertAt" type="number" min="0" step="0.1" placeholder="0.0"></label>
    </div>
    <div class="row">
      <button type="button" class="btn" data-action="insert-clip" data-index="${index}">Insert</button>
      <button type="button" class="btn" data-action="find-scenes" data-index="${index}">Find scenes</button>
    </div>
    ${chapters ? `<div class="chips">${chapters}</div>` : ""}
    ${tags ? `<div class="chips">${tags}</div>` : `<p class="note">Tags appear after the clip is read.</p>`}`;
  return `<div class="clip stack">
    <div class="row">
      <div><b>${esc(clip.name || (clip.kind === "image" ? "Photo" : "Video"))}</b><div class="note">${clip.kind === "image" ? "Photo" : `${Number(clip.duration).toFixed(1)}s`} · ${clip.width}×${clip.height}</div></div>
      <div>
        <button type="button" data-action="move-clip" data-dir="-1" data-index="${index}" aria-label="Move earlier">↑</button>
        <button type="button" data-action="move-clip" data-dir="1" data-index="${index}" aria-label="Move later">↓</button>
        <button type="button" data-action="remove-clip" data-index="${index}">Remove</button>
      </div>
    </div>
    ${videoBits}
  </div>`;
}

function sliderValue(field, raw) {
  const unit = Number(raw) / 100;
  if (field === "exposure" || field === "temperature" || field === "tint" || field === "contrast") return unit * 2 - 1;
  return unit;
}

function slider(field, label, value) {
  const shown = Math.round(Number(value) * 100);
  return `<label class="slider">${esc(label)}<input type="range" min="0" max="100" value="${shown}" data-field="${field}"><span class="val">${shown}</span></label>`;
}

function startCountdown(until) {
  clearInterval(state.timer);
  if (!until || until <= Date.now()) return;
  state.timer = setInterval(() => {
    const node = document.querySelector("[data-wait]");
    if (!node) return;
    const left = Math.ceil((until - Date.now()) / 1000);
    if (left <= 0) {
      clearInterval(state.timer);
      node.textContent = "You can try again.";
      const button = document.querySelector("button[type=submit]");
      if (button) button.disabled = false;
      return;
    }
    node.textContent = `Try again in ${formatWait(left)}.`;
  }, 250);
}

function serializable(project) {
  return {
    id: project.id,
    status: project.status,
    name: project.name || "",
    openingTitle: (project.name || "").trim(),
    look: project.look,
    letterbox: project.letterbox,
    grain: project.grain,
    denoise: project.denoise,
    sharpen: project.sharpen,
    enhance: project.enhance,
    slowMo: project.slowMo,
    vignette: project.vignette,
    grade: project.grade,
    resolution: project.resolution,
    exposure: project.exposure || 0,
    temperature: project.temperature || 0,
    tint: project.tint || 0,
    contrast: project.contrast || 0,
    cinematic: project.cinematic || 0,
    audioMode: project.audioMode || "keep",
    cleanup: project.cleanup || 0,
    widen: project.widen || 0,
    smooth: Boolean(project.smooth),
    aspect: project.aspect || "16:9",
    frame: project.frame || "fit",
    beatSync: Boolean(project.beatSync),
    studioMode: project.studioMode || "video",
    beats: project.beats || [],
    cues: project.cues || [],
    clips: project.clips.map((clip) => ({
      id: clip.id,
      kind: clip.kind,
      name: clip.name,
      duration: clip.duration,
      width: clip.width,
      height: clip.height,
      type: clip.type,
      fileId: clip.fileId,
      trimIn: clip.trimIn ?? 0,
      trimOut: clip.trimOut ?? clip.duration ?? 0,
      cutIn: clip.cutIn ?? null,
      cutOut: clip.cutOut ?? null,
      tags: clip.tags || [],
      embedding: clip.embedding || null,
      facets: clip.facets || null,
      tagger: clip.tagger || "",
      chapters: clip.chapters || [],
      sourceKey: clip.sourceKey || null,
      fingerprint: clip.fingerprint || null,
      size: clip.size || 0,
      addedAt: clip.addedAt || 0,
    })),
    music: project.music
      ? { name: project.music.name, type: project.music.type, fileId: project.music.fileId }
      : null,
    output: project.output || null,
    filmKey: project.filmKey || null,
    limitedShared: Boolean(project.limitedShared),
    updatedAt: Date.now(),
  };
}

function libraryKey() {
  return state.slotId ? `lib:${state.slotId}` : "library";
}

let vaultWrites = Promise.resolve();
function serializeVaultWrite(task) {
  const generation = sessionGeneration;
  const next = vaultWrites.then(() => {
    if (generation !== sessionGeneration) throw new Error("Vault session ended.");
    return task();
  });
  vaultWrites = next.catch(() => {});
  return next;
}

function persist() {
  return serializeVaultWrite(persistNow);
}

async function persistNow() {
  if (state.limited || state.migrationPaused || !state.vaultKey) throw new Error("Writable full vault access is required.");
  const projects = state.library.map((project) => structuredClone(project));
  const snapshots = new Map(projects.map((project) => [project.id, JSON.stringify(project)]));
  for (const project of projects) {
    const newFilm = !project.filmKey;
    if (newFilm) {
      const created = await createFilmKey(state.vaultKey);
      const replacements = [];
      try {
        for (const ref of [...project.clips, project.music, project.output].filter((item) => item?.fileId)) {
          const owner = projects.find((other) => other !== project && other.filmKey &&
            [...other.clips, other.music, other.output].some((item) => item?.fileId === ref.fileId));
          if (owner) await hydrate(owner);
          const blob = state.blobs.get(ref.fileId);
          if (!blob) throw new Error("A clip is missing from this phone.");
          replacements.push([ref, await rememberFile(blob, created.key)]);
        }
      } finally {
        created.key.fill(0);
      }
      for (const [ref, id] of replacements) ref.fileId = id;
      project.filmKey = created.fullWrap;
    }
  }
  const payload = new TextEncoder().encode(JSON.stringify({ projects: projects.map(serializable), people: state.people || [] }));
  const enc = await encryptBytes(state.vaultKey, payload);
  const record = await limitedRecord(state.record, projects);
  await durableBatch([[libraryKey(), { iv: enc.iv, ct: enc.ct }], ["vault", record]]);
  state.record = record;
  for (const project of projects) {
    const original = state.library.find((item) => item.id === project.id);
    if (original && !original.filmKey && JSON.stringify(original) === snapshots.get(project.id)) {
      const before = [...original.clips, original.music, original.output].filter((item) => item?.fileId);
      const after = [...project.clips, project.music, project.output].filter((item) => item?.fileId);
      const remap = new Map(before.map((item, index) => [item.fileId, after[index].fileId]));
      original.filmKey = project.filmKey;
      for (const item of before) item.fileId = remap.get(item.fileId);
      if (state.draft?.id === original.id && !state.draft.filmKey) {
        state.draft.filmKey = project.filmKey;
        for (const item of [...state.draft.clips, state.draft.music, state.draft.output].filter(Boolean)) {
          if (remap.has(item.fileId)) item.fileId = remap.get(item.fileId);
        }
      }
    }
  }
}

async function limitedRecord(record, library) {
  const limitedKey = await limitedKeyForFullSession(record, state.slotId, state.vaultKey);
  if (!limitedKey) return record;
  try {
    const projects = [];
    for (const project of library.filter((item) => item.limitedShared && item.filmKey)) {
      const filmKey = await openFilmKey(state.vaultKey, project.filmKey);
      try {
        projects.push({ id: project.id, name: project.name, status: project.status,
          clips: (project.clips || []).map(({ fileId, type, kind, name }) => ({ fileId, type, kind, name })),
          music: project.music ? { fileId: project.music.fileId, type: project.music.type } : null,
          output: project.output,
          filmKey: await shareFilmKey(filmKey, limitedKey) });
      } finally {
        filmKey.fill(0);
      }
    }
    const shared = await encryptBytes(limitedKey, new TextEncoder().encode(JSON.stringify({ projects })));
    return { ...record, limitedSlots: record.limitedSlots.map((slot) =>
      slot.slotId === state.slotId ? { ...slot, shared } : slot) };
  } finally {
    limitedKey.fill(0);
  }
}

async function publishLimited(record = state.record) {
  const next = await limitedRecord(record, state.library);
  await kvSet("vault", next);
  state.record = next;
}

function upsert(project) {
  const copy = serializable(project);
  const index = state.library.findIndex((item) => item.id === copy.id);
  if (index >= 0) state.library[index] = copy;
  else state.library.unshift(copy);
}

async function saveDraft() {
  upsert(state.draft);
  await persist();
}

function blankDraft() {
  return {
    id: crypto.randomUUID(),
    status: "draft",
    name: "",
    ...applyPreset("movie"),
    resolution: "720",
    slowMo: 1,
    exposure: 0,
    temperature: 0,
    tint: 0,
    contrast: 0,
    cinematic: 0,
    audioMode: "keep",
    cleanup: 0,
    widen: 0,
    smooth: false,
    aspect: "16:9",
    frame: "fit",
    beatSync: false,
    beats: [],
    studioMode: "video",
    cues: [],
    clips: [],
    music: null,
    output: null,
  };
}

async function rememberFile(file, key = state.vaultKey) {
  const free = await freeStorageBytes();
  const message = spaceMessage(free, file.size || 0);
  if (message) throw new Error(message);
  const fileId = crypto.randomUUID();
  if ((file.size || 0) > 8 * 1024 * 1024) {
    const meta = await encryptBlobChunked(key, file, async (index, part) => {
      await kvSet(`file:${fileId}:${index}`, part);
    });
    await kvSet(`file:${fileId}:meta`, meta);
  } else {
    const bytes = new Uint8Array(await file.arrayBuffer());
    const enc = await encryptBytes(key, bytes);
    await kvSet(`file:${fileId}`, { iv: enc.iv, ct: enc.ct });
  }
  state.blobs.set(fileId, file);
  return fileId;
}

async function filmKeyFor(project) {
  if (!project.filmKey) {
    const created = await createFilmKey(state.vaultKey);
    project.filmKey = created.fullWrap;
    return created.key;
  }
  return openFilmKey(state.vaultKey, project.filmKey);
}
const draftFilmKey = () => filmKeyFor(state.draft);

async function deleteStored(fileId) {
  const meta = await kvGet(`file:${fileId}:meta`);
  if (meta?.chunks) {
    for (let index = 0; index < meta.chunks; index++) await kvDel(`file:${fileId}:${index}`);
    await kvDel(`file:${fileId}:meta`);
  }
  await kvDel(`file:${fileId}`);
}

// ---- Duplicates ----
function knownPrints() {
  const prints = new Set();
  for (const project of state.library) for (const clip of project.clips || []) if (clip.fingerprint) prints.add(clip.fingerprint);
  for (const clip of state.draft?.clips || []) if (clip.fingerprint) prints.add(clip.fingerprint);
  return prints;
}

function thumbFor(blob, kind) {
  const draw = (source, w, h) => {
    const canvas = document.createElement("canvas");
    canvas.width = 160;
    canvas.height = 90;
    const ctx = canvas.getContext("2d");
    const scale = Math.max(160 / w, 90 / h);
    ctx.drawImage(source, (160 - w * scale) / 2, (90 - h * scale) / 2, w * scale, h * scale);
    return canvas.toDataURL("image/jpeg", 0.7);
  };
  if (kind === "image") return createImageBitmap(blob).then((bitmap) => draw(bitmap, bitmap.width, bitmap.height)).catch(() => null);
  return withVideo(blob, async (video) => {
    await seekVideo(video, Math.min(1, (video.duration || 1) * 0.2));
    return draw(video, video.videoWidth || 160, video.videoHeight || 90);
  });
}

// ---- Long renders: keep the screen on, checkpoint Enhance pictures, honest estimates ----
const ENHANCE_MS_KEY = "fnk-enhance-ms";

function enhanceMsPerPicture() {
  const saved = Number(localStorage.getItem(ENHANCE_MS_KEY));
  return Number.isFinite(saved) && saved > 50 ? saved : 4600;
}

function formatWaitShort(ms) {
  if (ms < 90 * 1000) return `${Math.max(1, Math.round(ms / 1000))} s`;
  if (ms < 90 * 60 * 1000) return `${Math.round(ms / 60000)} min`;
  return `${(ms / 3600000).toFixed(1)} h`;
}

function enhanceNote(plan) {
  const ms = enhanceEstimate(plan, enhanceMsPerPicture());
  if (!ms) return "";
  const measured = localStorage.getItem(ENHANCE_MS_KEY) ? "measured on this phone" : "first-run guess";
  return ` · Enhance about ${formatWaitShort(ms)} (${measured})`;
}

async function stayAwake(on) {
  try {
    window.FnkAndroid?.keepAwake?.(Boolean(on));
  } catch {
    /* web build */
  }
  try {
    if (on && !state.wake && navigator.wakeLock?.request) {
      state.wake = await navigator.wakeLock.request("screen");
      state.wake.addEventListener?.("release", () => {
        state.wake = null;
      });
    } else if (!on && state.wake) {
      await state.wake.release();
      state.wake = null;
    }
  } catch {
    state.wake = null;
  }
}

document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible" && (state.screen === "render" || state.scanning) && !state.wake) stayAwake(true);
});

/** Enhance pictures saved during a render, encrypted with the vault key, so a stopped render resumes. */
function enhanceStore() {
  const written = new Set();
  const save = async () => {
    const prior = (await kvGet("enh:index")) || [];
    await kvSet("enh:index", [...new Set([...prior, ...written])]);
  };
  return {
    async get(key) {
      const saved = await kvGet(`enh:${key}`);
      if (!saved || !state.vaultKey) return null;
      return new Blob([await decryptBytes(state.vaultKey, saved)], { type: "image/jpeg" });
    },
    async put(key, blob) {
      if (!state.vaultKey) return;
      const enc = await encryptBytes(state.vaultKey, new Uint8Array(await blob.arrayBuffer()));
      await kvSet(`enh:${key}`, { iv: enc.iv, ct: enc.ct });
      written.add(key);
      if (written.size % 10 === 1) await save();
    },
    save,
  };
}

/** After a finished render: drop every saved Enhance picture (they are only for resuming). */
async function clearEnhanceStore() {
  const keys = (await kvGet("enh:index")) || [];
  for (const key of keys) await kvDel(`enh:${key}`);
  await kvDel("enh:index");
}

// ---- Phone gallery (Android app only; the web build keeps the system picker) ----
function nativeGallery() {
  return typeof window !== "undefined" && typeof window.FnkAndroid?.galleryList === "function";
}

function galleryUrl(id, part) {
  return new URL(`gallery/${encodeURIComponent(id)}/${part}`, document.baseURI).href;
}

function galleryItems() {
  try {
    return JSON.parse(window.FnkAndroid.galleryList()) || [];
  } catch {
    return [];
  }
}

/** Current access; asks when nothing is granted (or always when `force`, e.g. "Choose more videos"). */
function galleryAccess(ask, force = false) {
  const status = window.FnkAndroid.galleryStatus();
  if (!ask || status === "full" || (status === "partial" && !force)) return Promise.resolve(status);
  return new Promise((resolve) => {
    window.__fnkGallery = (next) => {
      window.__fnkGallery = null;
      resolve(next);
    };
    window.FnkAndroid.galleryRequest();
  });
}

function galleryTile(item, checked, attr, value, inVault) {
  const date = new Date((Number(item.taken) || Number(item.modified) * 1000 || 0)).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });
  return `<label class="gal-item ${inVault ? "in-vault" : ""}">
      <input type="checkbox" data-${attr}="${esc(value)}" ${checked ? "checked" : ""} ${inVault ? "disabled" : ""}>
      <img loading="lazy" src="${galleryUrl(item.id, "thumb")}" alt="">
      <span>${formatDuration(item.duration)} · ${esc(date)}${inVault ? " · in vault" : ""}</span>
    </label>`;
}

async function openGallery() {
  state.galleryFrom = state.screen === "edit" && state.draft ? "edit" : "library";
  state.error = "";
  state.screen = "working";
  state.working = "Looking for videos on this phone…";
  paint();
  const status = await galleryAccess(true);
  state.gallery = { status, items: status === "denied" ? [] : galleryItems(), selected: new Set() };
  state.screen = "gallery";
  paint();
}

function cacheKey() {
  return `gcache:${state.slotId || "main"}`;
}

/** Tags for gallery videos, keyed by MediaStore id + date modified, locked with the vault key. */
async function loadGalleryCache() {
  if (state.galleryCache) return state.galleryCache;
  let cache = {};
  const saved = await kvGet(cacheKey());
  if (saved) {
    try {
      cache = JSON.parse(new TextDecoder().decode(await decryptBytes(state.vaultKey, saved))) || {};
    } catch {
      cache = {};
    }
  }
  state.galleryCache = cache;
  return cache;
}

async function saveGalleryCache() {
  if (!state.vaultKey || !state.galleryCache) return;
  const enc = await encryptBytes(state.vaultKey, new TextEncoder().encode(JSON.stringify(state.galleryCache)));
  await kvSet(cacheKey(), { iv: enc.iv, ct: enc.ct });
}

/** Tag one gallery video in place (read through /gallery/<id>/video, no vault copy). */
async function tagGalleryItem(item) {
  const url = galleryUrl(item.id, "video");
  const clip = {};
  if ((Number(item.size) || 0) < 80 * 1024 * 1024) {
    const response = await fetch(url);
    if (!response.ok) return null;
    await applyTags(clip, await response.blob());
  } else {
    const frames = await sampleFrames(url, 4);
    if (!frames.length) return null;
    const described = await describeFrames({ frames, audio: null, people: state.people });
    Object.assign(clip, { tags: described.tags, embedding: described.embedding, facets: described.facets, tagger: described.tagger });
    state.people = described.people;
  }
  return clip.embedding ? clip : null;
}

/** Resumable: already-cached videos are skipped, progress is saved every few videos. */
async function scanGallery() {
  const items = galleryItems();
  const cache = await loadGalleryCache();
  const queue = scanQueue(items, cache, TAGGER_ID, importedKeys(state.library));
  state.galleryList = items;
  if (!queue.length) return;
  state.scanning = { done: 0, total: queue.length, started: performance.now() };
  paint();
  await stayAwake(true);
  try {
    for (const item of queue) {
      if (!state.vaultKey) break;
      try {
        const clip = await tagGalleryItem(item);
        if (clip) cache[galleryKey(item)] = { tagger: clip.tagger, embedding: clip.embedding, facets: clip.facets, tags: clip.tags || [] };
        else {
          console.warn("gallery scan: no tags for", item.id);
          cache[galleryKey(item)] = { tagger: TAGGER_ID, embedding: null, facets: null, tags: [], failed: true };
        }
      } catch (error) {
        console.warn("gallery scan skipped", item.id, error?.message || error); // unreadable video: skip
      }
      state.scanning.done += 1;
      if (state.scanning.done % 5 === 0) await saveGalleryCache();
      const node = document.querySelector("[data-action=group-similar]");
      if (node) {
        const each = (performance.now() - state.scanning.started) / state.scanning.done;
        const left = Math.round(((state.scanning.total - state.scanning.done) * each) / 60000);
        node.textContent = `Scanning phone videos ${state.scanning.done} of ${state.scanning.total}${left > 0 ? ` · about ${left} min left` : ""}`;
      }
    }
    await saveGalleryCache();
    if (state.vaultKey) await persist();
  } finally {
    state.scanning = null;
    await stayAwake(false);
  }
}

function showSimilar() {
  const items = state.galleryList || galleryItems();
  const imported = importedKeys(state.library);
  const gallery = scannedGallery(items, state.galleryCache || {}, imported);
  const appClips = [];
  for (const project of state.library) {
    for (const clip of project.clips || []) {
      if (clip.kind === "video" && clip.embedding && clip.facets) appClips.push({ ...clip, projectId: project.id, projectName: project.name });
    }
  }
  const untagged = appClips.length === 0;
  const groups = untagged ? groupGalleryOnly(gallery, [], SIMILAR_THRESHOLD) : matchGallery(appClips, gallery, SIMILAR_THRESHOLD);
  if (!groups.length) {
    if (!untagged) return groupInApp();
    state.error = `Checked ${gallery.length} phone video${gallery.length === 1 ? "" : "s"}, and none look alike yet. Videos only group when several details match, not just the room or the colors. Tag the videos in your films first to match phone videos against them.`;
    paint();
    return;
  }
  state.similar = { groups, untagged, selected: new Set(groups.flatMap((group) => group.matches.map((item) => item.key))) };
  state.error = "";
  state.screen = "similar";
  paint();
}

/** The original in-app grouping, used on the web build or without gallery access. */
async function groupInApp() {
  const items = [];
  for (const project of state.library) {
    for (const clip of project.clips || []) {
      if (clip.embedding) items.push({ ...clip, projectId: project.id, projectName: project.name });
    }
  }
  const groups = groupSimilar(items, SIMILAR_THRESHOLD);
  if (!groups.length) {
    state.error = "No group yet. Videos only group when several details match, not just the room or the colors. Tag the library first.";
    paint();
    return;
  }
  const seen = new Set();
  const clips = [];
  for (const item of groups[0]) {
    if (seen.has(item.fileId)) continue;
    seen.add(item.fileId);
    const { projectId, projectName, ...clip } = item;
    clips.push({ ...clip });
  }
  const films = similarFilms(clips).map((film) => {
    const draft = blankDraft();
    draft.name = film.name;
    draft.clips = film.clips;
    upsert(draft);
    return draft;
  });
  await persist();
  state.draft = state.library.find((project) => project.id === films[0].id);
  try {
    await hydrate(state.draft);
  } catch {
    /* clip actions will say which one is missing */
  }
  state.error = "";
  if (films.length > 1) state.notice = `Made ${films.length} films, Similar clips 1 to ${films.length}, with up to 8 clips each.`;
  state.screen = "edit";
  paint();
}

async function rememberGalleryFile(file, key) {
  const free = await freeStorageBytes();
  const message = spaceMessage(free, file.size || 0);
  if (message) throw new Error(message);
  const fileId = crypto.randomUUID();
  let attemptedChunks = 0;
  try {
    if ((file.size || 0) > 8 * 1024 * 1024) {
      const meta = await encryptBlobChunked(key, file, async (index, part) => {
        attemptedChunks = index + 1;
        await kvSet(`file:${fileId}:${index}`, part);
      });
      await kvSet(`file:${fileId}:meta`, meta);
    } else {
      const bytes = new Uint8Array(await file.arrayBuffer());
      const enc = await encryptBytes(key, bytes);
      await kvSet(`file:${fileId}`, { iv: enc.iv, ct: enc.ct });
    }
    state.blobs.set(fileId, file);
    return fileId;
  } catch (error) {
    for (let index = 0; index < attemptedChunks; index++) {
      try { await kvDel(`file:${fileId}:${index}`); } catch { /* best effort */ }
    }
    try { await kvDel(`file:${fileId}:meta`); } catch { /* best effort */ }
    try { await kvDel(`file:${fileId}`); } catch { /* best effort */ }
    throw error;
  }
}

async function copyGalleryAnchor(clip, owner, destination) {
  const sourceKey = owner.filmKey ? await openFilmKey(state.vaultKey, owner.filmKey) : state.vaultKey;
  const fileId = crypto.randomUUID();
  let attemptedChunks = 0;
  let destinationKey;
  try {
    const meta = await kvGet(`file:${clip.fileId}:meta`);
    const saved = meta ? null : await kvGet(`file:${clip.fileId}`);
    if (!meta && !saved) throw new Error("A clip is missing from this phone.");
    const free = await freeStorageBytes();
    const message = spaceMessage(free, meta?.bytes || clip.size || 0);
    if (message) throw new Error(message);
    destinationKey = await filmKeyFor(destination);
    if (meta) {
      if (!Number.isSafeInteger(meta.bytes) || meta.bytes < 0 ||
          !Number.isSafeInteger(meta.chunks) || meta.chunks < 1) {
        throw new Error("A saved video has invalid metadata.");
      }
      let bytes = 0;
      // Re-encrypt each chunk directly; hydrating an anchor can leave plaintext in OPFS.
      await decryptToSink(sourceKey, meta, (index) => kvGet(`file:${clip.fileId}:${index}`), async (plain) => {
        try {
          bytes += plain.length;
          const part = await encryptBytes(destinationKey, plain);
          attemptedChunks++;
          await kvSet(`file:${fileId}:${attemptedChunks - 1}`, part);
        } finally {
          plain.fill(0);
        }
      });
      if (bytes !== meta.bytes) throw new Error("A saved video has invalid size.");
      await kvSet(`file:${fileId}:meta`, meta);
    } else {
      const plain = await decryptBytes(sourceKey, saved);
      try {
        await kvSet(`file:${fileId}`, await encryptBytes(destinationKey, plain));
      } finally {
        plain.fill(0);
      }
    }
    return fileId;
  } catch (error) {
    for (let index = 0; index < attemptedChunks; index++) {
      try { await kvDel(`file:${fileId}:${index}`); } catch { /* best effort */ }
    }
    try { await kvDel(`file:${fileId}:meta`); } catch { /* best effort */ }
    try { await kvDel(`file:${fileId}`); } catch { /* best effort */ }
    throw error;
  } finally {
    if (sourceKey !== state.vaultKey) sourceKey?.fill(0);
    destinationKey?.fill(0);
  }
}

async function persistSimilarFilms(films, newFileIds) {
  const generation = sessionGeneration;
  const previousLibrary = state.library.slice();
  for (const film of films) upsert(film);
  let failure;
  let reloadFailed = false;
  try {
    return await serializeVaultWrite(async () => {
      try {
        await persistNow();
        return true;
      } catch (error) {
        failure = error;
        try {
        // A reported failure may follow a successful commit; read back before queued writes.
        const saved = await kvGet(libraryKey());
        if (!saved || !state.vaultKey) throw new Error("Could not reload the library.");
        const parsed = JSON.parse(new TextDecoder().decode(await decryptBytes(state.vaultKey, saved)));
        if (!Array.isArray(parsed.projects)) throw new Error("Could not reload the library.");
        const referenced = new Set();
        for (const project of parsed.projects) {
          if (!project || !Array.isArray(project.clips)) throw new Error("Could not reload the library.");
          for (const ref of [...project.clips, project.music, project.output]) {
            if (ref?.fileId) referenced.add(ref.fileId);
          }
        }
        if (generation !== sessionGeneration) throw new Error("Vault session ended.");
        state.library = parsed.projects;
        state.people = parsed.people || [];
        for (const fileId of newFileIds) {
          if (generation !== sessionGeneration) throw new Error("Vault session ended.");
          if (referenced.has(fileId)) continue;
          state.blobs.delete(fileId);
          try { await deleteStored(fileId); } catch { /* best effort */ }
        }
        } catch {
          reloadFailed = true;
          if (generation === sessionGeneration) {
            state.library = previousLibrary;
            state.migrationPaused = true;
            state.galleryReloadRequired = true;
          }
        }
        return false;
      }
    });
  } catch (error) {
    failure = error;
    reloadFailed = true;
    if (generation === sessionGeneration) {
      state.library = previousLibrary;
      state.migrationPaused = true;
      state.galleryReloadRequired = true;
    }
  } finally {
    if (failure && generation === sessionGeneration) {
      state.error = friendly(failure) + (reloadFailed ? " Could not verify the saved library. Films are read-only; fix storage, then lock and unlock to reload it." : "");
      state.notice = "";
      state.screen = "library";
      paint();
    }
  }
  return false;
}

/**
 * Copy gallery videos into the vault as encrypted clips (with cached tags when known).
 * Checks free space for the whole batch first; stops cleanly on the first failure.
 */
async function importGalleryVideos(items, keepInMemory, destinationFor) {
  const clips = [];
  if (!items.length) return { clips, error: "", skipped: 0 };
  const free = await freeStorageBytes();
  const space = spaceMessage(free, totalBytes(items));
  if (space) return { skipped: 0, clips, error: space.replace("for that video", `for ${items.length === 1 ? "that video" : `those ${items.length} videos`}`) };
  const cache = state.galleryCache || (state.vaultKey ? await loadGalleryCache() : {});
  state.screen = "working";
  await stayAwake(true);
  let error = "";
  let skipped = 0;
  const prints = knownPrints();
  try {
  for (const [index, item] of items.entries()) {
    if (!state.vaultKey) break;
    state.working = `Importing ${index + 1} of ${items.length}: ${item.name || "video"}… Keep this screen open.`;
    paint();
    try {
      const response = await fetch(galleryUrl(item.id, "video"));
      if (!response.ok) throw new Error(`Could not read ${item.name || "a video"} from the gallery.`);
      const blob = await response.blob();
      const file = new File([blob], item.name || "video.mp4", { type: item.mime || blob.type || "video/mp4" });
      const meta = await inspectFile(file, "video");
      const print = await fingerprint(file, meta.duration);
      if (prints.has(print)) {
        skipped += 1;
        continue;
      }
      prints.add(print);
      let fileId;
      const key = await filmKeyFor(destinationFor(clips.length, item));
      try {
        fileId = await rememberGalleryFile(file, key);
      } finally {
        key.fill(0);
      }
      if (!keepInMemory) state.blobs.delete(fileId);
      const hit = cache[galleryKey(item)];
      clips.push({
        id: crypto.randomUUID(),
        kind: "video",
        name: file.name,
        duration: meta.duration,
        width: meta.width,
        height: meta.height,
        type: file.type,
        fileId,
        trimIn: 0,
        trimOut: meta.duration,
        tags: hit?.tags || [],
        embedding: hit?.embedding || null,
        facets: hit?.facets || null,
        tagger: hit?.embedding ? hit.tagger : "",
        chapters: [],
        sourceKey: galleryKey(item),
        fingerprint: print,
        size: file.size,
        addedAt: Date.now(),
      });
    } catch (err) {
      error = `${friendly(err)} Imported ${clips.length} of ${items.length}.`;
      break;
    }
  }
  } finally {
    await stayAwake(false);
  }
  return { clips, error, skipped };
}

function blobFor(meta) {
  const blob = state.blobs.get(meta.fileId);
  if (!blob) throw new Error("A clip is missing from this phone.");
  return blob;
}

async function hydrateFile(fileId, type) {
  const owner = state.library.find((project) =>
    [...project.clips, project.music, project.output].some((item) => item?.fileId === fileId));
  await hydrate(owner || { clips: [{ fileId, type }], music: null, output: null });
}

async function hydrate(project) {
  const generation = sessionGeneration;
  const key = project.filmKey
    ? await openFilmKey(state.limited ? state.limitedKey : state.vaultKey, project.filmKey)
    : state.vaultKey;
  if (!key) throw new Error("Full vault access is required.");
  try {
  const ids = [
    ...project.clips.map((clip) => clip.fileId),
    project.music?.fileId,
    project.output?.fileId,
  ].filter(Boolean);
  for (const fileId of ids) {
    if (generation !== sessionGeneration) throw new Error("Vault session ended.");
    if (state.blobs.has(fileId)) continue;
    const chunkMeta = await kvGet(`file:${fileId}:meta`);
    const saved = chunkMeta ? null : await kvGet(`file:${fileId}`);
    if (!chunkMeta && !saved) continue;
    const meta = project.clips.find((clip) => clip.fileId === fileId) || project.music || {};
    const type = meta.type || (project.output?.fileId === fileId ? "video/mp4" : "");
    let blob;
    if (chunkMeta && chunkMeta.bytes > 32 * 1024 * 1024 && navigator.storage?.getDirectory) {
      const root = await navigator.storage.getDirectory();
      const handle = await root.getFileHandle(`film-${fileId}`, { create: true });
      const writable = await handle.createWritable();
      await decryptToSink(key, chunkMeta, (index) => kvGet(`file:${fileId}:${index}`), (plain) => writable.write(plain));
      await writable.close();
      blob = await handle.getFile();
    } else if (chunkMeta) {
      blob = await decryptBlobChunked(key, { ...chunkMeta, type }, (index) => kvGet(`file:${fileId}:${index}`));
    } else {
      const bytes = await decryptBytes(key, saved);
      blob = new Blob([bytes], { type });
    }
    if (generation !== sessionGeneration) throw new Error("Vault session ended.");
    state.blobs.set(fileId, blob);
  }
  } finally {
    if (key !== state.vaultKey) key.fill(0);
  }
}

function clearSession() {
  sessionGeneration++;
  state.abort?.abort();
  state.vaultKey?.fill(0);
  state.limitedKey?.fill(0);
  state.vaultKey = null;
  state.limitedKey = null;
  state.limited = false;
  state.migrationPaused = false;
  state.galleryReloadRequired = false;
  state.recoveryPasswordUnsaved = false;
  state.slotId = null;
  for (const item of state.previewUrls) URL.revokeObjectURL(item.url);
  state.previewUrls = [];
  if (state.done?.url) URL.revokeObjectURL(state.done.url);
  if (state.done?.originalUrl) URL.revokeObjectURL(state.done.originalUrl);
  state.blobs.clear();
  state.library = [];
  state.tagQuery = "";
  state.galleryCache = null;
  state.people = [];
  state.draft = null;
  state.done = null;
}

function readPasswords() {
  const password = document.getElementById("password")?.value || "";
  const again = document.getElementById("password2")?.value || "";
  return { password, again };
}

async function failAuth(err) {
  if (err.record) {
    state.record = err.record;
    await kvSet("vault", err.record);
  }
  state.error = err.code === "locked" ? `Try again in ${formatWait(err.waitSeconds)}.` : err.message;
  paint();
}

const actions = {
  async "create-lock"(button) {
    button?.closest("form")?.requestSubmit?.();
  },
  async "confirm-phrase"() {},
  async unlock() {},
  "show-recover"() {
    state.error = "";
    state.screen = "recover";
    paint();
  },
  "show-unlock"() {
    state.error = "";
    state.decoyHint = false;
    state.screen = "unlock";
    paint();
  },
  "show-erase"() {
    state.error = "";
    state.screen = "erase";
    paint();
  },
  "show-library"() {
    for (const item of state.previewUrls) URL.revokeObjectURL(item.url);
    state.previewUrls = [];
    state.screen = "library";
    state.error = "";
    paint();
  },
  decoy() {
    state.decoyHint = true;
    paint();
    document.getElementById("password")?.focus();
  },
  "home-theme"(button) {
    if (!["jean", "rogue", "storm"].includes(button.dataset.theme)) return;
    state.homeTheme = button.dataset.theme;
    paint();
  },
  "show-share"() {
    state.error = "";
    state.screen = "share";
    paint();
  },
  "show-done"() {
    state.error = "";
    state.screen = "done";
    paint();
  },
  lock() {
    clearSession();
    state.error = "";
    state.screen = "unlock";
    paint();
  },
  async "limited-code"() {
    const full = window.prompt("Enter your full vault password.");
    if (!full) return;
    const code = window.prompt("Choose a limited code (at least 8 characters).");
    if (!code) return;
    if (window.prompt("Repeat the limited code.") !== code) {
      state.error = "The limited codes don’t match.";
      paint();
      return;
    }
    try {
      const authenticated = await unlock(state.record, full);
      state.record = authenticated.record;
      await kvSet("vault", state.record);
      const sameSlot = !authenticated.limited && authenticated.slotId === state.slotId;
      authenticated.vaultKey?.fill(0);
      authenticated.limitedKey?.fill(0);
      if (!sameSlot) throw new Error("The password must belong to this vault.");
      const changed = await setLimitedCode(state.record, full, code, Date.now(), []);
      const verify = await limitedKeyForFullSession(changed.record, state.slotId, state.vaultKey);
      if (!verify) throw new Error("The password must belong to this vault.");
      verify.fill(0);
      await publishLimited(changed.record);
      state.notice = "Limited code saved.";
      state.error = "";
    } catch (err) {
      if (err.record) {
        state.record = err.record;
        await kvSet("vault", err.record);
      }
      state.error = friendly(err);
    }
    paint();
  },
  async "toggle-limited"(button) {
    const project = state.library.find((item) => item.id === button.dataset.id);
    if (!project) return;
    const key = await limitedKeyForFullSession(state.record, state.slotId, state.vaultKey);
    if (!key) {
      state.error = "Set a limited code first.";
      paint();
      return;
    }
    key.fill(0);
    const previous = project.limitedShared;
    project.limitedShared = !previous;
    try {
      await persistNow();
      state.error = "";
    } catch (err) {
      project.limitedShared = previous;
      state.error = friendly(err);
    }
    paint();
  },
  "hide-install"() {
    localStorage.setItem("fnk-install-hide", "1");
    paint();
  },
  async install() {
    if (!state.installEvent) return;
    state.installEvent.prompt();
    await state.installEvent.userChoice.catch(() => {});
    state.installEvent = null;
    paint();
  },
  async "copy-phrase"() {
    const words = (state.pending?.phrase || []).map((word, i) => `${i + 1}. ${word}`).join("\n");
    try {
      await navigator.clipboard.writeText(words);
      state.error = "";
    } catch {
      state.error = "Copy isn’t available. Write the words down.";
      paint();
    }
  },
  "new-film"() {
    state.draft = blankDraft();
    state.error = "";
    state.screen = "edit";
    paint();
  },
  "import-media"() {
    if (nativeGallery()) {
      openGallery();
      return;
    }
    if (state.screen !== "edit" || !state.draft) {
      state.draft = blankDraft();
      state.error = "";
      state.screen = "edit";
    } else if (state.draft.studioMode !== "video") {
      state.transitionFrom = state.draft.studioMode || "video";
      state.draft.studioMode = "video";
      saveDraft();
    }
    paint();
    const input = document.getElementById("media-input");
    if (!input) return;
    input.accept = "video/*,image/*";
    input.click();
  },
  "pick-media"() {
    document.getElementById("media-input")?.click();
  },
  "pick-video"() {
    const input = document.getElementById("media-input");
    if (!input) return;
    input.accept = "video/*";
    input.click();
  },
  "pick-photo"() {
    const input = document.getElementById("media-input");
    if (!input) return;
    input.accept = "image/*";
    input.click();
  },
  "pick-studio"(button) {
    if (!state.draft) return;
    const next = button.dataset.studio;
    if (!STUDIO[next]) return;
    state.transitionFrom = state.draft.studioMode || "video";
    state.draft.studioMode = next;
    state.flight = next !== "export" && !reducedMotion() ? next : null;
    paint();
    saveDraft();
  },
  "pick-music"() {
    document.getElementById("music-input")?.click();
  },
  "pick-look"(button) {
    const next = applyPreset(button.dataset.look);
    state.draft = { ...state.draft, ...next, name: state.draft.name, clips: state.draft.clips, music: state.draft.music, id: state.draft.id, status: "draft", output: null };
    state.error = "";
    paint();
  },
  "pick-res"(button) {
    state.draft.resolution = button.dataset.res;
    state.error = "";
    paint();
  },
  "pick-slow"(button) {
    state.draft.slowMo = Number(button.dataset.slow);
    paint();
  },
  "move-clip"(button) {
    const index = Number(button.dataset.index);
    const dir = Number(button.dataset.dir);
    const next = index + dir;
    if (next < 0 || next >= state.draft.clips.length) return;
    const clips = state.draft.clips;
    [clips[index], clips[next]] = [clips[next], clips[index]];
    saveDraft().then(paint);
  },
  async "remove-clip"(button) {
    const [clip] = state.draft.clips.splice(Number(button.dataset.index), 1);
    await saveDraft();
    if (clip && !state.library.some((project) =>
      [...project.clips, project.music, project.output].some((item) => item?.fileId === clip.fileId))) {
      state.blobs.delete(clip.fileId);
      await deleteStored(clip.fileId);
    }
    paint();
  },
  async "open-project"(button) {
    const generation = sessionGeneration;
    const project = state.library.find((item) => item.id === button.dataset.id);
    if (!project) return;
    await hydrate(project);
    if (generation !== sessionGeneration) return;
    if ((state.limited || state.migrationPaused) && !(project.status === "ready" && project.output)) {
      for (const item of state.previewUrls) URL.revokeObjectURL(item.url);
      state.previewUrls = project.clips.filter((clip) => state.blobs.has(clip.fileId)).map((clip) => ({
        url: URL.createObjectURL(state.blobs.get(clip.fileId)), kind: clip.kind, name: clip.name,
      }));
      state.draft = project;
      state.screen = "limited-film";
      paint();
      return;
    }
    if (project.status === "ready" && project.output) {
      const blob = state.blobs.get(project.output.fileId);
      state.done = {
        url: URL.createObjectURL(blob),
        width: project.output.width,
        height: project.output.height,
        duration: project.output.duration,
        notes: ["Opened from the vault on this phone."],
        filename: fileName(project.name),
      };
      state.screen = "done";
      paint();
      return;
    }
    state.draft = { ...applyPreset(project.look || "movie"), ...project, clips: project.clips.map((clip) => ({ ...clip })) };
    state.screen = "edit";
    paint();
  },
  async "delete-project"(button) {
    const project = state.library.find((item) => item.id === button.dataset.id);
    if (!project) return;
    const ids = [...(project.clips || []).map((clip) => clip.fileId), project.music?.fileId, project.output?.fileId];
    const shared = new Set();
    for (const other of state.library) {
      if (other.id === project.id) continue;
      for (const clip of other.clips || []) shared.add(clip.fileId);
      if (other.music?.fileId) shared.add(other.music.fileId);
      if (other.output?.fileId) shared.add(other.output.fileId);
    }
    state.library = state.library.filter((item) => item.id !== project.id);
    await persistNow();
    for (const fileId of ids.filter((id) => id && !shared.has(id))) {
      state.blobs.delete(fileId);
      await deleteStored(fileId);
    }
    paint();
  },
  "cancel-render"() {
    state.abort?.abort();
  },
  async "create-film"(button) {
    if (button.disabled) return;
    syncDraftFromDom();
    const plan = buildTimeline(state.draft.clips, state.draft);
    if (plan.error || !state.draft.clips.length) {
      state.error = plan.error || "Add a video or a photo first.";
      paint();
      return;
    }
    state.abort = new AbortController();
    state.screen = "render";
    state.working = "Starting…";
    state.error = "";
    paint();
    const project = {
      ...state.draft,
      openingTitle: (state.draft.name || "").trim(),
      clips: state.draft.clips.map((clip) => ({ ...clip, blob: blobFor(clip) })),
      music: state.draft.music ? { ...state.draft.music, blob: blobFor(state.draft.music) } : null,
    };
    const store = enhanceStore();
    await stayAwake(true);
    await sweepRenders();
    try {
      const result = await renderFilm(project, plan, {
        signal: state.abort.signal,
        enhanceStore: project.enhance ? store : null,
        onProgress(progress) {
          const label = document.querySelector("[data-progress-label]");
          const bar = document.querySelector("[data-progress-bar]");
          if (label) label.textContent = progress.label;
          if (bar) bar.style.width = `${Math.round((progress.frame / progress.total) * 100)}%`;
        },
      });
      const free = await freeStorageBytes();
      const message = spaceMessage(free, result.blob.size || 0);
      if (message) throw new Error(message);
      const key = await draftFilmKey();
      let fileId;
      try {
        fileId = await rememberFile(result.blob, key);
      } finally {
        key.fill(0);
      }
      if (result.enhancedFrames > 0 && result.enhanceMs > 0) {
        localStorage.setItem(ENHANCE_MS_KEY, String(Math.round(result.enhanceMs / result.enhancedFrames)));
      }
      if (project.enhance) await clearEnhanceStore();
      // A streamed render lives in a temporary disk file that the next render sweeps; reopening
      // the film later decrypts the vault copy instead.
      if (!result.streamed) state.blobs.set(fileId, result.blob);
      state.draft.status = "ready";
      state.draft.output = {
        fileId,
        width: result.width,
        height: result.height,
        duration: result.duration,
        bytes: result.blob.size,
      };
      await saveDraft();
      state.done = {
        url: URL.createObjectURL(result.blob),
        width: result.width,
        height: result.height,
        duration: result.duration,
        notes: result.notes,
        filename: fileName(state.draft.name),
        originalUrl: originalPreviewUrl(),
        blob: result.blob,
        ms: result.ms,
        backend: result.backend,
      };
      state.screen = "done";
      paint();
    } catch (err) {
      if (project.enhance) await store.save().catch(() => {});
      if (err?.name === "AbortError") {
        state.error = project.enhance
          ? "Stopped. No film was saved, but the Enhance pictures made so far are kept and will be reused when you start again."
          : "Stopped. Nothing new was saved.";
      } else {
        state.error = friendly(err);
      }
      state.screen = "edit";
      paint();
    } finally {
      await stayAwake(false);
    }
  },
  download() {
    const link = document.createElement("a");
    link.href = state.done.url;
    link.download = state.done.filename || "film.mp4";
    document.body.appendChild(link);
    link.click();
    link.remove();
  },
  "pick-aspect"(button) {
    state.draft.aspect = button.dataset.aspect;
    if (state.draft.aspect !== "16:9") state.draft.letterbox = false;
    paint();
  },
  "pick-frame"(button) {
    state.draft.frame = button.dataset.frame;
    paint();
  },
  "pick-audio"(button) {
    state.draft.audioMode = button.dataset.audio;
    paint();
  },
  async "auto-color"() {
    const clip = state.draft.clips.find((item) => item.kind === "video") || state.draft.clips[0];
    if (!clip) return;
    const sample = await sampleClipFrame(blobFor(clip), Math.min(1, (Number(clip.duration) || 1) * 0.2));
    if (!sample) {
      state.error = "Could not sample that clip for auto color.";
      paint();
      return;
    }
    const suggestion = suggestCorrection(sample.rgba);
    Object.assign(state.draft, suggestion);
    await saveDraft();
    paint();
  },
  async "insert-clip"(button) {
    const host = Number(button.dataset.index);
    const card = button.closest(".clip");
    const incoming = Number(card.querySelector("[data-trim=insertIndex]")?.value) - 1;
    const at = Number(card.querySelector("[data-trim=insertAt]")?.value);
    if (!Number.isInteger(incoming) || !state.draft.clips[incoming]) {
      state.error = "Type the clip number to insert, starting at 1.";
      paint();
      return;
    }
    state.draft.clips = insertClipAt(state.draft.clips, host, incoming, at);
    state.error = "";
    await saveDraft();
    paint();
  },
  async "find-scenes"(button) {
    const index = Number(button.dataset.index);
    const clip = state.draft.clips[index];
    if (!clip || clip.kind !== "video") return;
    const found = await sampleChapters(blobFor(clip), clip);
    clip.chapters = found;
    if (found.length > 1) {
      const pieces = [];
      for (let i = 0; i < found.length; i++) {
        const start = found[i].time;
        const end = found[i + 1]?.time || Number(clip.trimOut || clip.duration);
        pieces.push({ ...clip, id: crypto.randomUUID(), name: found[i].title, trimIn: start, trimOut: end, cutIn: null, cutOut: null, chapters: [] });
      }
      state.draft.clips.splice(index, 1, ...pieces);
    }
    await saveDraft();
    paint();
  },
  async "rename-chapter"(button) {
    const clip = state.draft.clips[Number(button.dataset.index)];
    const chapter = clip?.chapters?.[Number(button.dataset.chapter)];
    if (!chapter) return;
    const title = window.prompt("Scene name", chapter.title);
    if (title) chapter.title = title.slice(0, 60);
    await saveDraft();
    paint();
  },
  async "drop-tag"(button) {
    const clip = state.draft.clips[Number(button.dataset.index)];
    if (!clip) return;
    clip.tags = editTags(clip.tags, { remove: button.dataset.tag });
    await saveDraft();
    paint();
  },
  "apply-tag-filter"() {
    state.tagQuery = document.getElementById("tag-query")?.value || "";
    paint();
  },
  async "tag-library"() {
    if (state.tagging) return;
    const queue = [];
    for (const project of state.library) {
      for (const clip of project.clips || []) {
        if (clip.kind === "video" && clip.tagger !== TAGGER_ID) queue.push({ project, clip });
      }
    }
    if (!queue.length) {
      state.error = "Every saved video already has tags from this model.";
      paint();
      return;
    }
    state.tagging = { done: 0, total: queue.length };
    state.error = "";
    paint();
    for (const item of queue) {
      try {
        await hydrateFile(item.clip.fileId, item.clip.type);
        const file = state.blobs.get(item.clip.fileId);
        if (file) await applyTags(item.clip, file);
        if (!state.draft?.clips?.some((clip) => clip.fileId === item.clip.fileId)) state.blobs.delete(item.clip.fileId);
      } catch (err) {
        state.error = friendly(err);
      }
      state.tagging.done += 1;
      await persist();
      const node = document.querySelector("[data-action=tag-library]");
      if (node) node.textContent = `Tagging ${state.tagging.done} of ${state.tagging.total}`;
    }
    state.tagging = null;
    paint();
  },
  async "group-similar"() {
    if (!nativeGallery()) return groupInApp();
    if (state.scanning) {
      state.notice = "Still scanning the phone. You can leave and come back.";
      paint();
      return;
    }
    state.error = "";
    const status = await galleryAccess(true);
    if (status === "denied") {
      state.notice = "Video access is off, so only videos already in the app were compared.";
      return groupInApp();
    }
    await scanGallery();
    if (!state.vaultKey) return;
    if (state.screen !== "library") {
      state.notice = "Phone scan finished. Tap Group similar videos to see the matches.";
      return;
    }
    showSimilar();
  },
  async "gallery-back"() {
    state.gallery = null;
    state.error = "";
    state.screen = state.galleryFrom === "edit" && state.draft ? "edit" : "library";
    paint();
  },
  async "gallery-allow"() {
    const status = await galleryAccess(true, true);
    state.gallery = { status, items: status === "denied" ? [] : galleryItems(), selected: new Set() };
    paint();
  },
  "gallery-settings"() {
    window.FnkAndroid?.openAppSettings?.();
  },
  "gallery-select-all"() {
    const g = state.gallery;
    if (!g) return;
    const imported = importedKeys(state.library);
    const open = g.items.filter((item) => !imported.has(galleryKey(item)));
    const all = open.length && open.every((item) => g.selected.has(item.id));
    g.selected = all ? new Set() : new Set(open.map((item) => item.id));
    paint();
  },
  "gallery-picker"() {
    const keep = state.galleryFrom === "edit" && state.draft;
    if (!keep) state.draft = blankDraft();
    state.gallery = null;
    state.error = "";
    state.draft.studioMode = "video";
    state.screen = "edit";
    paint();
    const input = document.getElementById("media-input");
    if (!input) return;
    input.accept = "video/*,image/*";
    input.click();
  },
  async "gallery-import"() {
    const g = state.gallery;
    if (!g) return;
    const chosen = g.items.filter((item) => g.selected.has(item.id));
    if (!chosen.length) return;
    const into = state.galleryFrom === "edit" && state.draft ? state.draft : null;
    const destinations = [];
    const room = into ? Math.max(0, 8 - into.clips.length) : 0;
    const { clips, error, skipped } = await importGalleryVideos(chosen, Boolean(into), (index) => {
      if (into && index < room) return into;
      const batch = Math.floor((index - room) / 8);
      return destinations[batch] ||= blankDraft();
    });
    let rest = clips;
    if (into && clips.length) {
      into.clips.push(...clips.slice(0, room));
      rest = clips.slice(room);
      for (const clip of rest) state.blobs.delete(clip.fileId);
      upsert(into);
    }
    const batches = importBatches(rest);
    for (const [index, batch] of batches.entries()) {
      const project = destinations[index];
      project.name = batch.name;
      project.clips = batch.items;
      upsert(project);
    }
    if (clips.length) await persist();
    state.gallery = null;
    state.error = error || "";
    const where = [into && clips.length - rest.length ? "this film" : "", batches.length ? batches.map((batch) => `“${batch.name}”`).join(", ") : ""].filter(Boolean).join(" and ");
    const dupes = skipped ? ` Skipped ${skipped} duplicate${skipped === 1 ? "" : "s"}.` : "";
    state.notice = clips.length
      ? `Imported ${clips.length} of ${chosen.length} video${chosen.length === 1 ? "" : "s"} into ${where}.${dupes} Tag videos on this phone to group them.`
      : dupes.trim();
    state.screen = into ? "edit" : "library";
    paint();
  },
  async "find-duplicates"() {
    if (state.checking) return;
    state.error = "";
    const refs = clipRefs(state.library);
    const thumbs = new Map();
    const missing = [...new Map(refs.filter((ref) => !ref.fingerprint || !ref.size).map((ref) => [ref.fileId, ref])).values()];
    if (missing.length) {
      state.checking = { done: 0, total: missing.length };
      paint();
      await stayAwake(true);
      try {
        for (const ref of missing) {
          if (!state.vaultKey) return;
          try {
            const clip = state.library.find((p) => p.id === ref.projectId)?.clips.find((c) => c.id === ref.clipId);
            await hydrateFile(ref.fileId, clip?.type);
            const blob = state.blobs.get(ref.fileId);
            if (blob) {
              const print = await fingerprint(blob, ref.duration);
              for (const project of state.library) {
                for (const other of project.clips || []) {
                  if (other.fileId !== ref.fileId) continue;
                  other.fingerprint = print;
                  other.size = blob.size;
                }
              }
              const thumb = await thumbFor(blob, ref.kind);
              if (thumb) thumbs.set(ref.fileId, thumb);
              if (!state.draft?.clips?.some((c) => c.fileId === ref.fileId)) state.blobs.delete(ref.fileId);
            }
          } catch {
            /* unreadable clip: leave it out */
          }
          state.checking.done += 1;
          const node = document.querySelector("[data-action=find-duplicates]");
          if (node) node.textContent = `Checking ${state.checking.done} of ${state.checking.total}`;
          if (state.checking.done % 10 === 0) await persist();
        }
        await persist();
      } finally {
        state.checking = null;
        await stayAwake(false);
      }
    }
    const all = clipRefs(state.library);
    const exact = duplicateGroups(all);
    const possible = possibleDuplicates(all, exact);
    const groups = [...exact, ...possible];
    for (const group of groups) {
      for (const item of group.items) {
        if (thumbs.has(item.fileId)) continue;
        try {
          await hydrateFile(item.fileId, null);
          const blob = state.blobs.get(item.fileId);
          if (blob) thumbs.set(item.fileId, await thumbFor(blob, item.kind));
          if (!state.draft?.clips?.some((c) => c.fileId === item.fileId)) state.blobs.delete(item.fileId);
        } catch {
          /* no picture */
        }
      }
    }
    state.dupes = { groups, exact: exact.length, possible: possible.length, thumbs, selected: new Set(groups.flatMap((group) => group.selected)) };
    if (state.screen === "library") {
      state.screen = "dupes";
      paint();
    } else {
      state.notice = "Duplicate check finished. Tap Find duplicates to see it.";
    }
  },
  "dupes-back"() {
    state.dupes = null;
    state.error = "";
    state.screen = "library";
    paint();
  },
  async "delete-dupes"() {
    const d = state.dupes;
    if (!d || !d.selected.size) return;
    const plan = deletionPlan(state.library, d.groups, [...d.selected]);
    if (plan.error) {
      state.error = plan.error;
      paint();
      return;
    }
    const count = d.selected.size;
    const mb = (plan.bytes / (1024 * 1024)).toFixed(1);
    const ok = window.confirm(`Delete ${count} selected cop${count === 1 ? "y" : "ies"}? They are removed from their films${plan.freeFiles.length ? ` and about ${mb} MB is freed` : ""}. This cannot be undone.`);
    if (!ok) return;
    for (const project of state.library) {
      const gone = plan.removals.get(project.id);
      if (!gone) continue;
      project.clips = (project.clips || []).filter((clip) => !gone.has(clip.id));
      if (state.draft?.id === project.id) state.draft.clips = state.draft.clips.filter((clip) => !gone.has(clip.id));
    }
    for (const fileId of plan.freeFiles) {
      state.blobs.delete(fileId);
      await deleteStored(fileId);
    }
    await persist();
    state.dupes = null;
    state.error = "";
    state.notice = `Deleted ${count} cop${count === 1 ? "y" : "ies"}${plan.freeFiles.length ? ` and freed about ${mb} MB` : ""}.`;
    state.screen = "library";
    paint();
  },
  "similar-back"() {
    state.similar = null;
    state.error = "";
    state.screen = "library";
    paint();
  },
  async "similar-import"() {
    const s = state.similar;
    if (!s) return;
    const chosen = [];
    const seen = new Set();
    const anchors = new Set();
    const precedingAnchors = new Map();
    for (const group of s.groups) {
      if (group.clip) anchors.add(group.clip.fileId);
      for (const item of group.matches) {
        if (s.selected.has(item.key) && !seen.has(item.key)) {
          seen.add(item.key);
          chosen.push(item);
          precedingAnchors.set(item.key, anchors.size);
        }
      }
    }
    const destinations = [];
    const destination = (index) => destinations[index] ||= blankDraft();
    const { clips, error, skipped } = await importGalleryVideos(chosen, false, (index, item) =>
      destination(Math.floor((index + precedingAnchors.get(item.key)) / 8)));
    const byKey = new Map(clips.map((clip) => [clip.sourceKey, clip]));
    const ordered = [];
    const used = new Set();
    for (const group of s.groups) {
      if (group.clip && !used.has(group.clip.fileId)) {
        used.add(group.clip.fileId);
        const { projectId, projectName, ...clip } = group.clip;
        ordered.push({ ...clip });
      }
      for (const item of group.matches) {
        const clip = byKey.get(item.key);
        if (clip && !used.has(clip.fileId)) {
          used.add(clip.fileId);
          ordered.push(clip);
        }
      }
    }
    state.similar = null;
    if (ordered.length < 2) {
      if (clips.length) {
        const batch = importBatches(clips)[0];
        const project = destination(0);
        project.name = batch.name;
        project.clips = batch.items;
        if (!await persistSimilarFilms([project], clips.map((clip) => clip.fileId))) return;
      }
      state.error = error || "Pick at least one match to make a Similar clips film.";
      state.screen = "library";
      paint();
      return;
    }
    const imported = new Set(clips.map((clip) => clip.fileId));
    const films = similarFilms(ordered).map((film, index) => {
      const draft = destination(index);
      draft.name = film.name;
      draft.clips = film.clips;
      return draft;
    });
    const newFileIds = clips.map((clip) => clip.fileId);
    try {
      for (const film of films) {
        for (const clip of film.clips) {
          if (imported.has(clip.fileId)) continue;
          const owner = state.library.find((project) => project.clips.some((item) => item.fileId === clip.fileId));
          if (!owner) throw new Error("A clip is missing from this phone.");
          clip.fileId = await copyGalleryAnchor(clip, owner, film);
          newFileIds.push(clip.fileId);
        }
      }
    } catch (err) {
      for (const fileId of newFileIds) {
        state.blobs.delete(fileId);
        try { await deleteStored(fileId); } catch { /* best effort */ }
      }
      state.error = friendly(err);
      state.screen = "library";
      paint();
      return;
    }
    if (!await persistSimilarFilms(films, newFileIds)) return;
    state.draft = state.library.find((project) => project.id === films[0].id);
    state.screen = "working";
    state.working = "Opening Similar clips…";
    paint();
    try {
      await hydrate(state.draft);
    } catch (err) {
      state.error = friendly(err);
    }
    state.error = error || state.error || "";
    state.notice = films.length > 1
      ? `Made ${films.length} films, Similar clips 1 to ${films.length}, with up to 8 clips each. The others are in Your films.`
      : `Imported ${clips.length} matching video${clips.length === 1 ? "" : "s"}.${skipped ? ` Skipped ${skipped} duplicate${skipped === 1 ? "" : "s"}.` : ""}`;
    state.screen = "edit";
    paint();
  },
  async "share-locked"() {
    const blob = state.done?.blob;
    if (!blob) return;
    const password = window.prompt("Share password. The other person needs this. It is not your vault password.");
    if (!password) return;
    const again = window.prompt("Repeat the share password");
    if (password !== again) {
      state.error = "The share passwords don’t match.";
      paint();
      return;
    }
    const bytes = new Uint8Array(await blob.arrayBuffer());
    const sealed = await nencEncrypt(bytes, password, { chunkSize: 1024 * 1024 });
    const file = new File([sealed], (state.done.filename || "film.mp4").replace(/\.mp4$/, "") + ".nenc", { type: "application/octet-stream" });
    if (navigator.share && navigator.canShare?.({ files: [file] })) {
      await navigator.share({ files: [file], title: "Locked video" });
      return;
    }
    const link = document.createElement("a");
    link.href = URL.createObjectURL(file);
    link.download = file.name;
    link.click();
  },
  "export-subs"() {
    const cues = state.draft?.cues || [];
    const text = toVtt(cues.length ? cues : []);
    const blob = new Blob([cues.length ? text : toSrt([])], { type: "text/vtt" });
    const link = document.createElement("a");
    link.href = URL.createObjectURL(blob);
    link.download = "captions.vtt";
    link.click();
  },
};

const limitedActions = new Set(["lock", "show-library", "open-project"]);
const pausedActions = new Set(["lock", "show-library", "open-project", "home-theme"]);
const serializedActions = new Set(["limited-code", "toggle-limited", "delete-project"]);
for (const [name, action] of Object.entries(actions)) {
  actions[name] = function (...args) {
    if (state.limited && !limitedActions.has(name)) return;
    if (state.migrationPaused && !pausedActions.has(name)) return;
    if (serializedActions.has(name)) return serializeVaultWrite(() => {
      if (state.limited || state.migrationPaused) return;
      return action.apply(this, args);
    });
    return action.apply(this, args);
  };
}

function fileName(name) {
  const clean = String(name || "film").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40);
  return `${clean || "film"}.mp4`;
}

function friendly(err) {
  const text = String(err?.message || err);
  if (/VideoEncoder|save a finished video/i.test(text)) return text;
  if (/quota/i.test(text)) return text;
  return text || "Something went wrong while building the film.";
}

function syncDraftFromDom() {
  if (!state.draft) return;
  const name = document.getElementById("film-name");
  if (name) state.draft.name = name.value;
  document.querySelectorAll("[data-field]").forEach((input) => {
    if (input.type === "range") state.draft[input.dataset.field] = sliderValue(input.dataset.field, input.value);
    if (input.type === "checkbox") state.draft[input.dataset.field] = input.checked;
    if (input.id === "film-name") state.draft.name = input.value;
  });
}

app.addEventListener("click", (event) => {
  const button = event.target.closest("[data-action]");
  if (!button || button.disabled) return;
  if (button.type === "submit") return;
  const fn = actions[button.dataset.action];
  if (fn) fn(button);
});

app.addEventListener("submit", async (event) => {
  const form = event.target.closest("form");
  if (!form) return;
  event.preventDefault();
  if (state.limited || state.migrationPaused) return;
  const action = form.dataset.action;
  state.error = "";
  if (action === "create-lock") {
      const { password, again } = readPasswords();
      const second = document.getElementById("second")?.value || "";
      const second2 = document.getElementById("second2")?.value || "";
      if (second || second2) {
        if (second.length < MIN_PASSWORD) {
          state.error = `The second password needs at least ${MIN_PASSWORD} characters.`;
          paint();
          return;
        }
        if (second !== second2) {
          state.error = "The second passwords don’t match.";
          paint();
          return;
        }
        if (second === password) {
          state.error = "Use a different second password.";
          paint();
          return;
        }
      }
      if (password.length < MIN_PASSWORD) {
      state.error = `Use at least ${MIN_PASSWORD} characters.`;
      paint();
      return;
    }
    if (password !== again) {
      state.error = "The passwords don’t match.";
      paint();
      return;
    }
    state.screen = "working";
    state.working = "Creating the lock…";
    paint();
    try {
      const phrase = generatePhrase();
      state.pending = await createVault(password, phrase, PRODUCTION_SCRYPT, second || null);
      state.quiz = phraseQuizIndexes(12, 3);
      state.screen = "phrase";
      paint();
    } catch (err) {
      state.error = err.message;
      state.screen = "setup";
      paint();
    }
    return;
  }
  if (action === "confirm-phrase") {
    const words = state.pending?.phrase || [];
    for (const input of form.querySelectorAll("[data-quiz]")) {
      const index = Number(input.dataset.quiz);
      if (input.value.trim().toLowerCase() !== words[index]) {
        state.error = "Those words don’t match. They’re still listed above.";
        paint();
        return;
      }
    }
    await kvSet("vault", state.pending.record);
    state.record = state.pending.record;
    state.vaultKey = state.pending.vaultKey;
    state.slotId = state.pending.slotId || null;
    state.pending = null;
    state.library = [];
    state.galleryCache = null;
    await persist();
    state.screen = "library";
    paint();
    return;
  }
  if (action === "unlock") {
    const password = document.getElementById("password").value;
    state.screen = "working";
    state.working = "Checking the password…";
    paint();
    try {
      await vaultWrites;
      state.record = await kvGet("vault");
      const opened = await unlock(state.record, password);
      state.record = opened.record;
      state.vaultKey = opened.vaultKey || null;
      state.limitedKey = opened.limitedKey || null;
      state.limited = Boolean(opened.limited);
      state.slotId = opened.slotId || null;
      try {
        await kvSet("vault", opened.record);
      } catch {
        // Successful authentication is usable, but nothing else may be written.
        state.migrationPaused = true;
      }
      await loadLibrary();
      state.screen = "library";
      paint();
    } catch (err) {
      clearSession();
      state.screen = "unlock";
      await failAuth(err);
    }
    return;
  }
  if (action === "recover") {
    const phrase = document.getElementById("phrase").value;
    const { password, again } = readPasswords();
    if (password !== again) {
      state.error = "The passwords don’t match.";
      paint();
      return;
    }
    state.screen = "working";
    state.working = "Checking the recovery words…";
    paint();
    try {
      await vaultWrites;
      state.record = await kvGet("vault");
      const previousRecord = state.record;
      const opened = await recover(state.record, phrase, password);
      state.record = opened.record;
      state.vaultKey = opened.vaultKey;
      state.slotId = opened.slotId || null;
      try {
        await kvSet("vault", opened.record);
      } catch {
        // The password update may not have committed; never claim it was saved.
        state.record = previousRecord;
        state.migrationPaused = true;
        state.recoveryPasswordUnsaved = true;
      }
      await loadLibrary();
      state.screen = "library";
      paint();
    } catch (err) {
      clearSession();
      state.screen = "recover";
      await failAuth(err);
    }
    return;
  }
  if (action === "erase") {
    if (document.getElementById("confirm").value.trim() !== "ERASE") {
      state.error = "Type ERASE to confirm.";
      paint();
      return;
    }
    clearSession();
    await wipeDb();
    state.record = null;
    state.library = [];
    state.galleryCache = null;
    state.screen = "setup";
    paint();
  }
});

app.addEventListener("input", (event) => {
  if (state.limited || state.migrationPaused) return;
  const input = event.target;
  if (input.id === "compare-slider") {
    const before = document.querySelector("[data-compare=before]");
    if (before) before.style.clipPath = `inset(0 ${input.value}% 0 0)`;
    return;
  }
  if (!state.draft) return;
  if (input.id === "film-name") state.draft.name = input.value;
  if (input.dataset?.person && state.people) {
    const person = state.people.find((item) => item.id === input.dataset.person);
    if (person) person.name = input.value.slice(0, 40);
  }
  if (input.id === "caption-script") {
    const plan = buildTimeline(state.draft.clips, state.draft);
    state.draft.cues = cuesFromScript(input.value, plan.duration || 1);
  }
  if (input.dataset.field && input.type === "range") {
    state.draft[input.dataset.field] = sliderValue(input.dataset.field, input.value);
    const val = input.parentElement.querySelector(".val");
    if (val) val.textContent = input.value;
  }
  if (input.type === "checkbox" && input.dataset.field) state.draft[input.dataset.field] = input.checked;
  const plan = buildTimeline(state.draft.clips, state.draft);
  const node = document.querySelector(".plan");
  if (node) {
    node.textContent = plan.error
      ? plan.error
      : `${plan.duration.toFixed(1)}s · ${plan.frameCount} frames · ${RESOLUTIONS[state.draft.resolution].label}${plan.message ? ` · ${plan.message}` : ""}`;
  }
  const create = document.querySelector("[data-action=create-film]");
  if (create) create.disabled = Boolean(plan.error) || state.draft.clips.length === 0;
});

app.addEventListener("play", (event) => {
  if (event.target?.dataset?.compare !== "after") return;
  const before = document.querySelector("[data-compare=before]");
  if (!before) return;
  before.currentTime = event.target.currentTime;
  before.play().catch(() => {});
}, true);

app.addEventListener("change", async (event) => {
  if (state.limited || state.migrationPaused) return;
  const pick = event.target?.dataset;
  if (pick?.galleryPick != null && state.gallery) {
    const id = Number(pick.galleryPick);
    if (event.target.checked) state.gallery.selected.add(id);
    else state.gallery.selected.delete(id);
    const button = document.querySelector("[data-gallery-count]");
    if (button) {
      button.textContent = `Import selected (${state.gallery.selected.size})`;
      button.disabled = state.gallery.selected.size === 0;
    }
    return;
  }
  if (pick?.dupePick != null && state.dupes) {
    if (event.target.checked) state.dupes.selected.add(pick.dupePick);
    else state.dupes.selected.delete(pick.dupePick);
    const button = document.querySelector("[data-dupe-count]");
    if (button) {
      button.textContent = `Delete selected copies (${state.dupes.selected.size})`;
      button.disabled = state.dupes.selected.size === 0;
    }
    return;
  }
  if (pick?.similarPick != null && state.similar) {
    if (event.target.checked) state.similar.selected.add(pick.similarPick);
    else state.similar.selected.delete(pick.similarPick);
    const count = state.similar.groups.reduce((sum, group) => sum + group.matches.filter((item) => state.similar.selected.has(item.key)).length, 0);
    const button = document.querySelector("[data-similar-count]");
    if (button) button.textContent = `Import matches and make Similar clips (${count})`;
    return;
  }
  if (event.target?.dataset?.person) {
    await persist();
  }
  if (event.target?.dataset?.trim && state.draft) {
    const name = event.target.dataset.trim;
    if (name !== "insertIndex" && name !== "insertAt") {
      const clip = state.draft.clips[Number(event.target.dataset.clip)];
      if (clip) {
        clip[name] = event.target.value === "" ? null : Number(event.target.value);
        await saveDraft();
        const plan = buildTimeline(state.draft.clips, state.draft);
        const node = document.querySelector(".plan");
        if (node) node.textContent = plan.error || `${plan.duration.toFixed(1)}s · ${plan.frameCount} frames`;
      }
    }
  }
  if (event.target.id === "media-input") {
    state.error = "";
    state.screen = "working";
    state.working = "Saving the clip on this phone…";
    paint();
    const prints = knownPrints();
    let skipped = 0;
    try {
      for (const file of event.target.files || []) {
        if (state.draft.clips.length >= 8) {
          state.error = "Eight clips is the limit.";
          break;
        }
        const kind = file.type.startsWith("image/") ? "image" : file.type.startsWith("video/") ? "video" : "";
        if (!kind) {
          state.error = "Choose a video or a photo.";
          continue;
        }
        const meta = await inspectFile(file, kind);
        const print = await fingerprint(file, meta.duration);
        if (prints.has(print)) {
          skipped += 1;
          continue;
        }
        prints.add(print);
        const key = await draftFilmKey();
        let fileId;
        try {
          fileId = await rememberFile(file, key);
        } finally {
          key.fill(0);
        }
        const clip = {
          fingerprint: print,
          size: file.size,
          addedAt: Date.now(),
          id: crypto.randomUUID(),
          kind,
          name: file.name,
          duration: meta.duration,
          width: meta.width,
          height: meta.height,
          type: file.type,
          fileId,
          trimIn: 0,
          trimOut: meta.duration,
          tags: [],
          chapters: [],
        };
        if (kind === "video" && file.size < 400 * 1024 * 1024) {
          try {
            await applyTags(clip, file);
          } catch {
            clip.tags = [];
          }
        }
        state.draft.clips.push(clip);
      }
      await saveDraft();
      if (skipped) state.notice = `Skipped ${skipped} duplicate${skipped === 1 ? "" : "s"} already in your films.`;
      state.screen = "edit";
      paint();
    } catch (err) {
      state.error = friendly(err);
      state.screen = "edit";
      paint();
    }
  }
  if (event.target.id === "music-input") {
    const file = event.target.files?.[0];
    if (!file) return;
    try {
      if (state.draft.music) {
        state.blobs.delete(state.draft.music.fileId);
        await kvDel(`file:${state.draft.music.fileId}`);
      }
      const key = await draftFilmKey();
      let fileId;
      try {
        fileId = await rememberFile(file, key);
      } finally {
        key.fill(0);
      }
      state.draft.music = { name: file.name, type: file.type || "audio/*", fileId };
      const beatPcm = await decodeMusicPeaks(file);
      if (beatPcm) state.draft.beats = detectBeats(beatPcm.samples, beatPcm.sampleRate);
      await saveDraft();
      paint();
    } catch (err) {
      state.error = friendly(err);
      paint();
    }
  }
});

function inspectFile(file, kind) {
  const url = URL.createObjectURL(file);
  if (kind === "image") {
    return new Promise((resolve, reject) => {
      const image = new Image();
      image.onload = () => {
        URL.revokeObjectURL(url);
        resolve({ width: image.naturalWidth, height: image.naturalHeight, duration: 0 });
      };
      image.onerror = () => {
        URL.revokeObjectURL(url);
        reject(new Error("That photo could not be opened. Try a JPG or PNG."));
      };
      image.src = url;
    });
  }
  return new Promise((resolve, reject) => {
    const video = document.createElement("video");
    video.preload = "metadata";
    video.onloadedmetadata = () => {
      const duration = video.duration;
      const width = video.videoWidth;
      const height = video.videoHeight;
      URL.revokeObjectURL(url);
      if (!Number.isFinite(duration) || duration <= 0) {
        reject(new Error("That video has no usable length."));
        return;
      }
      resolve({ width, height, duration });
    };
    video.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error("That video could not be opened on this phone."));
    };
    video.src = url;
  });
}

async function loadLibrary() {
  if (state.limited) {
    const shared = state.record.limitedSlots?.find((slot) => slot.slotId === state.slotId)?.shared;
    const parsed = shared ? JSON.parse(new TextDecoder().decode(await decryptBytes(state.limitedKey, shared))) : { projects: [] };
    state.library = parsed.projects || [];
    state.people = [];
    state.galleryCache = null;
    return;
  }
  let saved = await kvGet(libraryKey());
  if (!saved && state.slotId) {
    const legacy = await kvGet("library");
    if (legacy) {
      let matches = false;
      try {
        await decryptBytes(state.vaultKey, legacy);
        matches = true;
      } catch {
        // A legacy library belonging to another slot must remain untouched.
      }
      if (matches) {
        saved = legacy;
        if (!state.migrationPaused) {
          try {
            await kvSet(libraryKey(), legacy);
            await kvDel("library");
          } catch {
            state.migrationPaused = true;
          }
        }
      }
    }
  }
  if (!saved) {
    state.library = [];
    state.galleryCache = null;
    state.people = [];
    return;
  }
  const bytes = await decryptBytes(state.vaultKey, saved);
  const parsed = JSON.parse(new TextDecoder().decode(bytes));
  state.library = parsed.projects || [];
  state.people = parsed.people || [];
  if (state.migrationPaused) return;
  try {
    state.library = await migrateLibrary({
      projects: state.library,
      vaultKey: state.vaultKey,
      journalKey: `migration:${state.slotId || "legacy"}`,
      get: kvGet,
      set: kvSet,
      del: kvDel,
      saveLibrary: async (projects) => {
        const payload = new TextEncoder().encode(JSON.stringify({ projects, people: state.people }));
        const encrypted = await encryptBytes(state.vaultKey, payload);
        await migrationStorageWrite(() => kvSet(libraryKey(), encrypted));
      },
    });
  } catch (error) {
    if (!(error instanceof MigrationStorageError)) throw error;
    // A write may have succeeded before reporting failure; reload the durable
    // library rather than exposing the migration's stale in-memory snapshot.
    const durable = await kvGet(libraryKey());
    const reloaded = JSON.parse(new TextDecoder().decode(await decryptBytes(state.vaultKey, durable)));
    state.library = reloaded.projects || [];
    state.people = reloaded.people || [];
    state.migrationPaused = true;
  }
}

window.addEventListener("beforeinstallprompt", (event) => {
  event.preventDefault();
  state.installEvent = event;
  if (document.querySelector(".install")) paint();
});

if ("serviceWorker" in navigator) {
  navigator.serviceWorker.register("./sw.js").catch(() => {});
}

function originalPreviewUrl() {
  const clip = state.draft?.clips?.find((item) => item.kind === "video");
  if (!clip) return "";
  try {
    return URL.createObjectURL(blobFor(clip));
  } catch {
    return "";
  }
}

function seekVideo(video, time) {
  return new Promise((resolve) => {
    const done = () => {
      video.removeEventListener("seeked", done);
      resolve();
    };
    video.addEventListener("seeked", done);
    const target = Math.min(Math.max(time, 0), Math.max((video.duration || 1) - 0.05, 0));
    if (Math.abs((video.currentTime || 0) - target) < 0.01) {
      video.removeEventListener("seeked", done);
      resolve();
      return;
    }
    video.currentTime = target;
  });
}

function frameFromVideo(video, width, height) {
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  ctx.drawImage(video, 0, 0, width, height);
  return { rgba: ctx.getImageData(0, 0, width, height).data, width, height };
}

function withVideo(file, run) {
  return new Promise((resolve) => {
    const own = typeof file !== "string";
    const url = own ? URL.createObjectURL(file) : file;
    const video = document.createElement("video");
    video.muted = true;
    video.preload = "auto";
    video.onloadeddata = async () => {
      try {
        resolve(await run(video));
      } catch {
        resolve(null);
      } finally {
        if (own) URL.revokeObjectURL(url);
      }
    };
    video.onerror = () => {
      if (own) URL.revokeObjectURL(url);
      resolve(null);
    };
    video.src = url;
  });
}

function sampleFrames(file, count) {
  return withVideo(file, async (video) => {
    const frames = [];
    const duration = Number.isFinite(video.duration) ? video.duration : 0;
    const long = Math.max(video.videoWidth || 320, video.videoHeight || 180);
    const scale = long > 320 ? 320 / long : 1;
    const width = Math.max(64, Math.round((video.videoWidth || 320) * scale));
    const height = Math.max(64, Math.round((video.videoHeight || 180) * scale));
    for (let i = 0; i < count; i++) {
      await seekVideo(video, duration ? (duration * (i + 1)) / (count + 1) : 0);
      frames.push(frameFromVideo(video, width, height));
    }
    return frames;
  }).then((frames) => frames || []);
}

async function applyTags(clip, file) {
  const frames = await sampleFrames(file, 4);
  if (!frames.length) return;
  let audio = null;
  if (file.size < 80 * 1024 * 1024) audio = await decodeMusicPeaks(file);
  const described = await describeFrames({ frames, audio, people: state.people });
  clip.tags = described.tags;
  clip.embedding = described.embedding;
  clip.facets = described.facets;
  clip.tagger = described.tagger;
  state.people = described.people;
}

async function sampleClipFrame(file, time) {
  return withVideo(file, async (video) => {
    await seekVideo(video, time);
    return frameFromVideo(video, 48, 27);
  });
}

async function sampleChapters(file, clip) {
  const result = await withVideo(file, async (video) => {
    const duration = Number(clip.trimOut || video.duration || clip.duration || 0);
    const start = Number(clip.trimIn || 0);
    const count = 12;
    const times = [];
    const diffs = [];
    let previous = null;
    for (let i = 0; i < count; i++) {
      const time = start + ((duration - start) * i) / Math.max(1, count - 1);
      await seekVideo(video, time);
      const frame = frameFromVideo(video, 48, 27);
      times.push(time);
      if (previous) {
        let sum = 0;
        for (let p = 0; p < frame.rgba.length; p += 4) {
          sum += Math.abs(frame.rgba[p] - previous[p]) + Math.abs(frame.rgba[p + 1] - previous[p + 1]) + Math.abs(frame.rgba[p + 2] - previous[p + 2]);
        }
        diffs.push(sum / (frame.rgba.length / 4) / (255 * 3));
      }
      previous = frame.rgba;
    }
    return detectChapters(diffs, times, 0.2);
  });
  return result || [{ time: Number(clip.trimIn || 0), title: "Scene 1" }];
}

async function decodeMusicPeaks(file) {
  if (typeof AudioContext === "undefined" || file.size > 32 * 1024 * 1024) return null;
  try {
    const ctx = new AudioContext();
    const audio = await ctx.decodeAudioData((await file.arrayBuffer()).slice(0));
    await ctx.close();
    return { samples: audio.getChannelData(0).slice(), sampleRate: audio.sampleRate };
  } catch {
    return null;
  }
}

async function boot() {
  const opening = reducedMotion() ? Promise.resolve() : new Promise((resolve) => setTimeout(resolve, 800));
  try {
    state.record = await kvGet("vault");
    state.screen = state.record ? "unlock" : "setup";
  } catch {
    state.screen = "blocked";
    state.error = "This browser is blocking saved data. Leave private mode and open the app again.";
  }
  await opening;
  paint();
}

boot();

if (new URLSearchParams(location.search).has("e2e")) {
  window.__FNK = {
    renderFilm,
    sampleCorner,
    buildTimeline,
    outputSize,
    applyPreset,
    encodeCanvasFilm,
    FPS,
    RESOLUTIONS,
    screen: () => state.screen,
  };
}
