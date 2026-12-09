import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseCsv, rowsToObjects } from '../scripts/lib/csv.mjs';
import { buildUsdaRows } from '../scripts/sources/usda.mjs';

test('parseCsv handles quotes, escaped quotes and CRLF', () => {
  assert.deepEqual(parseCsv('a,"b,c","d ""e"""\r\n1,2,3\n'), [['a', 'b,c', 'd "e"'], ['1', '2', '3']]);
});

test('parseCsv keeps a quoted newline inside one field', () => {
  assert.deepEqual(parseCsv('"x\ny",z\n'), [['x\ny', 'z']]);
});

test('parseCsv accepts a tab delimiter', () => {
  assert.deepEqual(parseCsv('x\ty\n', '\t'), [['x', 'y']]);
});

test('rowsToObjects keys rows by the header', () => {
  assert.deepEqual(rowsToObjects([['a', 'b'], ['1', '2']]), [{ a: '1', b: '2' }]);
});

test('buildUsdaRows joins foods to energy and macros, dropping foods without energy', () => {
  const foodCsv = '"fdc_id","data_type","description"\n"1001","sr_legacy_food","Rice, white, cooked"\n"1002","sr_legacy_food","Water, tap"\n';
  const nutrientCsv = '"id","fdc_id","nutrient_id","amount"\n'
    + '"1","1001","1008","130"\n"2","1001","1003","2.7"\n"3","1001","1005","28.2"\n"4","1001","1004","0.3"\n'
    + '"5","1002","1003","0"\n';
  assert.deepEqual(buildUsdaRows(foodCsv, nutrientCsv, 'sr_legacy'), [{
    id: 'sr_legacy:1001', source: 'sr_legacy', source_id: '1001', name: 'Rice, white, cooked', brand: null,
    calories: 130, protein_g: 2.7, carbs_g: 28.2, fat_g: 0.3, serving_g: null,
  }]);
});

test('buildUsdaRows reads FNDDS files that use legacy nutrient numbers (208 = energy)', () => {
  const foodCsv = '"fdc_id","data_type","description"\n"2705384","survey_fndds_food","Milk, NFS"\n';
  const nutrientCsv = '"id","fdc_id","nutrient_id","amount"\n'
    + '"1","2705384","208","52"\n"2","2705384","203","3.33"\n"3","2705384","205","4.8"\n"4","2705384","204","2"\n';
  const [row] = buildUsdaRows(foodCsv, nutrientCsv, 'fndds');
  assert.deepEqual([row.calories, row.protein_g, row.carbs_g, row.fat_g], [52, 3.33, 4.8, 2]);
});
