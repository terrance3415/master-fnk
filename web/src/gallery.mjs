/** Pure helpers for phone-gallery import and gallery-wide "Group similar". No DOM, no I/O. */
import { facetSimilarity, groupSimilar } from "./tags.mjs";

export const FILM_CLIP_LIMIT = 8;
export const SIMILAR_THRESHOLD = 0.9;

/** Cache key for one MediaStore video: changes when the file is edited or replaced. */
export function galleryKey(item) {
  return `${item.id}:${item.modified ?? 0}`;
}

export function chunk(list, size = FILM_CLIP_LIMIT) {
  const out = [];
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
  return out;
}

/** Keys of gallery videos already copied into the vault (clips remember where they came from). */
export function importedKeys(library) {
  const keys = new Set();
  for (const project of library || []) {
    for (const clip of project.clips || []) if (clip.sourceKey) keys.add(clip.sourceKey);
  }
  return keys;
}

/** Gallery videos that still need a scan: not imported, and not cached for this model version. */
export function scanQueue(items, cache, tagger, imported = new Set()) {
  return (items || []).filter((item) => {
    const key = galleryKey(item);
    if (imported.has(key)) return false;
    const hit = cache?.[key];
    return !(hit && hit.tagger === tagger); // a failed read is cached too, until the file changes
  });
}

/** Gallery items joined with their cached facets/embedding, ready for facetSimilarity. */
export function scannedGallery(items, cache, imported = new Set()) {
  const out = [];
  for (const item of items || []) {
    const key = galleryKey(item);
    if (imported.has(key)) continue;
    const hit = cache?.[key];
    if (hit?.embedding && hit?.facets) out.push({ ...item, key, embedding: hit.embedding, facets: hit.facets, tags: hit.tags || [] });
  }
  return out;
}

/**
 * Match gallery videos to the clips already in the app. Each gallery video goes to its single
 * best-scoring in-app clip (at or above threshold), so nothing is offered twice.
 * Returns [{ clip, matches: [galleryItem…] }] sorted by most matches first.
 */
export function matchGallery(appClips, gallery, threshold = SIMILAR_THRESHOLD) {
  const anchors = (appClips || []).filter((clip) => clip?.embedding && clip?.facets);
  const buckets = new Map(anchors.map((clip, index) => [index, []]));
  for (const item of gallery || []) {
    let best = -1;
    let bestScore = threshold;
    anchors.forEach((clip, index) => {
      const { score } = facetSimilarity(clip, item);
      if (score >= bestScore) {
        best = index;
        bestScore = score;
      }
    });
    if (best >= 0) buckets.get(best).push({ ...item, score: bestScore });
  }
  return anchors
    .map((clip, index) => ({ clip, matches: buckets.get(index).sort((a, b) => b.score - a.score) }))
    .filter((group) => group.matches.length)
    .sort((a, b) => b.matches.length - a.matches.length);
}

/** Nothing in the app is tagged yet: group gallery (and any tagged imports) among themselves. */
export function groupGalleryOnly(gallery, imported = [], threshold = SIMILAR_THRESHOLD) {
  return groupSimilar([...(imported || []), ...(gallery || [])], threshold).map((group) => ({
    clip: null,
    matches: group,
  }));
}

/** Split clips into Similar clips 1, 2, … each within the per-film limit. */
export function similarFilms(clips, baseName = "Similar clips", size = FILM_CLIP_LIMIT) {
  const parts = chunk(clips, size);
  return parts.map((part, index) => ({ name: parts.length > 1 ? `${baseName} ${index + 1}` : baseName, clips: part }));
}

/** "Imported Dec 6" batches of at most 8 so imports never hit the per-film limit. */
export function importBatches(items, date = new Date(), size = FILM_CLIP_LIMIT) {
  const label = date.toLocaleDateString("en-US", { month: "short", day: "numeric" });
  const parts = chunk(items, size);
  return parts.map((part, index) => ({ name: parts.length > 1 ? `Imported ${label} (${index + 1})` : `Imported ${label}`, items: part }));
}

export function totalBytes(items) {
  return (items || []).reduce((sum, item) => sum + (Number(item.size) || 0), 0);
}

export function formatDuration(ms) {
  const seconds = Math.max(0, Math.round((Number(ms) || 0) / 1000));
  const m = Math.floor(seconds / 60);
  const s = String(seconds % 60).padStart(2, "0");
  return `${m}:${s}`;
}
