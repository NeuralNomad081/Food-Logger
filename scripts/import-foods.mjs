#!/usr/bin/env node
/*
 * Load nutrition reference data into public.foods.
 *
 *   SUPABASE_URL=... SUPABASE_SERVICE_ROLE_KEY=... node scripts/import-foods.mjs <source> <paths...>
 *
 *   usda <fndds_dir> <sr_legacy_dir>   FoodData Central CSV folders (food.csv, food_nutrient.csv)
 *
 * Data files are downloaded separately and must never be committed.
 */
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { upsertFoods } from './lib/upload.mjs';
import { buildUsdaRows } from './sources/usda.mjs';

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

const COMMANDS = { usda: importUsda };

const [cmd, ...args] = process.argv.slice(2);
if (!COMMANDS[cmd]) {
  console.error(`usage: node scripts/import-foods.mjs <${Object.keys(COMMANDS).join('|')}> <paths...>`);
  process.exit(2);
}
COMMANDS[cmd](args).catch(err => { console.error(err.message); process.exit(1); });
