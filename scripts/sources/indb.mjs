// Indian Nutrient Databank (INDB.xlsx, github.com/lindsayjaacks/Indian-Nutrient-Databank-INDB-)
// → foods rows. Default header names follow the INDB README's variable
// naming; confirm them against the real file before importing.
import { buildRows } from '../lib/rows.mjs';

export const INDB_COLUMNS = {
  id: 'food_code', name: 'food_name',
  calories: 'energy_kcal', protein_g: 'protein_g', carbs_g: 'carb_g', fat_g: 'fat_g',
  serving_g: null,
};

// INDB computes fried dishes as if all the frying oil were eaten, so poori,
// pakoras, kofta curries and raitas come out at 600-800 kcal/100 g. Rows
// above this are left out; those foods fall back to USDA/IFCT or the model.
export const INDB_MAX_KCAL = 500;

export function buildIndbRows(records, columns = {}) {
  return buildRows(records, 'indb', { ...INDB_COLUMNS, ...columns })
    .filter(r => r.calories <= INDB_MAX_KCAL);
}
