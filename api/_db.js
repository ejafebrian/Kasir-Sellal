import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { hashPassword } from './_auth.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DATA_DIR = path.resolve(__dirname, '../data');
const DB_FILE = path.join(DATA_DIR, 'sellal-db.json');
const MEDIA_DIR = path.join(DATA_DIR, 'media');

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
    users: [
      {
        username: 'admin',
        displayName: 'Administrator SELLAL',
        role: 'Admin',
        passwordHash: hashPassword('admin123'),
        active: true,
        createdAt: nowIso,
        updatedAt: nowIso,
      },
      {
        username: 'kasir',
        displayName: 'Kasir 1 SELLAL',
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

// Upstash REST adapter (optional external permanent cloud KV via HTTPS)
function hasUpstashConfig() {
  return Boolean(process.env.UPSTASH_REDIS_REST_URL && process.env.UPSTASH_REDIS_REST_TOKEN);
}

async function upstashCmd(...args) {
  const url = process.env.UPSTASH_REDIS_REST_URL.replace(/\/+$/, '');
  const token = process.env.UPSTASH_REDIS_REST_TOKEN;
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(args),
  });
  if (!res.ok) {
    throw new Error(`Upstash REST error (${res.status})`);
  }
  const json = await res.json();
  if (json.error) throw new Error(json.error);
  return json.result;
}

function ensureDirs() {
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
  if (!fs.existsSync(MEDIA_DIR)) fs.mkdirSync(MEDIA_DIR, { recursive: true });
}

let memoryCache = null;

async function readDbFromStorage() {
  if (hasUpstashConfig()) {
    const raw = await upstashCmd('GET', 'sellal:db:v2');
    if (raw) {
      return JSON.parse(raw);
    }
    const seeded = createInitialDb();
    await upstashCmd('SET', 'sellal:db:v2', JSON.stringify(seeded));
    return seeded;
  }

  if (memoryCache) return structuredClone(memoryCache);

  ensureDirs();
  if (fs.existsSync(DB_FILE)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(DB_FILE, 'utf-8'));
      if (parsed && Array.isArray(parsed.products) && Array.isArray(parsed.users)) {
        memoryCache = parsed;
        return structuredClone(parsed);
      }
    } catch {
      // Fallback to fresh seed if file was corrupted
    }
  }

  const seeded = createInitialDb();
  writeFileAtomic(DB_FILE, JSON.stringify(seeded, null, 2));
  memoryCache = seeded;
  return structuredClone(seeded);
}

function writeFileAtomic(filePath, content) {
  ensureDirs();
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, content, 'utf-8');
  fs.renameSync(tmpPath, filePath);
}

async function writeDbToStorage(db) {
  if (hasUpstashConfig()) {
    await upstashCmd('SET', 'sellal:db:v2', JSON.stringify(db));
    return;
  }
  writeFileAtomic(DB_FILE, JSON.stringify(db, null, 2));
  memoryCache = structuredClone(db);
}

// Mutex queue to serialize concurrent DB reads/writes safely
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

export async function saveMediaAsset(asset) {
  if (hasUpstashConfig()) {
    await upstashCmd('SET', `sellal:media:${asset.assetId}`, JSON.stringify(asset));
    return;
  }
  ensureDirs();
  const safePath = path.resolve(MEDIA_DIR, `${asset.assetId}.json`);
  if (!safePath.startsWith(MEDIA_DIR + path.sep)) {
    throw new Error('Path aset tidak valid.');
  }
  writeFileAtomic(safePath, JSON.stringify(asset));
}

export async function getMediaAsset(assetId) {
  if (!/^[a-zA-Z0-9_\-]+$/.test(assetId)) return null;
  if (hasUpstashConfig()) {
    const raw = await upstashCmd('GET', `sellal:media:${assetId}`);
    return raw ? JSON.parse(raw) : null;
  }
  ensureDirs();
  const safePath = path.resolve(MEDIA_DIR, `${assetId}.json`);
  if (!safePath.startsWith(MEDIA_DIR + path.sep) || !fs.existsSync(safePath)) {
    return null;
  }
  return JSON.parse(fs.readFileSync(safePath, 'utf-8'));
}
