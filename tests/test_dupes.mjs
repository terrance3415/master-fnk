import assert from "node:assert/strict";
import test from "node:test";

import { EDGE_BYTES, FULL_HASH_LIMIT, clipRefs, deletionPlan, duplicateGroups, fingerprint, possibleDuplicates, refKey } from "../web/src/dupes.mjs";

test("fingerprints match for identical bytes and differ otherwise; big files use the edges", async () => {
  const a = new Blob([new Uint8Array([1, 2, 3, 4])]);
  const b = new Blob([new Uint8Array([1, 2, 3, 4])]);
  const c = new Blob([new Uint8Array([1, 2, 3, 5])]);
  assert.equal(await fingerprint(a), await fingerprint(b));
  assert.notEqual(await fingerprint(a), await fingerprint(c));
  assert.match(await fingerprint(a), /^sha256:[0-9a-f]{64}$/);
  const big = new Uint8Array(FULL_HASH_LIMIT + 10);
  big[0] = 7;
  const middle = big.slice();
  middle[EDGE_BYTES + 100] = 9; // the middle is not sampled
  const p1 = await fingerprint(new Blob([big]), 12.0);
  assert.match(p1, /^edges:/);
  assert.equal(p1, await fingerprint(new Blob([middle]), 12.04));
  assert.notEqual(p1, await fingerprint(new Blob([big]), 13));
  const tail = big.slice();
  tail[tail.length - 1] = 1;
  assert.notEqual(p1, await fingerprint(new Blob([tail]), 12));
});

const library = [
  { id: "new", name: "Imported Dec 6", clips: [
    { id: "c3", fileId: "f3", kind: "video", fingerprint: "sha256:x", size: 1000, duration: 5, addedAt: 300 },
    { id: "c4", fileId: "f4", kind: "video", fingerprint: "sha256:y", size: 2005, duration: 9.05, addedAt: 300 },
  ] },
  { id: "mid", name: "Similar clips", clips: [
    { id: "c1", fileId: "f1", kind: "video", fingerprint: "sha256:x", size: 1000, duration: 5 },
  ] },
  { id: "old", name: "Beach", clips: [
    { id: "c1", fileId: "f1", kind: "video", fingerprint: "sha256:x", size: 1000, duration: 5 },
    { id: "c2", fileId: "f2", kind: "video", fingerprint: "sha256:x", size: 1000, duration: 5, addedAt: 200 },
    { id: "c5", fileId: "f5", kind: "video", fingerprint: "sha256:z", size: 2000, duration: 9 },
  ] },
];

test("exact groups keep the oldest and never pre-select clips sharing the kept file", () => {
  const groups = duplicateGroups(clipRefs(library));
  assert.equal(groups.length, 1);
  const [group] = groups;
  assert.equal(group.keep, "old:c1", "pre-1.1.2 clip in the oldest film is kept");
  assert.deepEqual(group.selected.sort(), ["new:c3", "old:c2"]);
  assert.ok(!group.selected.includes("mid:c1"), "same stored file in another film is not a copy");
});

test("possible duplicates: same length and size within limits, unchecked", () => {
  const refs = clipRefs(library);
  const exact = duplicateGroups(refs);
  const maybe = possibleDuplicates(refs, exact);
  assert.equal(maybe.length, 1);
  assert.deepEqual(maybe[0].items.map(refKey).sort(), ["new:c4", "old:c5"]);
  assert.deepEqual(maybe[0].selected, []);
});

test("deletion plan frees a file only when nothing else uses it and keeps one per group", () => {
  const groups = duplicateGroups(clipRefs(library));
  const plan = deletionPlan(library, groups, groups[0].selected);
  assert.equal(plan.error, "");
  assert.deepEqual(plan.freeFiles.sort(), ["f2", "f3"]);
  assert.equal(plan.bytes, 2000);
  assert.deepEqual([...plan.removals.get("old")], ["c2"]);
  const shared = deletionPlan(library, groups, ["mid:c1"]);
  assert.deepEqual(shared.freeFiles, [], "f1 is still used by Beach");
  const all = deletionPlan(library, groups, groups[0].items.map(refKey));
  assert.ok(all.error);
});
