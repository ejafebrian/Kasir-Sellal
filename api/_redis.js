import { createClient } from 'redis';

let client = null;

export async function getRedis() {
  if (client) return client;
  client = createClient({ url: process.env.REDIS_URL });
  client.on('error', (err) => console.log('Redis Error', err));
  await client.connect();
  return client;
}

// Biar kayak kv.get / kv.set yang kemarin, tapi auto JSON
export async function kvGet(key) {
  const r = await getRedis();
  const val = await r.get(key);
  if (!val) return null;
  try { return JSON.parse(val); } catch { return val; }
}

export async function kvSet(key, value) {
  const r = await getRedis();
  await r.set(key, JSON.stringify(value));
}
