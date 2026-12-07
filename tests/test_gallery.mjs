import assert from "node:assert/strict";
import test from "node:test";

import {
  FILM_CLIP_LIMIT,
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
} from "../web/src/gallery.mjs";

const facets = (room) => ({
  room,
  furniture: ["sofa"],
  objects: ["dog"],
  clothing: ["hoodie"],
  actions: ["walking"],
  sequence: ["walking", "sitting"],
  peopleIds: ["p1"],
  audio: ["speech"],
  camera: ["handheld"],
  time: "night",
  lighting: ["lamp"],
  mood: ["calm"],
  posed: "candid",
});
const unit = (i) => Array.from({ length: 8 }, (_, k) => (k === i ? 1 : 0));

test("cache keys change when a gallery video changes and skip cached or imported ones", () => {
  const items = [{ id: 1, modified: 10 }, { id: 2, modified: 20 }, { id: 3, modified: 30 }];
  assert.equal(galleryKey(items[0]), "1:10");
  const cache = { "1:10": { tagger: "m1", embedding: [1] }, "2:19": { tagger: "m1", embedding: [1] } };
  const imported = new Set(["3:30"]);
  assert.deepEqual(scanQueue(items, cache, "m1", imported).map((item) => item.id), [2]);
  assert.deepEqual(scanQueue(items, cache, "m2", imported).map((item) => item.id), [1, 2]);
  const lib = [{ clips: [{ sourceKey: "3:30" }, { sourceKey: null }] }];
  assert.deepEqual([...importedKeys(lib)], ["3:30"]);
});

test("gallery matches go to the single best in-app clip at the threshold", () => {
  const appClips = [
    { id: "a", embedding: unit(0), facets: facets("kitchen") },
    { id: "b", embedding: unit(1), facets: facets("bedroom") },
    { id: "untagged" },
  ];
  const cache = {
    "10:1": { tagger: "m", embedding: unit(0), facets: facets("kitchen") },
    "11:1": { tagger: "m", embedding: unit(1), facets: facets("bedroom") },
    "12:1": { tagger: "m", embedding: unit(5), facets: { room: "beach" } },
  };
  const gallery = scannedGallery([{ id: 10, modified: 1 }, { id: 11, modified: 1 }, { id: 12, modified: 1 }, { id: 13, modified: 1 }], cache);
  assert.equal(gallery.length, 3);
  const groups = matchGallery(appClips, gallery, 0.9);
  assert.equal(groups.length, 2);
  const byClip = Object.fromEntries(groups.map((group) => [group.clip.id, group.matches.map((item) => item.id)]));
  assert.deepEqual(byClip, { a: [10], b: [11] });
  const flat = groups.flatMap((group) => group.matches.map((item) => item.id));
  assert.equal(new Set(flat).size, flat.length, "no gallery video offered twice");
});

test("with nothing tagged in the app, the gallery groups among itself", () => {
  const gallery = [
    { id: 1, key: "1:1", embedding: unit(0), facets: facets("kitchen") },
    { id: 2, key: "2:1", embedding: unit(0), facets: facets("kitchen") },
    { id: 3, key: "3:1", embedding: unit(4), facets: { room: "beach" } },
  ];
  const groups = groupGalleryOnly(gallery, [], 0.9);
  assert.equal(groups.length, 1);
  assert.equal(groups[0].clip, null);
  assert.deepEqual(groups[0].matches.map((item) => item.id), [1, 2]);
});

test("imports and Similar clips films never exceed the per-film clip limit", () => {
  const twenty = Array.from({ length: 20 }, (_, i) => ({ id: i, size: 1000 }));
  const batches = importBatches(twenty, new Date(2026, 11, 6));
  assert.deepEqual(batches.map((batch) => batch.items.length), [8, 8, 4]);
  assert.equal(batches[0].name, "Imported Dec 6 (1)");
  assert.equal(importBatches(twenty.slice(0, 3), new Date(2026, 11, 6))[0].name, "Imported Dec 6");
  const films = similarFilms(twenty);
  assert.deepEqual(films.map((film) => film.name), ["Similar clips 1", "Similar clips 2", "Similar clips 3"]);
  assert.ok(films.every((film) => film.clips.length <= FILM_CLIP_LIMIT));
  assert.equal(similarFilms(twenty.slice(0, 5))[0].name, "Similar clips");
  assert.equal(totalBytes(twenty), 20000);
  assert.equal(formatDuration(65_400), "1:05");
});
