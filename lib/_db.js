import fs from 'fs';
import os from 'os';
import path from 'path';
import crypto from 'crypto';
import { fileURLToPath } from 'url';
import { getSessionSecret, hashPassword, setRuntimeSessionSecret } from './_auth.js';

// MOCKED — in-memory Redis fallback when REDIS_URL is not configured
const mockRedisStore = new Map();
function createClient() {
  return {
    isOpen: true,
    on: () => {},
    connect: async function () { return this; },
    get: async (k) => mockRedisStore.get(k) ?? null,
    set: async (k, v) => { mockRedisStore.set(k, v); return 'OK'; },
    del: async (k) => mockRedisStore.delete(k),
  };
}

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_DATA_DIR = path.resolve(__dirname, '../data');
const TMP_DATA_DIR = path.join(os.tmpdir(), 'sellal-kasir-data');

function resolveWritableDataDir() {
  for (const dir of [PROJECT_DATA_DIR, TMP_DATA_DIR]) {
    try {
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
      }
      const probe = path.join(dir, `.probe_${process.pid}`);
      fs.writeFileSync(probe, 'ok');
      fs.unlinkSync(probe);
      return dir;
    } catch {
      // Read-only filesystem (e.g. Vercel /var/task), try next directory
    }
  }
  return null;
}

let resolvedDataDir = undefined;
function getDataDir() {
  if (resolvedDataDir === undefined) {
    resolvedDataDir = resolveWritableDataDir();
  }
  return resolvedDataDir;
}

export const DEFAULT_STORE_SETTINGS = {
  storeName: 'SELLAL',
  slogan: 'Fried Chicken & Ayam Geprek',
  ownerName: 'Owner SELLAL',
  address: 'Balapulang, Jawa Tengah',
  phone: '0812-0000-0000',
  socialMedia: '@sellal.balapulang',
  logoAssetId: '',
  paperWidth: '58mm',
  showLogo: true,
  showAddress: true,
  showPhone: true,
  receiptFooter: 'Simpan struk ini sebagai bukti pembayaran yang sah',
  thankYouMessage: 'TERIMA KASIH TELAH BERBELANJA',
  additionalInfo: 'Ditunggu kedatangannya kembali!',
  updatedBy: 'system',
  updatedAt: new Date().toISOString(),
};

function createInitialDb() {
  const nowIso = new Date().toISOString();
  const defaultProducts = [
    { id: 'prod_1', nama: 'Fried Chicken Original', kategori: 'Fried Chicken', deskripsi: 'Ayam goreng tepung renyah gurih original', harga: 12000, stok: 50, minStok: 5, imageAssetId: '', aktif: true, createdAt: nowIso, updatedAt: nowIso },
    { id: 'prod_2', nama: 'Fried Chicken Spicy', kategori: 'Fried Chicken', deskripsi: 'Ayam goreng krispi bumbu pedas spesial', harga: 13000, stok: 50, minStok: 5, imageAssetId: '', aktif: true, createdAt: nowIso, updatedAt: nowIso },
    { id: 'prod_3', nama: 'Ayam Geprek Original', kategori: 'Ayam Geprek', deskripsi: 'Ayam krispi geprek sambal bawang segar', harga: 15000, stok: 40, minStok: 5, imageAssetId: '', aktif: true, createdAt: nowIso, updatedAt: nowIso },
    { id: 'prod_4', nama: 'Ayam Geprek Mozzarella', kategori: 'Ayam Geprek', deskripsi: 'Ayam geprek dengan lelehan keju mozzarella', harga: 20000, stok: 30, minStok: 5, imageAssetId: '', aktif: true, createdAt: nowIso, updatedAt: nowIso },
    { id: 'prod_5', nama: 'Ayam Geprek Sambal Korek', kategori: 'Ayam Geprek', deskripsi: 'Ayam geprek dengan sambal korek ekstra pedas', harga: 16000, stok: 30, minStok: 5, imageAssetId: '', aktif: true, createdAt: nowIso, updatedAt: nowIso },
    { id: 'prod_6', nama: 'Paket Hemat SELLAL (Ayam+Nasi+Es Teh)', kategori: 'Paket Hemat', deskripsi: 'Paket lengkap ayam pilihan, nasi putih, dan es teh', harga: 18000, stok: 30, minStok: 5, imageAssetId: '', aktif: true, createdAt: nowIso, updatedAt: nowIso },
    { id: 'prod_7', nama: 'Nasi Putih', kategori: 'Pelengkap', deskripsi: 'Nasi putih hangat pulen', harga: 5000, stok: 100, minStok: 10, imageAssetId: '', aktif: true, createdAt: nowIso, updatedAt: nowIso },
    { id: 'prod_8', nama: 'Es Teh Manis', kategori: 'Minuman', deskripsi: 'Es teh manis segar', harga: 5000, stok: 100, minStok: 10, imageAssetId: '', aktif: true, createdAt: nowIso, updatedAt: nowIso },
  ];

  const stockLogs = defaultProducts.map((p) => ({
    id: `log_init_${p.id}`,
    productId: p.id,
    productName: p.nama,
    type: 'initial',
    delta: p.stok,
    stockBefore: 0,
    stockAfter: p.stok,
    note: 'Stok awal menu SELLAL',
    actorUsername: 'system',
    transactionId: '',
    createdAtIso: nowIso,
  }));

  return {
    meta: {
      sessionSecret: process.env.SESSION_SECRET || getSessionSecret(),
    },
    users: [
      {
        username: 'admin',
        displayName: 'Administrator',
        role: 'Admin',
        passwordHash: hashPassword('admin123'),
        active: true,
        createdAt: nowIso,
        updatedAt: nowIso,
      },
      {
        username: 'kasir',
        displayName: 'Kasir 1',
        role: 'Kasir',
        passwordHash: hashPassword('kasir123'),
        active: true,
        createdAt: nowIso,
        updatedAt: nowIso,
      },
    ],
    storeSettings: { ...DEFAULT_STORE_SETTINGS },
    products: defaultProducts,
    transactions: [],
    stockLogs,
  };
}

