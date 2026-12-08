/** Shot-change chapter marks from frame-to-frame differences. */

export function detectChapters(diffs, times, threshold = 0.18) {
  const chapters = [{ time: 0, title: "Scene 1" }];
  let last = 0;
  for (let i = 0; i < diffs.length; i++) {
    const time = times[i + 1] ?? times[i] ?? 0;
    if (diffs[i] >= threshold && time - last >= 0.4) {
      chapters.push({ time, title: `Scene ${chapters.length + 1}` });
      last = time;
    }
  }
  return chapters;
}

export function renameChapter(chapters, index, title) {
  return chapters.map((chapter, i) => (i === index ? { ...chapter, title: String(title || chapter.title).slice(0, 60) } : chapter));
}

/**
 * Propose in/out points by trimming dark lead-in and tail frames.
 * samples: [{ time, luma }] spread across the whole clip, luma 0..1.
 * Returns null when there is nothing worth trimming.
 */
export function suggestTrim(samples, duration, minLuma = 0.06) {
  const total = Number(duration) || 0;
  const live = samples.map((sample, i) => (sample.luma >= minLuma ? i : -1)).filter((i) => i >= 0);
  if (!live.length || total <= 0) return null;
  const round = (value) => Math.round(value * 10) / 10;
  const first = live[0];
  const last = live[live.length - 1];
  const start = first === 0 ? 0 : round(samples[first].time);
  const end = last === samples.length - 1 ? round(total) : round(Math.min(total, samples[last + 1].time));
  if (end - start < 0.5) return null;
  if (start === 0 && end >= round(total)) return null;
  return { in: start, out: end };
}
