// Upsert food rows into public.foods through PostgREST with the service key.
export async function upsertFoods(rows, { url, key, batchSize = 500 }) {
  let done = 0;
  for (let i = 0; i < rows.length; i += batchSize) {
    const batch = rows.slice(i, i + batchSize);
    const res = await fetch(`${url}/rest/v1/foods?on_conflict=id`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        apikey: key,
        Authorization: `Bearer ${key}`,
        Prefer: 'resolution=merge-duplicates,return=minimal',
      },
      body: JSON.stringify(batch),
    });
    if (!res.ok) throw new Error(`upsert failed (${res.status}): ${await res.text()}`);
    done += batch.length;
  }
  return done;
}