// --- Storage Adapters: 1) Upstash/Vercel KV REST, 2) Standard Redis (REDIS_URL), 3) Atomic File/Tmp/Memory ---
function getRestKvConfig() {
  const rawUrl = String(process.env.UPSTASH_REDIS_REST_URL || process.env.KV_REST_API_URL || '').trim();
  const token = String(process.env.UPSTASH_REDIS_REST_TOKEN || process.env.KV_REST_API_TOKEN || '').trim();
  if (!rawUrl || !token) return null;
  try {
    const parsed = new URL(rawUrl);
    if ((parsed.protocol === 'https:' || parsed.protocol === 'http:') && !parsed.username && !parsed.password) {
      return { url: rawUrl.replace(/\/+$/, ''), token };
    }
  } catch {
    // Not a valid HTTP(S) REST URL
  }
  return null;
}

async function restKvCmd(...args) {
  const cfg = getRestKvConfig();
  if (!cfg) throw new Error('REST KV tidak terkonfigurasi');
  const res = await fetch(cfg.url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${cfg.token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(args),
    signal: AbortSignal.timeout(8000),
  });
  if (!res.ok) throw new Error(`REST KV error (${res.status})`);
  const json = await res.json();
  if (json.error) throw new Error(json.error);
  return json.result;
}

function getTcpRedisUrl() {
  const candidates = [
    process.env.REDIS_URL,
    process.env.KV_URL,
    process.env.UPSTASH_REDIS_REST_URL,
    process.env.KV_REST_API_URL,
  ];
  for (const candidate of candidates) {
    const trimmed = String(candidate || '').trim();
    if (/^rediss?:\/\//i.test(trimmed)) {
      return trimmed;
    }
  }
  return '';
}

let redisClientPromise = null;
let lastRedisFailureAt = 0;
async function getTcpRedis() {
  const url = getTcpRedisUrl();
  if (!url) return null;
  if (!redisClientPromise && Date.now() - lastRedisFailureAt < 5000) {
    return null;
  }
  if (!redisClientPromise) {
    const client = createClient({
      url,
      socket: {
        connectTimeout: 8000,
        reconnectStrategy: (retries) => {
          if (retries >= 1) return new Error('Redis tidak dapat dijangkau');
          return 100;
        },
      },
    });
    client.on('error', (err) => console.error('Redis error:', err?.message || err));
    client.on('end', () => {
      redisClientPromise = null;
    });
    redisClientPromise = client.connect().then(() => {
      lastRedisFailureAt = 0;
      return client;
    }).catch((err) => {
      lastRedisFailureAt = Date.now();
      redisClientPromise = null;
      throw err;
    });
  }
  const client = await redisClientPromise;
  if (!client || !client.isOpen) {
    redisClientPromise = null;
    return null;
  }
  return client;
}

