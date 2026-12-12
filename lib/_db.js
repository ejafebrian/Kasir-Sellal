import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import {
  SESSION_TTL_MS,
  generateSessionToken,
  hashPassword,
  hashSessionToken,
  isValidDocId,
} from './_auth.js';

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
};

const DEFAULT_PRODUCTS = [
  { id: 'prod_1', nama: 'Fried Chicken Original', kategori: 'Fried Chicken', deskripsi: 'Ayam goreng tepung renyah gurih original', harga: 12000, stok: 50, minStok: 5, imageAssetId: '', aktif: true },
  { id: 'prod_2', nama: 'Fried Chicken Spicy', kategori: 'Fried Chicken', deskripsi: 'Ayam goreng krispi bumbu pedas spesial', harga: 13000, stok: 50, minStok: 5, imageAssetId: '', aktif: true },
  { id: 'prod_3', nama: 'Ayam Geprek Original', kategori: 'Ayam Geprek', deskripsi: 'Ayam krispi geprek sambal bawang segar', harga: 15000, stok: 40, minStok: 5, imageAssetId: '', aktif: true },
  { id: 'prod_4', nama: 'Ayam Geprek Mozzarella', kategori: 'Ayam Geprek', deskripsi: 'Ayam geprek dengan lelehan keju mozzarella', harga: 20000, stok: 30, minStok: 5, imageAssetId: '', aktif: true },
  { id: 'prod_5', nama: 'Ayam Geprek Sambal Korek', kategori: 'Ayam Geprek', deskripsi: 'Ayam geprek dengan sambal korek ekstra pedas', harga: 16000, stok: 30, minStok: 5, imageAssetId: '', aktif: true },
  { id: 'prod_6', nama: 'Paket Hemat SELLAL (Ayam+Nasi+Es Teh)', kategori: 'Paket Hemat', deskripsi: 'Paket lengkap ayam pilihan, nasi putih, dan es teh', harga: 18000, stok: 30, minStok: 5, imageAssetId: '', aktif: true },
  { id: 'prod_7', nama: 'Nasi Putih', kategori: 'Pelengkap', deskripsi: 'Nasi putih hangat pulen', harga: 5000, stok: 100, minStok: 10, imageAssetId: '', aktif: true },
  { id: 'prod_8', nama: 'Es Teh Manis', kategori: 'Minuman', deskripsi: 'Es teh manis segar', harga: 5000, stok: 100, minStok: 10, imageAssetId: '', aktif: true },
];

const PRIMARY_DB_PATH = path.resolve(process.cwd(), 'data', 'sellal-db.json');
const FALLBACK_DB_PATH = path.resolve('/tmp', 'sellal-db.json');

let activeDbPath = null;
let dbCache = null;
let dbCacheMtimeMs = 0;
let lockQueue = Promise.resolve();

function buildInitialDb() {
  const nowIso = new Date().toISOString();
  const envAdminPass = String(process.env.POS_ADMIN_PASSWORD || '').trim();
  const users = [];
  if (envAdminPass) {
    users.push({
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
    meta: {
      schemaVersion: 2,
      createdAt: nowIso,
      updatedAt: nowIso,
    },
    users,
    sessions: [],
    storeSettings: {
      ...DEFAULT_STORE_SETTINGS,
      updatedAt: nowIso,
    },
    mediaAssets: [],
    products: DEFAULT_PRODUCTS.map((p) => ({
      ...p,
      createdAt: nowIso,
      updatedAt: nowIso,
    })),
    transactions: [],
    stockLogs: DEFAULT_PRODUCTS.map((p) => ({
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
    })),
  };
}

function normalizeDb(raw) {
  const nowIso = new Date().toISOString();
  const base = raw && typeof raw === 'object' ? raw : {};
  return {
    meta: {
      schemaVersion: 2,
      createdAt: base.meta?.createdAt || nowIso,
      updatedAt: base.meta?.updatedAt || nowIso,
    },
    users: Array.isArray(base.users) ? base.users : [],
    sessions: Array.isArray(base.sessions) ? base.sessions : [],
    storeSettings: {
      ...DEFAULT_STORE_SETTINGS,
      ...(base.storeSettings && typeof base.storeSettings === 'object' ? base.storeSettings : {}),
    },
    mediaAssets: Array.isArray(base.mediaAssets) ? base.mediaAssets : [],
    products: Array.isArray(base.products) ? base.products : [],
    transactions: Array.isArray(base.transactions) ? base.transactions : [],
    stockLogs: Array.isArray(base.stockLogs) ? base.stockLogs : [],
  };
}

function writeDbFileSync(filePath, data) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${filePath}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2), 'utf8');
  fs.renameSync(tmpPath, filePath);
  return fs.statSync(filePath).mtimeMs;
}

function ensureDbLoaded() {
  if (dbCache && activeDbPath) {
    try {
      const mtimeMs = fs.statSync(activeDbPath).mtimeMs;
      if (mtimeMs === dbCacheMtimeMs) {
        return dbCache;
      }
    } catch {
      // Re-read below if stat failed
    }
  }

  const candidates = [PRIMARY_DB_PATH, FALLBACK_DB_PATH];
  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate)) {
        const stat = fs.statSync(candidate);
        const raw = JSON.parse(fs.readFileSync(candidate, 'utf8'));
        dbCache = normalizeDb(raw);
        activeDbPath = candidate;
        dbCacheMtimeMs = stat.mtimeMs;
        return dbCache;
      }
    } catch {
      // Try next candidate or initialize
    }
  }

  const initial = buildInitialDb();
  for (const candidate of candidates) {
    try {
      const mtimeMs = writeDbFileSync(candidate, initial);
      activeDbPath = candidate;
      dbCache = initial;
      dbCacheMtimeMs = mtimeMs;
      return dbCache;
    } catch {
      // Try fallback /tmp
    }
  }

  dbCache = initial;
  return dbCache;
}

