import fs from 'fs';
import crypto from 'crypto';
import net from 'net';
import os from 'os';
import path from 'path';
import tls from 'tls';
import { fileURLToPath } from 'url';
import { hashPassword } from './_auth.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_DATA_DIR = path.resolve(__dirname, '../data');
const TMP_DATA_DIR = path.join(os.tmpdir(), 'sellal-kasir-data');
const REDIS_TIMEOUT_MS = 8000;
const PRIMARY_DB_KEY = 'sellal:db:v2';
const BACKUP_DB_KEY_PREFIX = 'sellal:db:backup:';
const MEDIA_KEY_PREFIX = 'sellal:media:';

function getRestConfig() {
  const url = String(
    process.env.UPSTASH_REDIS_REST_URL || process.env.KV_REST_API_URL || ''
  ).trim();
  const token = String(
    process.env.UPSTASH_REDIS_REST_TOKEN || process.env.KV_REST_API_TOKEN || ''
  ).trim();
  if (url && token) return { url: url.replace(/\/+$/, ''), token };
  return null;
}

function getTcpRedisUrl() {
  return String(process.env.REDIS_URL || '').trim();
}

export function isRemoteDbConfigured() {
  return Boolean(getRestConfig() || getTcpRedisUrl());
}

async function runRestRedis(commandArgs) {
  const cfg = getRestConfig();
  if (!cfg) throw new Error('Upstash REST tidak terkonfigurasi.');

  let lastErr = null;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const res = await fetch(cfg.url, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${cfg.token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(commandArgs),
        signal: AbortSignal.timeout(REDIS_TIMEOUT_MS),
      });
      if (!res.ok) {
        throw new Error(`Redis REST HTTP ${res.status}`);
      }
      const data = await res.json();
      if (data?.error) {
        throw new Error(`Redis REST error: ${data.error}`);
      }
      return data?.result ?? null;
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr || new Error('Gagal terhubung ke Redis REST.');
}

function encodeRespCommand(args) {
  const chunks = [Buffer.from(`*${args.length}\r\n`, 'utf-8')];
  for (const arg of args) {
    const buf = Buffer.from(String(arg ?? ''), 'utf-8');
    chunks.push(Buffer.from(`$${buf.length}\r\n`, 'utf-8'), buf, Buffer.from('\r\n', 'utf-8'));
  }
  return Buffer.concat(chunks);
}

function parseRespValue(buf, offset = 0) {
  if (offset >= buf.length) return null;
  const prefix = String.fromCharCode(buf[offset]);
  const lineEnd = buf.indexOf('\r\n', offset);
  if (lineEnd === -1) return null;

  const headerLine = buf.subarray(offset + 1, lineEnd).toString('utf-8');
  if (prefix === '+') {
    return { value: headerLine, nextOffset: lineEnd + 2 };
  }
  if (prefix === '-') {
    return { error: new Error(headerLine), nextOffset: lineEnd + 2 };
  }
  if (prefix === ':') {
    return { value: Number(headerLine), nextOffset: lineEnd + 2 };
  }
  if (prefix === '$') {
    const len = Number(headerLine);
    if (len === -1) {
      return { value: null, nextOffset: lineEnd + 2 };
    }
    const bodyStart = lineEnd + 2;
    const bodyEnd = bodyStart + len;
    if (buf.length < bodyEnd + 2) return null;
    return {
      value: buf.subarray(bodyStart, bodyEnd).toString('utf-8'),
      nextOffset: bodyEnd + 2,
    };
  }
  if (prefix === '*') {
    const count = Number(headerLine);
    if (count === -1) {
      return { value: null, nextOffset: lineEnd + 2 };
    }
    const items = [];
    let cursor = lineEnd + 2;
    for (let i = 0; i < count; i += 1) {
      const parsed = parseRespValue(buf, cursor);
      if (!parsed) return null;
      if (parsed.error) return parsed;
      items.push(parsed.value);
      cursor = parsed.nextOffset;
    }
    return { value: items, nextOffset: cursor };
  }
  return { error: new Error(`Unexpected RESP prefix: ${prefix}`), nextOffset: lineEnd + 2 };
}