async function runTcpRedis(fn) {
  const client = await getTcpRedis();
  if (!client) return { ok: false, result: null };
  try {
    return { ok: true, result: await fn(client) };
  } catch (err) {
    redisClientPromise = null;
    const retryClient = await getTcpRedis();
    if (!retryClient) throw err;
    return { ok: true, result: await fn(retryClient) };
  }
}

function writeFileAtomic(filePath, content) {
  const dir = path.dirname(filePath);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, content, 'utf-8');
  fs.renameSync(tmpPath, filePath);
}

let memoryCache = null;
const memoryMedia = new Map();
let secretLoadedFromStore = Boolean(process.env.SESSION_SECRET);

function syncSecretFromDb(db) {
  if (!db.meta) db.meta = {};
  if (process.env.SESSION_SECRET) {
    db.meta.sessionSecret = process.env.SESSION_SECRET;
    secretLoadedFromStore = true;
  } else if (!db.meta.sessionSecret) {
    db.meta.sessionSecret = getSessionSecret();
  }
  setRuntimeSessionSecret(db.meta.sessionSecret);
  return db;
}

async function readDbFromStorage() {
  if (getRestKvConfig()) {
    try {
      const raw = await restKvCmd('GET', 'sellal:db:v2');
      if (raw) {
        const parsed = JSON.parse(raw);
        const hadSecret = Boolean(parsed?.meta?.sessionSecret);
        syncSecretFromDb(parsed);
        if (!hadSecret && !process.env.SESSION_SECRET) {
          await restKvCmd('SET', 'sellal:db:v2', JSON.stringify(parsed));
        }
        secretLoadedFromStore = true;
        memoryCache = structuredClone(parsed);
        return parsed;
      }
      const seeded = syncSecretFromDb(createInitialDb());
      await restKvCmd('SET', 'sellal:db:v2', JSON.stringify(seeded));
      secretLoadedFromStore = true;
      memoryCache = structuredClone(seeded);
      return seeded;
    } catch (err) {
      console.warn('Fallback ke penyimpanan lokal karena REST KV gagal:', err?.message);
    }
  }

  if (getTcpRedisUrl()) {
    try {
      const txRes = await runTcpRedis(async (r) => {
        const raw = await r.get('sellal:db:v2');
        if (raw) {
          const parsed = JSON.parse(raw);
          const hadSecret = Boolean(parsed?.meta?.sessionSecret);
          syncSecretFromDb(parsed);
          if (!hadSecret && !process.env.SESSION_SECRET) {
            await r.set('sellal:db:v2', JSON.stringify(parsed));
          }
          return parsed;
        }
        const seeded = syncSecretFromDb(createInitialDb());
        await r.set('sellal:db:v2', JSON.stringify(seeded));
        return seeded;
      });
      if (txRes.ok && txRes.result) {
        secretLoadedFromStore = true;
        memoryCache = structuredClone(txRes.result);
        return txRes.result;
      }
    } catch (err) {
      console.warn('Fallback ke file/memori karena Redis tidak terjangkau:', err?.message);
    }
  }

  if (memoryCache) return structuredClone(memoryCache);

  const hasCloudStore = Boolean(getRestKvConfig() || getTcpRedisUrl());
  const dir = getDataDir();
  if (dir) {
    const dbFile = path.join(dir, 'sellal-db.json');
    if (fs.existsSync(dbFile)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(dbFile, 'utf-8'));
        if (parsed && Array.isArray(parsed.products) && Array.isArray(parsed.users)) {
          syncSecretFromDb(parsed);
          if (!hasCloudStore) secretLoadedFromStore = true;
          memoryCache = parsed;
          return structuredClone(parsed);
        }
      } catch {
        // Fallback to seed
      }
    }
    const seeded = syncSecretFromDb(createInitialDb());
    try {
      writeFileAtomic(dbFile, JSON.stringify(seeded, null, 2));
      if (!hasCloudStore) secretLoadedFromStore = true;
    } catch {
      // Ignore write error on ephemeral FS
    }
    memoryCache = seeded;
    return structuredClone(seeded);
  }

  const seeded = syncSecretFromDb(createInitialDb());
  memoryCache = seeded;
  return structuredClone(seeded);
}

