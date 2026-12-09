// USDA FoodData Central CSV (FNDDS / SR Legacy) → foods rows, per 100 g.
import { parseCsv, columnIndex } from '../lib/csv.mjs';

// SR Legacy uses nutrient ids (1008…); the FNDDS CSV uses the legacy
// nutrient numbers (208…) in the same column. The ranges don't overlap.
export const USDA_NUTRIENTS = {
  1008: 'calories', 1003: 'protein_g', 1005: 'carbs_g', 1004: 'fat_g',
  208: 'calories', 203: 'protein_g', 205: 'carbs_g', 204: 'fat_g',
};

export function buildUsdaRows(foodCsv, foodNutrientCsv, source) {
  const [fHead, ...foods] = parseCsv(foodCsv);
  const fi = columnIndex(fHead, ['fdc_id', 'description'], 'food.csv');
  const byId = new Map();
  for (const r of foods) {
    const id = r[fi.fdc_id];
    if (!id) continue;
    byId.set(id, {
      id: `${source}:${id}`, source, source_id: id, name: (r[fi.description] || '').trim(), brand: null,
      calories: null, protein_g: 0, carbs_g: 0, fat_g: 0, serving_g: null,
    });
  }
  const [nHead, ...nutrients] = parseCsv(foodNutrientCsv);
  const ni = columnIndex(nHead, ['fdc_id', 'nutrient_id', 'amount'], 'food_nutrient.csv');
  for (const r of nutrients) {
    const key = USDA_NUTRIENTS[r[ni.nutrient_id]];
    const food = key && byId.get(r[ni.fdc_id]);
    const amount = Number(r[ni.amount]);
    if (food && r[ni.amount] !== '' && Number.isFinite(amount)) food[key] = amount;
  }
  return [...byId.values()].filter(f => f.calories !== null && f.name);
}