function runTcpRedisOnce(redisUrlStr, commands) {
  return new Promise((resolve, reject) => {
    const parsedUrl = new URL(redisUrlStr);
    const useTls = parsedUrl.protocol === 'rediss:';
    const host = parsedUrl.hostname;
    const port = Number(parsedUrl.port) || (useTls ? 6380 : 6379);
    const username = parsedUrl.username ? decodeURIComponent(parsedUrl.username) : '';
    const password = parsedUrl.password ? decodeURIComponent(parsedUrl.password) : '';
    const dbIndex = parsedUrl.pathname && parsedUrl.pathname.length > 1
      ? Number(parsedUrl.pathname.slice(1))
      : 0;

    const pipeline = [];
    if (password) {
      pipeline.push(username ? ['AUTH', username, password] : ['AUTH', password]);
    }
    if (Number.isInteger(dbIndex) && dbIndex > 0) {
      pipeline.push(['SELECT', String(dbIndex)]);
    }
    const authCmdCount = pipeline.length;
    for (const cmd of commands) {
      pipeline.push(cmd);
    }

    const socket = useTls
      ? tls.connect({ host, port, servername: host })
      : net.createConnection({ host, port });

    let settled = false;
    let recvBuffer = Buffer.alloc(0);
    const results = [];

    const finish = (err, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        socket.destroy();
      } catch {
        // Ignore socket destroy errors
      }
      if (err) reject(err);
      else resolve(val);
    };

    const timer = setTimeout(() => {
      finish(new Error('Koneksi Redis TCP timeout.'));
    }, REDIS_TIMEOUT_MS);

    socket.on('error', (err) => finish(err));

    const payload = Buffer.concat(pipeline.map(encodeRespCommand));
    socket.on(useTls ? 'secureConnect' : 'connect', () => {
      socket.write(payload);
    });

    socket.on('data', (chunk) => {
      recvBuffer = Buffer.concat([recvBuffer, chunk]);
      while (results.length < pipeline.length) {
        const parsed = parseRespValue(recvBuffer, 0);
        if (!parsed) break;
        recvBuffer = recvBuffer.subarray(parsed.nextOffset);
        if (parsed.error) {
          finish(parsed.error);
          return;
        }
        results.push(parsed.value);
      }
      if (results.length >= pipeline.length) {
        finish(null, results.slice(authCmdCount));
      }
    });
  });
}

async function runTcpRedis(commandArgs) {
  const redisUrlStr = getTcpRedisUrl();
  if (!redisUrlStr) throw new Error('REDIS_URL tidak terkonfigurasi.');

  let lastErr = null;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const [result] = await runTcpRedisOnce(redisUrlStr, [commandArgs]);
      return result ?? null;
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr || new Error('Gagal terhubung ke Redis TCP.');
}

async function redisCommand(commandArgs) {
  if (getRestConfig()) {
    try {
      return await runRestRedis(commandArgs);
    } catch (restErr) {
      if (getTcpRedisUrl()) {
        return runTcpRedis(commandArgs);
      }
      throw restErr;
    }
  }
  if (getTcpRedisUrl()) {
    return runTcpRedis(commandArgs);
  }
  throw new Error('Tidak ada konfigurasi Redis.');
}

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
    meta: {
      sessionSecret: crypto.randomBytes(32).toString('hex'),
    },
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
  if (!next.meta || typeof next.meta !== 'object') {
    next.meta = {};
  }
  if (!next.meta.sessionSecret || typeof next.meta.sessionSecret !== 'string') {
    next.meta.sessionSecret = crypto.randomBytes(32).toString('hex');
  }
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
let memoryCacheAtMs = 0;
let memoryCacheMtimeMs = 0;
let memoryCacheSize = -1;
let activeRedisDbKey = PRIMARY_DB_KEY;
const memoryMedia = new Map();

async function scanAllRedisKeys() {
  const keys = [];
  let cursor = '0';
  for (let page = 0; page < 20; page += 1) {
    const resp = await redisCommand(['SCAN', cursor, 'COUNT', '100']);
    if (!Array.isArray(resp) || resp.length < 2) break;
    cursor = String(resp[0] ?? '0');
    const batch = Array.isArray(resp[1]) ? resp[1] : [];
    for (const k of batch) {
      if (typeof k === 'string') keys.push(k);
    }
    if (cursor === '0') break;
  }
  return keys;
}

