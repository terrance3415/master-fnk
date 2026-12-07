/** Duplicate finder: content fingerprints, grouping, and a safe deletion plan. No DOM. */

export const FULL_HASH_LIMIT = 64 * 1024 * 1024;
export const EDGE_BYTES = 4 * 1024 * 1024;

function hex(buffer) {
  return [...new Uint8Array(buffer)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * SHA-256 of the whole file under 64 MB; above that, of size + duration + first 4 MB + last 4 MB.
 * The prefix says which, so the two kinds never collide.
 */
export async function fingerprint(blob, duration = 0, subtle = globalThis.crypto.subtle) {
  const size = blob.size;
  if (size < FULL_HASH_LIMIT) return `sha256:${hex(await subtle.digest("SHA-256", await blob.arrayBuffer()))}`;
  const head = new TextEncoder().encode(`${size}|${(Number(duration) || 0).toFixed(1)}|`);
  const first = new Uint8Array(await blob.slice(0, EDGE_BYTES).arrayBuffer());
  const last = new Uint8Array(await blob.slice(size - EDGE_BYTES).arrayBuffer());
  const joined = new Uint8Array(head.length + first.length + last.length);
  joined.set(head, 0);
  joined.set(first, head.length);
  joined.set(last, head.length + first.length);
  return `edges:${hex(await subtle.digest("SHA-256", joined))}`;
}

export function refKey(ref) {
  return `${ref.projectId}:${ref.clipId}`;
}

/** Every clip in the library as a flat reference with what the finder needs. Older films first. */
export function clipRefs(library) {
  const refs = [];
  const list = library || [];
  list.forEach((project, index) => {
    for (const clip of project.clips || []) {
      if (!clip.fileId) continue;
      refs.push({
        projectId: project.id,
        projectName: project.name || "Untitled film",
        clipId: clip.id,
        fileId: clip.fileId,
        kind: clip.kind,
        name: clip.name,
        fingerprint: clip.fingerprint || null,
        size: Number(clip.size) || 0,
        duration: Number(clip.duration) || 0,
        addedAt: Number(clip.addedAt) || 0,
        age: index, // the library lists newest first, so a higher index is older
      });
    }
  });
  return refs;
}

/** Oldest first: a known import time wins; clips from before 1.1.2 count as older. */
export function oldestFirst(a, b) {
  if ((a.addedAt || 0) !== (b.addedAt || 0)) return (a.addedAt || 0) - (b.addedAt || 0);
  return b.age - a.age;
}

function distinctFiles(items) {
  return new Set(items.map((item) => item.fileId)).size;
}

/**
 * Exact duplicates share a fingerprint but are stored as different files. The oldest is kept;
 * other copies are pre-selected for deletion, except clips that point at the kept file itself.
 */
export function duplicateGroups(refs) {
  const byPrint = new Map();
  for (const ref of refs || []) {
    if (!ref.fingerprint) continue;
    if (!byPrint.has(ref.fingerprint)) byPrint.set(ref.fingerprint, []);
    byPrint.get(ref.fingerprint).push(ref);
  }
  const groups = [];
  for (const [print, items] of byPrint) {
    if (distinctFiles(items) < 2) continue;
    const sorted = [...items].sort(oldestFirst);
    const keep = sorted[0];
    groups.push({
      kind: "exact",
      fingerprint: print,
      keep: refKey(keep),
      items: sorted,
      selected: sorted.filter((item) => item.fileId !== keep.fileId).map(refKey),
    });
  }
  return groups;
}

/** Same length (±0.1 s) and size (±1%) but different bytes: shown, never pre-selected. */
export function possibleDuplicates(refs, exact = []) {
  const inExact = new Set(exact.flatMap((group) => group.items.map(refKey)));
  const pool = (refs || []).filter((ref) => ref.kind === "video" && ref.size > 0 && !inExact.has(refKey(ref)));
  const used = new Set();
  const groups = [];
  pool.forEach((ref, index) => {
    if (used.has(index)) return;
    const group = [ref];
    pool.forEach((other, otherIndex) => {
      if (otherIndex === index || used.has(otherIndex) || other.fileId === ref.fileId) return;
      if (ref.fingerprint && other.fingerprint && ref.fingerprint === other.fingerprint) return;
      const sameLength = Math.abs(ref.duration - other.duration) <= 0.1;
      const sameSize = Math.abs(ref.size - other.size) <= Math.max(ref.size, other.size) * 0.01;
      if (sameLength && sameSize) {
        group.push(other);
        used.add(otherIndex);
      }
    });
    if (group.length > 1 && distinctFiles(group) > 1) {
      used.add(index);
      const sorted = group.sort(oldestFirst);
      groups.push({ kind: "possible", keep: refKey(sorted[0]), items: sorted, selected: [] });
    }
  });
  return groups;
}

/**
 * What deleting the selected copies does: which clips leave which films, which stored files
 * can be freed (no remaining clip uses them), and an error if a group would lose every copy.
 */
export function deletionPlan(library, groups, selectedKeys) {
  const selected = new Set(selectedKeys || []);
  for (const group of groups || []) {
    const survivors = group.items.filter((item) => !selected.has(refKey(item)));
    if (!survivors.length) return { error: "Keep at least one copy in each group.", removals: new Map(), freeFiles: [], bytes: 0 };
  }
  const removals = new Map();
  const sizes = new Map();
  for (const group of groups || []) {
    for (const item of group.items) {
      if (!selected.has(refKey(item))) continue;
      if (!removals.has(item.projectId)) removals.set(item.projectId, new Set());
      removals.get(item.projectId).add(item.clipId);
      sizes.set(item.fileId, item.size);
    }
  }
  const stillUsed = new Set();
  for (const project of library || []) {
    const gone = removals.get(project.id) || new Set();
    for (const clip of project.clips || []) if (!gone.has(clip.id)) stillUsed.add(clip.fileId);
    if (project.music?.fileId) stillUsed.add(project.music.fileId);
    if (project.output?.fileId) stillUsed.add(project.output.fileId);
  }
  const freeFiles = [...sizes.keys()].filter((fileId) => !stillUsed.has(fileId));
  const bytes = freeFiles.reduce((sum, fileId) => sum + (sizes.get(fileId) || 0), 0);
  return { error: "", removals, freeFiles, bytes };
}
