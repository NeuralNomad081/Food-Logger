// Turn source records ({header: value}) into public.foods rows.
// cols maps foods fields to the source's header names.

function num(v) {
  if (v === null || v === undefined || v === '') return null;
  const n = typeof v === 'number' ? v : parseFloat(String(v).replace(/,/g, ''));
  return Number.isFinite(n) ? n : null;
}

const round1 = x => Math.round(x * 10) / 10;

export function buildRows(records, source, cols, { kcalPerUnit = 1 } = {}) {
  const rows = [];
  for (const r of records) {
    const id = String(r[cols.id] ?? '').trim();
    const name = String(r[cols.name] ?? '').trim();
    const energy = num(r[cols.calories]);
    if (!id || !name || energy === null || energy < 0) continue;
    rows.push({
      id: `${source}:${id}`, source, source_id: id, name, brand: null,
      calories: round1(energy * kcalPerUnit),
      protein_g: num(r[cols.protein_g]) ?? 0,
      carbs_g: num(r[cols.carbs_g]) ?? 0,
      fat_g: num(r[cols.fat_g]) ?? 0,
      serving_g: cols.serving_g ? num(r[cols.serving_g]) : null,
    });
  }
  return rows;
}