async function readRedisKeyParsed(key) {
  const type = await redisCommand(['TYPE', key]);
  if (type === 'string') {
    const raw = await redisCommand(['GET', key]);
    if (typeof raw !== 'string') return { type, value: null };
    try {
      return { type, value: JSON.parse(raw), rawLength: raw.length };
    } catch {
      return { type, value: raw, rawLength: raw.length };
    }
  }
  if (type === 'hash') {
    const arr = await redisCommand(['HGETALL', key]);
    const obj = {};
    if (Array.isArray(arr)) {
      for (let i = 0; i < arr.length; i += 2) {
        const field = String(arr[i] ?? '');
        const val = arr[i + 1];
        try {
          obj[field] = JSON.parse(val);
        } catch {
          obj[field] = val;
        }
      }
    }
    return { type, value: obj };
  }
  return { type, value: null };
}

function extractUsersList(rawUsersVal) {
  if (Array.isArray(rawUsersVal)) return rawUsersVal;
  if (rawUsersVal && typeof rawUsersVal === 'object') {
    if (Array.isArray(rawUsersVal.users)) return rawUsersVal.users;
    return Object.values(rawUsersVal).filter((u) => u && typeof u === 'object' && u.username);
  }
  return [];
}

async function loadOrDiscoverFromRedis() {
  // 1. Cek key utama terlebih dahulu (prioritaskan sellal:db:v2 yang sudah terisi)
  const candidateSingleKeys = [PRIMARY_DB_KEY, 'sellal:db', 'sellal_db', 'sellal-db', 'pos:db', 'kasir:db'];
  for (const key of candidateSingleKeys) {
    const raw = await redisCommand(['GET', key]);
    if (typeof raw === 'string' && raw.trim()) {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && Array.isArray(parsed.users)) {
        activeRedisDbKey = key;
        return normalizeDbShape(parsed);
      }
    }
  }

  // 2. Scan semua key yang ada di Redis (read-only) untuk menemukan data lama jika ada
  const allKeys = await scanAllRedisKeys();
  let foundBlobKey = null;
  let foundBlobData = null;
  const legacyParts = {};

  for (const key of allKeys) {
    if (key.startsWith(BACKUP_DB_KEY_PREFIX)) continue;
    const entry = await readRedisKeyParsed(key);
    const val = entry?.value;

    if (!foundBlobData && val && typeof val === 'object' && !Array.isArray(val) && Array.isArray(val.users)) {
      foundBlobKey = key;
      foundBlobData = val;
      continue;
    }

    const lower = key.toLowerCase();
    if (lower === 'sellal:users' || lower === 'users' || lower === 'pos:users') {
      legacyParts.users = extractUsersList(val);
    } else if (lower === 'sellal:products' || lower === 'sellal:produk' || lower === 'products' || lower === 'pos:products') {
      legacyParts.products = Array.isArray(val) ? val : Object.values(val || {});
    } else if (lower === 'sellal:transactions' || lower === 'sellal:transaksi' || lower === 'transactions' || lower === 'pos:transactions') {
      legacyParts.transactions = Array.isArray(val) ? val : Object.values(val || {});
    } else if (lower === 'sellal:stocklogs' || lower === 'stocklogs' || lower === 'sellal:stock_logs') {
      legacyParts.stockLogs = Array.isArray(val) ? val : Object.values(val || {});
    } else if (lower === 'sellal:settings' || lower === 'sellal:storesettings' || lower === 'storesettings' || lower === 'settings') {
      if (val && typeof val === 'object' && !Array.isArray(val)) {
        legacyParts.storeSettings = val;
      }
    } else if (lower === 'sellal:sessions' || lower === 'sessions') {
      legacyParts.sessions = Array.isArray(val) ? val : Object.values(val || {});
    }
  }

  if (foundBlobData) {
    activeRedisDbKey = foundBlobKey;
    return normalizeDbShape(foundBlobData);
  }

  if (Object.keys(legacyParts).length > 0) {
    const base = createInitialDb();
    const merged = normalizeDbShape({
      ...base,
      ...legacyParts,
      storeSettings: {
        ...base.storeSettings,
        ...(legacyParts.storeSettings || {}),
      },
    });
    const backupKey = `${BACKUP_DB_KEY_PREFIX}legacy_${Date.now()}`;
    await redisCommand(['SET', backupKey, JSON.stringify({ migratedAt: new Date().toISOString(), keys: Object.keys(legacyParts), data: merged })]);
    await redisCommand(['SET', PRIMARY_DB_KEY, JSON.stringify(merged)]);
    activeRedisDbKey = PRIMARY_DB_KEY;
    return merged;
  }

  // Benar-benar belum ada data di Redis: buat seed awal hanya jika database kosong
  const seeded = normalizeDbShape(createInitialDb());
  await redisCommand(['SET', PRIMARY_DB_KEY, JSON.stringify(seeded)]);
  activeRedisDbKey = PRIMARY_DB_KEY;
  return seeded;
}

