import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { hashPassword } from './_auth.js';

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
      // Directory tidak dapat ditulis, coba direktori fallback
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
  staticQrisCode: '',
  qrisSandboxMode: true,
  danaWebhookSecretHash: '',
  updatedBy: 'system',
  updatedAt: new Date().toISOString(),
};

export function sanitizePublicStoreSettings(settings = {}) {
  const merged = {
    ...DEFAULT_STORE_SETTINGS,
    ...(settings || {}),
  };
  const { danaWebhookSecretHash: _secretHash, ...publicSettings } = merged;
  return {
    ...publicSettings,
    hasDanaWebhookSecret: Boolean(process.env.DANA_WEBHOOK_SECRET || settings?.danaWebhookSecretHash),
    danaWebhookConfiguredByEnv: Boolean(process.env.DANA_WEBHOOK_SECRET),
  };
}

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
    note: 'Stok awal menu toko',
    actorUsername: 'system',
    transactionId: '',
    createdAtIso: nowIso,
  }));

  const envAdminPass = String(process.env.POS_ADMIN_PASSWORD || '').trim();
  const initialUsers = [];
  if (envAdminPass.length >= 6) {
    initialUsers.push({
      username: 'admin',
      displayName: 'Administrator',
      role: 'Admin',
      passwordHash: hashPassword(envAdminPass),
      active: true,
      createdAt: nowIso,
      updatedAt: nowIso,
    });
  }

  return {
    users: initialUsers,
    sessions: [],
    revokedTokens: [],
    storeSettings: { ...DEFAULT_STORE_SETTINGS, updatedAt: nowIso },
    products: defaultProducts,
    transactions: [],
    stockLogs,
    qrisIntents: [],
    danaNotifications: [],
  };
}

function normalizeDbShape(db) {
  const next = db && typeof db === 'object' ? db : createInitialDb();
  if (!Array.isArray(next.users)) next.users = [];
  if (!Array.isArray(next.sessions)) next.sessions = [];
  if (!Array.isArray(next.revokedTokens)) next.revokedTokens = [];
  if (!Array.isArray(next.products)) next.products = [];
  if (!Array.isArray(next.transactions)) next.transactions = [];
  if (!Array.isArray(next.stockLogs)) next.stockLogs = [];
  if (!Array.isArray(next.qrisIntents)) next.qrisIntents = [];
  if (!Array.isArray(next.danaNotifications)) next.danaNotifications = [];
  next.storeSettings = {
    ...DEFAULT_STORE_SETTINGS,
    ...(next.storeSettings || {}),
  };
  if (next.revokedTokens.length > 500) next.revokedTokens = next.revokedTokens.slice(0, 500);
  if (next.qrisIntents.length > 200) next.qrisIntents = next.qrisIntents.slice(0, 200);
  if (next.danaNotifications.length > 200) next.danaNotifications = next.danaNotifications.slice(0, 200);
  if (next.stockLogs.length > 1000) next.stockLogs = next.stockLogs.slice(0, 1000);
  return next;
}

function writeFileAtomic(filePath, content) {
  const dir = path.dirname(filePath);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, content, 'utf-8');
  fs.renameSync(tmpPath, filePath);
}

let memoryCache = null;
let memoryCacheMtimeMs = 0;
let memoryCacheSize = -1;
const memoryMedia = new Map();

function readDbFromStorage() {
  const dir = getDataDir();
  if (dir) {
    const dbFile = path.join(dir, 'sellal-db.json');
    if (fs.existsSync(dbFile)) {
      try {
        const stat = fs.statSync(dbFile);
        if (memoryCache && stat.mtimeMs === memoryCacheMtimeMs && stat.size === memoryCacheSize) {
          return structuredClone(memoryCache);
        }
        const parsed = normalizeDbShape(JSON.parse(fs.readFileSync(dbFile, 'utf-8')));
        memoryCache = parsed;
        memoryCacheMtimeMs = stat.mtimeMs;
        memoryCacheSize = stat.size;
        return structuredClone(parsed);
      } catch {
        // Fallback ke seed baru bila file korup
      }
    } else {
      memoryCache = null;
      memoryCacheMtimeMs = 0;
      memoryCacheSize = -1;
    }
    const seeded = normalizeDbShape(createInitialDb());
    try {
      writeFileAtomic(dbFile, JSON.stringify(seeded, null, 2));
      const st = fs.statSync(dbFile);
      memoryCacheMtimeMs = st.mtimeMs;
      memoryCacheSize = st.size;
    } catch {
      // Keep memoryCache
    }
    memoryCache = seeded;
    return structuredClone(seeded);
  }

  if (!memoryCache) {
    memoryCache = normalizeDbShape(createInitialDb());
  }
  return structuredClone(memoryCache);
}

function writeDbToStorage(db) {
  const normalized = normalizeDbShape(db);
  memoryCache = structuredClone(normalized);
  const dir = getDataDir();
  if (dir) {
    const dbFile = path.join(dir, 'sellal-db.json');
    try {
      writeFileAtomic(dbFile, JSON.stringify(normalized, null, 2));
      const st = fs.statSync(dbFile);
      memoryCacheMtimeMs = st.mtimeMs;
      memoryCacheSize = st.size;
    } catch {
      // Keep memoryCache
    }
  }
}

let lockChain = Promise.resolve();

export function withDbRead(fn) {
  const run = lockChain.then(async () => {
    const db = readDbFromStorage();
    return fn(db);
  });
  lockChain = run.catch(() => {});
  return run;
}

export function withDbTransaction(fn) {
  const run = lockChain.then(async () => {
    const db = readDbFromStorage();
    const result = await fn(db);
    writeDbToStorage(db);
    return result;
  });
  lockChain = run.catch(() => {});
  return run;
}

export async function saveMediaAsset(asset) {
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
  if (!/^[a-zA-Z0-9_-]+$/.test(assetId)) return null;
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