async function writeDbToStorage(db) {
  syncSecretFromDb(db);
  memoryCache = structuredClone(db);
  if (getRestKvConfig()) {
    try {
      await restKvCmd('SET', 'sellal:db:v2', JSON.stringify(db));
      secretLoadedFromStore = true;
      return;
    } catch (err) {
      console.warn('Gagal menulis ke REST KV, menyimpan lokal:', err?.message);
    }
  }
  if (getTcpRedisUrl()) {
    try {
      const txRes = await runTcpRedis(async (r) => {
        await r.set('sellal:db:v2', JSON.stringify(db));
        return true;
      });
      if (txRes.ok) {
        secretLoadedFromStore = true;
        return;
      }
    } catch (err) {
      console.warn('Gagal menulis ke Redis, menyimpan lokal:', err?.message);
    }
  }
  const hasCloudStore = Boolean(getRestKvConfig() || getTcpRedisUrl());
  const dir = getDataDir();
  if (dir) {
    try {
      writeFileAtomic(path.join(dir, 'sellal-db.json'), JSON.stringify(db, null, 2));
      if (!hasCloudStore) secretLoadedFromStore = true;
    } catch {
      // Keep in memoryCache if disk write fails
    }
  }
}

let lockChain = Promise.resolve();

export function withDbRead(fn) {
  const run = lockChain.then(async () => {
    const db = await readDbFromStorage();
    return fn(db);
  });
  lockChain = run.catch(() => {});
  return run;
}

export function withDbTransaction(fn) {
  const run = lockChain.then(async () => {
    const db = await readDbFromStorage();
    const result = await fn(db);
    await writeDbToStorage(db);
    return result;
  });
  lockChain = run.catch(() => {});
  return run;
}

export async function ensureSessionSecretLoaded() {
  if (!secretLoadedFromStore) {
    await withDbRead(() => true);
  }
  return getSessionSecret();
}

export async function saveMediaAsset(asset) {
  if (getRestKvConfig()) {
    try {
      await restKvCmd('SET', `sellal:media:${asset.assetId}`, JSON.stringify(asset));
      return;
    } catch {
      // Fallback
    }
  }
  if (getTcpRedisUrl()) {
    try {
      const r = await getTcpRedis();
      if (r) {
        await r.set(`sellal:media:${asset.assetId}`, JSON.stringify(asset));
        return;
      }
    } catch {
      // Fallback
    }
  }
  memoryMedia.set(asset.assetId, asset);
  const dir = getDataDir();
  if (dir) {
    const mediaDir = path.join(dir, 'media');
    const safePath = path.resolve(mediaDir, `${asset.assetId}.json`);
    if (safePath.startsWith(mediaDir + path.sep)) {
      try {
        writeFileAtomic(safePath, JSON.stringify(asset));
      } catch {
        // Memory fallback active
      }
    }
  }
}

export async function getMediaAsset(assetId) {
  if (!/^[a-zA-Z0-9_\-]+$/.test(assetId)) return null;
  if (getRestKvConfig()) {
    try {
      const raw = await restKvCmd('GET', `sellal:media:${assetId}`);
      return raw ? JSON.parse(raw) : null;
    } catch {
      // Fallback
    }
  }
  if (getTcpRedisUrl()) {
    try {
      const r = await getTcpRedis();
      if (r) {
        const raw = await r.get(`sellal:media:${assetId}`);
        return raw ? JSON.parse(raw) : null;
      }
    } catch {
      // Fallback
    }
  }
  if (memoryMedia.has(assetId)) return memoryMedia.get(assetId);
  const dir = getDataDir();
  if (dir) {
    const mediaDir = path.join(dir, 'media');
    const safePath = path.resolve(mediaDir, `${assetId}.json`);
    if (safePath.startsWith(mediaDir + path.sep) && fs.existsSync(safePath)) {
      const parsed = JSON.parse(fs.readFileSync(safePath, 'utf-8'));
      memoryMedia.set(assetId, parsed);
      return parsed;
    }
  }
  return null;
}