async function readDbFromStorage({ bypassCache = false } = {}) {
  if (isRemoteDbConfigured()) {
    try {
      if (!bypassCache && memoryCache && Date.now() - memoryCacheAtMs < 1000) {
        return structuredClone(memoryCache);
      }
      const loaded = await loadOrDiscoverFromRedis();
      memoryCache = structuredClone(loaded);
      memoryCacheAtMs = Date.now();
      return loaded;
    } catch (err) {
      const dbErr = new Error(
        `Database Redis tidak dapat diakses sementara (${err?.message || 'error'}). Data tetap aman, silakan muat ulang.`
      );
      dbErr.status = 503;
      throw dbErr;
    }
  }

  const dir = getDataDir();
  if (dir) {
    const dbFile = path.join(dir, 'sellal-db.json');
    if (fs.existsSync(dbFile)) {
      try {
        const stat = fs.statSync(dbFile);
        if (!bypassCache && memoryCache && stat.mtimeMs === memoryCacheMtimeMs && stat.size === memoryCacheSize) {
          return structuredClone(memoryCache);
        }
        const parsed = normalizeDbShape(JSON.parse(fs.readFileSync(dbFile, 'utf-8')));
        memoryCache = parsed;
        memoryCacheMtimeMs = stat.mtimeMs;
        memoryCacheSize = stat.size;
        return structuredClone(parsed);
      } catch (err) {
        try {
          const backupFile = path.join(dir, `sellal-db.backup.${Date.now()}.json`);
          fs.copyFileSync(dbFile, backupFile);
        } catch {
          // Ignore backup copy failure
        }
        const readErr = new Error(`Gagal membaca file database (${err?.message || 'parse error'}).`);
        readErr.status = 503;
        throw readErr;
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

async function writeDbToStorage(db) {
  const normalized = normalizeDbShape(db);
  if (isRemoteDbConfigured()) {
    await redisCommand(['SET', activeRedisDbKey || PRIMARY_DB_KEY, JSON.stringify(normalized)]);
    memoryCache = structuredClone(normalized);
    memoryCacheAtMs = Date.now();
    return;
  }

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
    const db = await readDbFromStorage({ bypassCache: false });
    return fn(db);
  });
  lockChain = run.catch(() => {});
  return run;
}

export function withDbTransaction(fn) {
  const run = lockChain.then(async () => {
    const db = await readDbFromStorage({ bypassCache: true });
    const result = await fn(db);
    await writeDbToStorage(db);
    return result;
  });
  lockChain = run.catch(() => {});
  return run;
}

export async function saveMediaAsset(asset) {
  memoryMedia.set(asset.assetId, asset);
  if (isRemoteDbConfigured()) {
    await redisCommand(['SET', `${MEDIA_KEY_PREFIX}${asset.assetId}`, JSON.stringify(asset)]);
  }
  const dir = getDataDir();
  if (dir) {
    const mediaDir = path.join(dir, 'media');
    const safePath = path.resolve(mediaDir, `${asset.assetId}.json`);
    if (safePath.startsWith(mediaDir + path.sep)) {
      try {
        writeFileAtomic(safePath, JSON.stringify(asset));
      } catch {
        // Fallback active
      }
    }
  }
}

export async function getMediaAsset(assetId) {
  if (!/^[a-zA-Z0-9_-]+$/.test(assetId)) return null;
  if (memoryMedia.has(assetId)) return memoryMedia.get(assetId);
  if (isRemoteDbConfigured()) {
    const candidates = [
      `${MEDIA_KEY_PREFIX}${assetId}`,
      `media:${assetId}`,
      `sellal_media_${assetId}`,
    ];
    for (const key of candidates) {
      try {
        const raw = await redisCommand(['GET', key]);
        if (typeof raw === 'string' && raw.trim()) {
          const parsed = JSON.parse(raw);
          memoryMedia.set(assetId, parsed);
          return parsed;
        }
      } catch {
        // Try next candidate
      }
    }
  }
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
