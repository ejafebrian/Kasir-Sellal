// MOCKED — in-memory, data lost on container sleep
const store = new Map();
export const redis = {
  get: async (k) => store.get(k) ?? null,
  set: async (k, v) => { store.set(k, v); return 'OK'; },
  del: async (k) => store.delete(k),
  incr: async (k) => { const n = (store.get(k) || 0) + 1; store.set(k, n); return n; },
};

export async function getRedis() {
  return redis;
}

export async function kvGet(key) {
  const val = await redis.get(key);
  if (!val) return null;
  try { return JSON.parse(val); } catch { return val; }
}

export async function kvSet(key, value) {
  await redis.set(key, JSON.stringify(value));
}
