#!/usr/bin/env node
/*
 * Load nutrition reference data into public.foods.
 *
 *   SUPABASE_URL=... SUPABASE_SERVICE_ROLE_KEY=... node scripts/import-foods.mjs <source> <paths...>
 *
 *   usda <fndds_dir> <sr_legacy_dir>   FoodData Central CSV folders (food.csv, food_nutrient.csv)
 *   indb <INDB.xlsx> [sheet name]      Indian Nutrient Databank workbook (first sheet by default)
 *   ifct <compositions.csv>            IFCT 2017 compositions CSV
 *   off <products.csv.gz>              Open Food Facts dump; keeps products sold in India
 *
 * Data files are downloaded separately and must never be committed.
 */
import { readFile } from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import { createGunzip } from 'node:zlib';
import { createInterface } from 'node:readline';
import { join } from 'node:path';
import { upsertFoods } from './lib/upload.mjs';
import { buildUsdaRows } from './sources/usda.mjs';
import { buildIndbRows, INDB_COLUMNS } from './sources/indb.mjs';
import { buildIfctRows, IFCT_COLUMNS } from './sources/ifct.mjs';
import { parseCsv, rowsToObjects, columnIndex } from './lib/csv.mjs';
import { offRowFromTsv, OFF_COLUMNS } from './sources/off.mjs';

function env() {
  const url = process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) throw new Error('Set SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY');
  return { url: url.replace(/\/$/, ''), key };
}

async function importUsda([fnddsDir, srDir]) {
  if (!fnddsDir || !srDir) throw new Error('usage: usda <fndds_dir> <sr_legacy_dir>');
  const opts = env();
  for (const [source, dir] of [['fndds', fnddsDir], ['sr_legacy', srDir]]) {
    const rows = buildUsdaRows(
      await readFile(join(dir, 'food.csv'), 'utf8'),
      await readFile(join(dir, 'food_nutrient.csv'), 'utf8'),
      source,
    );
    console.log(`${source}: ${await upsertFoods(rows, opts)} rows`);
  }
}

// Fail loudly when the file's headers don't match the expected names,
// listing what the file has so the column map can be corrected.
function requireColumns(records, cols, label) {
  const have = Object.keys(records[0] || {});
  const missing = ['id', 'name', 'calories', 'protein_g', 'carbs_g', 'fat_g']
    .map(k => cols[k]).filter(h => !have.includes(h));
  if (missing.length) throw new Error(`${label}: missing columns ${missing.join(', ')}. File has: ${have.join(', ')}`);
}

function cellValue(v) {
  if (v && typeof v === 'object') return v.result ?? v.text ?? v.richText?.map(t => t.text).join('') ?? '';
  return v ?? '';
}

async function importIndb([file, sheetName]) {
  if (!file) throw new Error('usage: indb <INDB.xlsx> [sheet name]');
  const opts = env();
  const { default: ExcelJS } = await import('exceljs');
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.readFile(file);
  const ws = sheetName ? wb.getWorksheet(sheetName) : wb.worksheets[0];
  if (!ws) throw new Error(`no worksheet ${sheetName ?? '(first)'}; have: ${wb.worksheets.map(w => w.name).join(', ')}`);
  const grid = [];
  ws.eachRow(row => grid.push(row.values.slice(1).map(cellValue)));
  const records = rowsToObjects(grid.map(r => r.map(v => String(v).trim())));
  requireColumns(records, INDB_COLUMNS, 'INDB');
  console.log(`indb: ${await upsertFoods(buildIndbRows(records), opts)} rows`);
}

async function importIfct([file]) {
  if (!file) throw new Error('usage: ifct <compositions.csv>');
  const opts = env();
  const records = rowsToObjects(parseCsv(await readFile(file, 'utf8')))
    .map(r => Object.fromEntries(Object.entries(r).map(([k, v]) => [k.includes('; ') ? k.slice(k.lastIndexOf('; ') + 2) : k, v])));
  requireColumns(records, IFCT_COLUMNS, 'IFCT');
  console.log(`ifct: ${await upsertFoods(buildIfctRows(records), opts)} rows`);
}

async function importOff([file]) {
  if (!file) throw new Error('usage: off <en.openfoodfacts.org.products.csv.gz>');
  const opts = env();
  const lines = createInterface({ input: createReadStream(file).pipe(createGunzip()), crlfDelay: Infinity });
  let idx = null;
  let seen = 0;
  let kept = 0;
  const codes = new Set();
  let batch = [];
  for await (const line of lines) {
    const fields = line.split('\t');
    if (!idx) { idx = columnIndex(fields, OFF_COLUMNS, 'Open Food Facts'); continue; }
    if (++seen % 100000 === 0) console.log(`  ${seen} lines, ${kept} kept`);
    const row = offRowFromTsv(fields, idx);
    if (!row || codes.has(row.id)) continue;
    codes.add(row.id);
    batch.push(row);
    kept++;
    if (batch.length >= 500) { await upsertFoods(batch, opts); batch = []; }
  }
  if (batch.length) await upsertFoods(batch, opts);
  console.log(`off: ${kept} rows (from ${seen} products)`);
}

const COMMANDS = { usda: importUsda, indb: importIndb, ifct: importIfct, off: importOff };

const [cmd, ...args] = process.argv.slice(2);
if (!COMMANDS[cmd]) {
  console.error(`usage: node scripts/import-foods.mjs <${Object.keys(COMMANDS).join('|')}> <paths...>`);
  process.exit(2);
}
COMMANDS[cmd](args).catch(err => { console.error(err.message); process.exit(1); });
