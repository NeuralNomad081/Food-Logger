import { test } from 'node:test';
import assert from 'node:assert/strict';
import { shortcutDate, healthSamples, healthExport, parseExported, rememberExported } from '../pwa/healthexport.js';

const at = (y, m, d, h, min) => new Date(y, m - 1, d, h, min).getTime();
const done = (id, timestamp, a = {}) => ({
  id, timestamp, meal: 'lunch',
  analysis: { status: 'done', calories: 500, protein_g: 30, carbs_g: 50, fat_g: 20, foods: [{ name: 'rice' }, { name: 'dal' }], ...a },
});

test('shortcutDate is local YYYY-MM-DD HH:mm', () => {
  assert.equal(shortcutDate(at(2026, 3, 5, 8, 7)), '2026-03-05 08:07');
});

test('healthSamples keeps analysed meals with calories, oldest first', () => {
  const entries = [
    done('b', at(2026, 1, 2, 13, 0)),
    done('a', at(2026, 1, 1, 9, 30), { calories: 312.345 }),
    { id: 'p', timestamp: at(2026, 1, 3, 9, 0), analysis: { status: 'pending' } },
    done('z', at(2026, 1, 3, 10, 0), { calories: 0 }),
    { id: 'n', timestamp: at(2026, 1, 3, 11, 0) },
  ];
  const s = healthSamples(entries);
  assert.deepEqual(s.map(x => x.id), ['a', 'b']);
  assert.equal(s[0].calories, 312.3);
  assert.equal(s[0].date, '2026-01-01 09:30');
  assert.equal(s[1].name, 'rice, dal');
  assert.deepEqual([s[1].protein_g, s[1].carbs_g, s[1].fat_g], [30, 50, 20]);
});

test('healthSamples treats bad macro values as 0 and falls back to the meal name', () => {
  const [s] = healthSamples([done('x', 1, { protein_g: 'abc', fat_g: -3, foods: [] })]);
  assert.equal(s.protein_g, 0);
  assert.equal(s.fat_g, 0);
  assert.equal(s.name, 'lunch');
});

test('healthExport leaves out already exported ids', () => {
  const entries = [done('a', 1), done('b', 2)];
  const out = healthExport(entries, new Set(['a']), Date.UTC(2026, 0, 1));
  assert.equal(out.format, 'food-logger-health');
  assert.equal(out.version, 1);
  assert.equal(out.exported_at, '2026-01-01T00:00:00.000Z');
  assert.deepEqual(out.samples.map(s => s.id), ['b']);
});

test('parseExported survives missing or corrupt storage', () => {
  assert.equal(parseExported(null).size, 0);
  assert.equal(parseExported('{oops').size, 0);
  assert.equal(parseExported('{"a":1}').size, 0);
  assert.deepEqual([...parseExported('["a",2,"b"]')], ['a', 'b']);
});

test('rememberExported adds new ids and drops deleted entries', () => {
  const kept = rememberExported(new Set(['a', 'gone']), [{ id: 'b' }], ['a', 'b', 'c']);
  assert.deepEqual(kept.sort(), ['a', 'b']);
});
