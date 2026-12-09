// Open Food Facts product dump (tab-separated, unquoted) → foods rows for
// products sold in India with usable per-100 g nutrition.

function num(v) {
  if (v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

export const OFF_COLUMNS = ['code', 'product_name', 'brands', 'countries_tags', 'energy-kcal_100g',
  'proteins_100g', 'carbohydrates_100g', 'fat_100g', 'serving_quantity'];

export function offRowFromTsv(fields, idx) {
  const countries = (fields[idx.countries_tags] || '').split(',');
  if (!countries.includes('en:india')) return null;
  const code = (fields[idx.code] || '').trim();
  const name = (fields[idx.product_name] || '').trim();
  const kcal = num(fields[idx['energy-kcal_100g']]);
  if (!code || !name || kcal === null || kcal < 0 || kcal > 900) return null;
  const brand = (fields[idx.brands] || '').split(',')[0].trim() || null;
  return {
    id: `off:${code}`, source: 'off', source_id: code, name, brand,
    calories: kcal,
    protein_g: num(fields[idx.proteins_100g]) ?? 0,
    carbs_g: num(fields[idx.carbohydrates_100g]) ?? 0,
    fat_g: num(fields[idx.fat_100g]) ?? 0,
    serving_g: num(fields[idx.serving_quantity]),
  };
}
