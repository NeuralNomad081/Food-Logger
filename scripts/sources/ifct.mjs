// IFCT 2017 (ICMR-NIN) compositions CSV → foods rows. Default headers are
// INFOODS tagnames as used by the @ifct2017 packages; energy (enerc) is kJ.
import { buildRows } from '../lib/rows.mjs';

export const IFCT_COLUMNS = {
  id: 'code', name: 'name',
  calories: 'enerc', protein_g: 'protcnt', carbs_g: 'choavldf', fat_g: 'fatce',
  serving_g: null, energyUnit: 'kJ',
};

export function buildIfctRows(records, columns = {}) {
  const cols = { ...IFCT_COLUMNS, ...columns };
  return buildRows(records, 'ifct', cols, { kcalPerUnit: cols.energyUnit === 'kJ' ? 1 / 4.184 : 1 });
}