function persistDbSync(data) {
  data.meta = {
    ...(data.meta || {}),
    schemaVersion: 2,
    updatedAt: new Date().toISOString(),
  };
  const targets = activeDbPath ? [activeDbPath] : [PRIMARY_DB_PATH, FALLBACK_DB_PATH];
  for (const target of targets) {
    try {
      const mtimeMs = writeDbFileSync(target, data);
      activeDbPath = target;
      dbCache = data;
      dbCacheMtimeMs = mtimeMs;
      return;
    } catch {
      // Continue to fallback
    }
  }
}

export function withDbLock(fn) {
  const run = lockQueue.then(() => fn());
  lockQueue = run.catch(() => {});
  return run;
}

export async function readDb() {
  return withDbLock(() => ensureDbLoaded());
}

export async function mutateDb(mutator) {
  return withDbLock(async () => {
    const db = ensureDbLoaded();
    const result = await mutator(db);
    persistDbSync(db);
    return result;
  });
}

export function hasConfiguredAdmin(db) {
  if (String(process.env.POS_ADMIN_PASSWORD || '').trim()) {
    return true;
  }
  return db.users.some((u) => u.active !== false && u.role === 'Admin');
}

export async function needsAdminSetup() {
  const db = await readDb();
  return !hasConfiguredAdmin(db);
}

export async function createUserSession(user) {
  const token = generateSessionToken();
  const tokenHash = hashSessionToken(token);
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const expiresAtIso = new Date(nowMs + SESSION_TTL_MS).toISOString();

  await mutateDb((db) => {
    db.sessions = db.sessions.filter((s) => Date.parse(s.expiresAt || '') > nowMs);
    const userSessions = db.sessions.filter((s) => s.username === user.username);
    if (userSessions.length >= 25) {
      const dropIds = new Set(
        userSessions
          .sort((a, b) => Date.parse(a.lastSeenAt || a.createdAt || '') - Date.parse(b.lastSeenAt || b.createdAt || ''))
          .slice(0, userSessions.length - 24)
          .map((s) => s.id)
      );
      db.sessions = db.sessions.filter((s) => !dropIds.has(s.id));
    }

    db.sessions.push({
      id: `sess_${crypto.randomBytes(8).toString('hex')}`,
      tokenHash,
      username: user.username,
      displayName: user.displayName,
      role: user.role,
      createdAt: nowIso,
      lastSeenAt: nowIso,
      expiresAt: expiresAtIso,
    });
  });

  return { token };
}

export async function resolveSessionFromToken(rawToken) {
  if (!rawToken || !/^[a-f0-9]{64}$/i.test(rawToken)) {
    return null;
  }
  const tokenHash = hashSessionToken(rawToken);
  const nowMs = Date.now();

  const db = await readDb();
  const session = db.sessions.find(
    (s) => s.tokenHash === tokenHash && Date.parse(s.expiresAt || '') > nowMs
  );
  if (!session) return null;

  const user = db.users.find((u) => u.username === session.username);
  if (!user || user.active === false) {
    await mutateDb((d) => {
      d.sessions = d.sessions.filter((s) => s.tokenHash !== tokenHash);
    });
    return null;
  }

  // Sliding refresh once per 24h so active cashiers never unexpectedly expire
  const lastSeenMs = Date.parse(session.lastSeenAt || session.createdAt || '') || 0;
  if (nowMs - lastSeenMs > 24 * 60 * 60 * 1000) {
    await mutateDb((d) => {
      const target = d.sessions.find((s) => s.tokenHash === tokenHash);
      if (target) {
        target.lastSeenAt = new Date(nowMs).toISOString();
        target.expiresAt = new Date(nowMs + SESSION_TTL_MS).toISOString();
        target.role = user.role;
        target.displayName = user.displayName;
      }
    }).catch(() => {});
  }

  return {
    session,
    user: {
      username: user.username,
      displayName: user.displayName,
      role: user.role,
      active: Boolean(user.active),
    },
    storeSettings: db.storeSettings,
  };
}

export async function deleteSessionByToken(rawToken) {
  if (!rawToken) return;
  const tokenHash = hashSessionToken(rawToken);
  await mutateDb((db) => {
    db.sessions = db.sessions.filter((s) => s.tokenHash !== tokenHash);
  });
}

export async function deleteSessionsForUsername(username) {
  await mutateDb((db) => {
    db.sessions = db.sessions.filter((s) => s.username !== username);
  });
}

export async function getMediaAsset(assetId) {
  if (!isValidDocId(assetId)) return null;
  const db = await readDb();
  return db.mediaAssets.find((a) => a.assetId === assetId) || null;
}

export async function saveMediaAsset(asset) {
  const nowIso = new Date().toISOString();
  await mutateDb((db) => {
    db.mediaAssets = db.mediaAssets.filter((a) => a.assetId !== asset.assetId);
    db.mediaAssets.push({
      assetId: asset.assetId,
      kind: asset.kind,
      mimeType: asset.mimeType,
      dataUrl: asset.dataUrl,
      sizeBytes: asset.sizeBytes,
      createdBy: asset.createdBy,
      createdAt: nowIso,
    });
  });
}
