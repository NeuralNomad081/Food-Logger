/*
 * Apple Health export. A web app can't write to HealthKit, so the export is a
 * JSON file that an iOS Shortcut reads and turns into "Log Health Sample"
 * actions (Dietary Energy, Protein, Carbohydrates, Total Fat). The steps to
 * build the Shortcut are in README.md.
 *
 * Health has no way to update or dedupe a sample a Shortcut logged, so the
 * app remembers which entry ids it already exported and sends only new ones.
 * Pure functions, no imports.
 */

export const HEALTH_EXPORT_VERSION = 1;

const pad = n => String(n).padStart(2, '0');

// 'YYYY-MM-DD HH:mm' in this device's time zone: the shape Shortcuts reads as
// a date without guessing.
export function shortcutDate(t) {
  const d = new Date(t);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

const num = v => {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? Math.round(n * 10) / 10 : 0;
};

// One sample per analysed meal, oldest first. Entries whose analysis isn't
// done, or that have no calories, are left out, as are ids in `exclude`.
export function healthSamples(entries, exclude = new Set()) {
  return (entries || [])
    .filter(e => e?.analysis?.status === 'done' && !exclude.has(e.id) && num(e.analysis.calories) > 0)
    .sort((a, b) => a.timestamp - b.timestamp)
    .map(e => ({
      id: e.id,
      date: shortcutDate(e.timestamp),
      iso: new Date(e.timestamp).toISOString(),
      meal: e.meal || '',
      name: (e.analysis.foods || []).map(f => f?.name).filter(Boolean).join(', ') || e.meal || 'Meal',
      calories: num(e.analysis.calories),
      protein_g: num(e.analysis.protein_g),
      carbs_g: num(e.analysis.carbs_g),
      fat_g: num(e.analysis.fat_g),
    }));
}

export function healthExport(entries, exclude, now = Date.now()) {
  return {
    format: 'food-logger-health',
    version: HEALTH_EXPORT_VERSION,
    exported_at: new Date(now).toISOString(),
    samples: healthSamples(entries, exclude),
  };
}

// The remembered set of exported ids, read from a stored JSON string.
export function parseExported(raw) {
  try {
    const list = JSON.parse(raw || '[]');
    return new Set(Array.isArray(list) ? list.filter(x => typeof x === 'string') : []);
  } catch {
    return new Set();
  }
}

// Exported ids to store after an export, dropping ids of deleted entries so
// the list doesn't grow forever.
export function rememberExported(previous, samples, liveIds) {
  const live = new Set(liveIds);
  const out = new Set([...previous].filter(id => live.has(id)));
  for (const s of samples) out.add(s.id);
  return [...out];
}
