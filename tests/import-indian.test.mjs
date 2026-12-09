import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildIndbRows } from '../scripts/sources/indb.mjs';
import { buildIfctRows } from '../scripts/sources/ifct.mjs';

test('buildIndbRows maps recipe records and drops ones without energy', () => {
  const rows = buildIndbRows([
    { food_code: 'ASC001', food_name: 'Jeera rice', energy_kcal: '152', protein_g: '3.1', carb_g: '26.4', fat_g: '3.6' },
    { food_code: 'ASC002', food_name: 'Plain water', energy_kcal: '', protein_g: '0', carb_g: '0', fat_g: '0' },
  ]);
  assert.deepEqual(rows, [{
    id: 'indb:ASC001', source: 'indb', source_id: 'ASC001', name: 'Jeera rice', brand: null,
    calories: 152, protein_g: 3.1, carbs_g: 26.4, fat_g: 3.6, serving_g: null,
  }]);
});

test('buildIndbRows reads a serving weight column when mapped', () => {
  const [row] = buildIndbRows(
    [{ food_code: 'X', food_name: 'Dal', energy_kcal: '100', protein_g: '6', carb_g: '12', fat_g: '3', serving: '150' }],
    { serving_g: 'serving' },
  );
  assert.equal(row.serving_g, 150);
});

const ifctRecord = { code: 'A001', name: 'Rice, raw, milled', enerc: '1000', protcnt: '7.9', fatce: '0.5', choavldf: '78.2' };

test('buildIfctRows converts kJ energy to kcal', () => {
  const [row] = buildIfctRows([ifctRecord]);
  assert.equal(row.calories, 239);
  assert.equal(row.id, 'ifct:A001');
  assert.equal(row.source, 'ifct');
  assert.equal(row.carbs_g, 78.2);
});

test('buildIfctRows keeps kcal energy as is', () => {
  const [row] = buildIfctRows([{ ...ifctRecord, enerc: '350' }], { energyUnit: 'kcal' });
  assert.equal(row.calories, 350);
});
