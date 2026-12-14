import express from 'express';
import http from 'http';
import fs from 'fs';
import path from 'path';
import zlib from 'zlib';
import { fileURLToPath } from 'url';
import {
  createSupabaseAnonClient,
  formatSettingsRowToApi,
  getSupabaseAdmin,
  getSupabaseConfig,
  isSupabaseConfigured,
} from './lib/_supabase.js';
import {
  getTurnstileConfig,
  normalizeUserRole,
  verifySupabaseSessionRequest,
} from './lib/_auth.js';
import loginHandler, { setupAdminHandler } from './lib/login.js';
import usersHandler from './lib/users.js';
import produkHandler from './lib/produk.js';
import stokHandler from './lib/stok.js';
import settingsHandler from './lib/settings.js';
import mediaHandler from './lib/media.js';
import checkoutHandler from './lib/checkout.js';
import laporanHandler from './lib/laporan.js';
import laporanPdfHandler from './lib/laporanPdf.js';
import {
  cancelQrisIntentHandler,
  checkQrisWebhookHandler,
  confirmManualQrisHandler,
  createQrisIntentHandler,
  danaWebhookHandler,
  getDanaNotificationsHandler,
  getQrisIntentHandler,
  getSampleStaticQrisHandler,
  rotateDanaWebhookSecretHandler,
  sandboxConvertHandler,
  streamQrisIntentHandler,
} from './lib/qrisHandler.js';
import {
  attachCustomerDisplayWebSocket,
  getCustomerDisplayStateHandler,
  getDisplayPairingHandler,
  publicCustomerDisplayMediaHandler,
  streamCustomerDisplayHandler,
  updateCustomerDisplayCartHandler,
} from './lib/customerDisplay.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const publicDir = path.join(__dirname, 'public');

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 1);
const PORT = process.env.PORT || 3000;

// Security headers (preserve AI Studio iframe embedding & Web Bluetooth printer access)
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin-allow-popups');
  next();
});

// Lightweight JSON compression for API payloads >= 1024 bytes (skips SSE & binary PDF)
app.use('/api', (req, res, next) => {
  const origJson = res.json.bind(res);
  res.json = (body) => {
    if (req.method === 'HEAD' || res.headersSent) {
      return origJson(body);
    }
    const raw = Buffer.from(JSON.stringify(body), 'utf-8');
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Vary', 'Accept-Encoding');
    if (raw.length < 1024) {
      res.setHeader('Content-Length', String(raw.length));
      return res.end(raw);
    }
    const ae = String(req.headers['accept-encoding'] || '').toLowerCase();
    if (ae.includes('br')) {
      const br = zlib.brotliCompressSync(raw, {
        params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 4 },
      });
      res.setHeader('Content-Encoding', 'br');
      res.setHeader('Content-Length', String(br.length));
      return res.end(br);
    }
    if (ae.includes('gzip')) {
      const gz = zlib.gzipSync(raw, { level: 6 });
      res.setHeader('Content-Encoding', 'gzip');
      res.setHeader('Content-Length', String(gz.length));
      return res.end(gz);
    }
    res.setHeader('Content-Length', String(raw.length));
    return res.end(raw);
  };
  next();
});

app.use(express.json({ limit: '1mb' }));
app.use(express.urlencoded({ extended: true, limit: '1mb' }));
app.use(express.text({ type: 'text/*', limit: '256kb' }));
app.use((req, res, next) => {
  if (req.body === undefined) req.body = {};
  next();
});

// Lightweight per-IP rate limiter for sensitive unauthenticated endpoints
function createRateLimiter({ windowMs, max, message }) {
  const buckets = new Map();
  const timer = setInterval(() => {
    const now = Date.now();
    for (const [k, entry] of buckets.entries()) {
      if (now >= entry.resetAt) buckets.delete(k);
    }
  }, Math.max(30_000, windowMs));
  timer.unref?.();

  return (req, res, next) => {
    const forwarded = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
    const ip = forwarded || req.ip || req.socket?.remoteAddress || 'unknown';
    const now = Date.now();
    let entry = buckets.get(ip);
    if (!entry || now >= entry.resetAt) {
      entry = { count: 0, resetAt: now + windowMs };
      buckets.set(ip, entry);
    }
    entry.count += 1;
    if (entry.count > max) {
      const retryAfter = Math.max(1, Math.ceil((entry.resetAt - now) / 1000));
      res.setHeader('Retry-After', String(retryAfter));
      return res.status(429).json({ message });
    }
    next();
  };
}

const authRateLimiter = createRateLimiter({
  windowMs: 5 * 60 * 1000,
  max: 25,
  message: 'Terlalu banyak percobaan login. Silakan tunggu beberapa menit lalu coba lagi.',
});

const webhookRateLimiter = createRateLimiter({
  windowMs: 60 * 1000,
  max: 60,
  message: 'Terlalu banyak permintaan notifikasi dalam 1 menit.',
});

// Pre-compressed static file cache for instant repeat loads & high PageSpeed
const staticFileCache = new Map();
const STATIC_CACHE_MAX = 40;

function getStaticEntry(filePath, compressible) {
  const stat = fs.statSync(filePath);
  const mtimeMs = Math.trunc(stat.mtimeMs);
  const cached = staticFileCache.get(filePath);
  if (cached && cached.mtimeMs === mtimeMs) {
    return cached;
  }
  const raw = fs.readFileSync(filePath);
  const etag = `W/"${stat.size}-${mtimeMs}"`;
  let gz = null;
  let br = null;
  if (compressible && raw.length >= 1024) {
    gz = zlib.gzipSync(raw, { level: 6 });
    br = zlib.brotliCompressSync(raw, {
      params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 5 },
    });
  }
  const entry = { mtimeMs, etag, raw, gz, br };
  if (staticFileCache.size >= STATIC_CACHE_MAX) {
    const firstKey = staticFileCache.keys().next().value;
    if (firstKey) staticFileCache.delete(firstKey);
  }
  staticFileCache.set(filePath, entry);
  return entry;
}

function sendStaticOptimized(
  req,
  res,
  filePath,
  { contentType, cacheControl, compressible = true, extraHeaders = {} }
) {
  try {
    const entry = getStaticEntry(filePath, compressible);
    res.setHeader('Content-Type', contentType);
    res.setHeader('Cache-Control', cacheControl);
    res.setHeader('ETag', entry.etag);
    for (const [hk, hv] of Object.entries(extraHeaders)) {
      res.setHeader(hk, hv);
    }
    if (req.headers['if-none-match'] === entry.etag) {
      return res.status(304).end();
    }
    let payload = entry.raw;
    if (compressible && entry.br && entry.gz) {
      res.setHeader('Vary', 'Accept-Encoding');
      const ae = String(req.headers['accept-encoding'] || '').toLowerCase();
      if (ae.includes('br')) {
        res.setHeader('Content-Encoding', 'br');
        payload = entry.br;
      } else if (ae.includes('gzip')) {
        res.setHeader('Content-Encoding', 'gzip');
        payload = entry.gz;
      }
    }
    res.setHeader('Content-Length', String(payload.length));
    if (req.method === 'HEAD') {
      return res.status(200).end();
    }
    return res.end(payload);
  } catch {
    return res.status(404).send('File tidak ditemukan.');
  }
}

const wrap = (handler) => async (req, res, next) => {
  try {
    await handler(req, res);
  } catch (err) {
    next(err);
  }
};

async function requirePosAuth(req, res, next) {
  try {
    const resolved = await verifySupabaseSessionRequest(req);
    if (!resolved || !resolved.ok) {
      const status = Number(resolved?.status) || 401;
      const reason = resolved?.reason || 'MISSING_TOKEN';
      return res.status(status).json({
        code: status === 503 ? 'SERVICE_UNAVAILABLE' : 'UNAUTHENTICATED',
        reason,
        message:
          resolved?.message ||
          (status === 503
            ? 'Layanan database/autentikasi sementara tidak terjangkau. Silakan coba lagi.'
            : 'Silakan login terlebih dahulu untuk mengakses fitur ini.'),
      });
    }
    req.posUser = resolved.user;
    req.posAccessToken = resolved.accessToken;
    next();
  } catch (err) {
    next(err);
  }
}

function requirePosAdmin(req, res, next) {
  requirePosAuth(req, res, (err) => {
    if (err) return next(err);
    if (!req.posUser || normalizeUserRole(req.posUser.role) !== 'Admin') {
      return res.status(403).json({
        code: 'FORBIDDEN',
        reason: 'ADMIN_ROLE_REQUIRED',
        message: 'Akses ditolak. Fitur ini khusus Admin.',
      });
    }
    next();
  });
}

app.get('/api/store-public', async (req, res, next) => {
  try {
    res.setHeader('Cache-Control', 'no-store');
    const turnstile = getTurnstileConfig(req);
    if (!isSupabaseConfigured()) {
      return res.status(503).json({
        code: 'SUPABASE_NOT_CONFIGURED',
        storeName: 'Sistem Kasir & Manajemen Warung',
        slogan: 'Silakan masuk untuk melanjutkan',
        adminSetupChecked: false,
        turnstileEnabled: turnstile.enabled,
        turnstileSiteKey: turnstile.enabled ? turnstile.siteKey : '',
        message: 'Layanan database Supabase belum dikonfigurasi di server.',
      });
    }

    const admin = getSupabaseAdmin();

    const [{ data: settingsRow, error: setErr }, { data: adminRows, error: admErr }] = await Promise.all([
      admin.from('store_settings').select('*').eq('id', 1).maybeSingle(),
      admin.from('profiles').select('id').eq('role', 'Admin').limit(1),
    ]);

    if (setErr || admErr) {
      return res.status(503).json({
        code: 'DATABASE_UNAVAILABLE',
        adminSetupChecked: false,
        turnstileEnabled: turnstile.enabled,
        turnstileSiteKey: turnstile.enabled ? turnstile.siteKey : '',
        message: 'Database Supabase sementara tidak dapat diakses. Data tetap aman, silakan muat ulang.',
      });
    }

    const needsAdminSetup = !Array.isArray(adminRows) || adminRows.length === 0;
    let logoDataUrl = '';
    const logoAssetId = settingsRow?.logo_asset_id || '';
    if (logoAssetId) {
      const { data: asset } = await admin
        .from('media_assets')
        .select('data_url')
        .eq('asset_id', logoAssetId)
        .maybeSingle();
      logoDataUrl = asset?.data_url || '';
    }

    const rawName = String(settingsRow?.store_name || '').trim();
    const rawSlogan = String(settingsRow?.slogan || '').trim();
    const isDefaultBrand = !rawName || /sellal|kasir\s*pro/i.test(rawName);
    const supaCfg = getSupabaseConfig();

    res.json({
      storeName: isDefaultBrand ? 'Sistem Kasir & Manajemen Warung' : rawName,
      slogan: isDefaultBrand
        ? 'Silakan masuk untuk melanjutkan'
        : rawSlogan.replace(/sellal|kasir\s*pro/gi, '').trim() || 'Sistem Kasir & Manajemen Warung',
      logoAssetId,
      logoDataUrl,
      needsAdminSetup,
      adminSetupChecked: true,
      turnstileEnabled: turnstile.enabled,
      turnstileSiteKey: turnstile.enabled ? turnstile.siteKey : '',
      supabaseUrl: supaCfg.url,
      supabaseAnonKey: supaCfg.anonKey,
    });
  } catch (err) {
    next(err);
  }
});

app.post('/api/setup-admin', authRateLimiter, wrap(setupAdminHandler));
app.post('/api/login', authRateLimiter, wrap(loginHandler));

app.get('/api/session', async (req, res, next) => {
  try {
    res.setHeader('Cache-Control', 'no-store');
    const resolved = await verifySupabaseSessionRequest(req);
    if (!resolved || !resolved.ok) {
      if (resolved?.status === 503) {
        return res.status(503).json({
          code: 'SERVICE_UNAVAILABLE',
          reason: resolved.reason,
          message: resolved.message || 'Layanan Supabase sementara tidak terjangkau.',
        });
      }
      return res.json({ authenticated: false, reason: resolved?.reason || 'MISSING_TOKEN' });
    }

    const admin = getSupabaseAdmin();
    const [{ data: setRow }, { data: sec }] = await Promise.all([
      admin.from('store_settings').select('*').eq('id', 1).maybeSingle(),
      admin.from('pos_store_secrets').select('dana_webhook_secret_hash').eq('id', 1).maybeSingle(),
    ]);

    return res.json({
      authenticated: true,
      id: resolved.user.id,
      username: resolved.user.username,
      displayName: resolved.user.displayName,
      role: resolved.user.role,
      storeSettings: formatSettingsRowToApi(setRow, Boolean(sec?.dana_webhook_secret_hash)),
    });
  } catch (err) {
    next(err);
  }
});

app.post('/api/refresh', async (req, res, next) => {
  try {
    res.setHeader('Cache-Control', 'no-store');
    const refreshToken = String(req.body?.refresh_token || '').trim();
    if (!refreshToken) {
      return res.status(401).json({ authenticated: false, reason: 'MISSING_REFRESH_TOKEN' });
    }
    if (!isSupabaseConfigured()) {
      return res.status(503).json({
        authenticated: false,
        reason: 'SUPABASE_NOT_CONFIGURED',
        message: 'Layanan database Supabase belum dikonfigurasi di server.',
      });
    }
    const anon = createSupabaseAnonClient();
    const { data, error } = await anon.auth.refreshSession({ refresh_token: refreshToken });
    if (error || !data?.session) {
      const status = Number(error?.status) >= 500 ? 503 : 401;
      return res.status(status).json({
        authenticated: false,
        reason: status === 503 ? 'SUPABASE_UNAVAILABLE' : 'REFRESH_FAILED',
      });
    }
    return res.json({
      authenticated: true,
      session: {
        access_token: data.session.access_token,
        refresh_token: data.session.refresh_token,
        expires_at: data.session.expires_at,
      },
    });
  } catch (err) {
    next(err);
  }
});

app.post('/api/logout', async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const authHeader = String(req.headers?.authorization || '').trim();
  const jwt = authHeader.toLowerCase().startsWith('bearer ') ? authHeader.slice(7).trim() : '';
  if (jwt) {
    try {
      const admin = getSupabaseAdmin();
      await admin.auth.admin.signOut(jwt);
    } catch {
      // Ignore if token already expired
    }
  }
  return res.json({ ok: true });
});

app.all('/api/produk', requirePosAuth, wrap(produkHandler));
app.all('/api/stok', requirePosAdmin, wrap(stokHandler));
app.all('/api/settings', requirePosAuth, wrap(settingsHandler));
app.post('/api/media', requirePosAdmin, wrap(mediaHandler));
app.get('/api/media/:assetId', requirePosAuth, wrap(mediaHandler));
app.all('/api/users', requirePosAdmin, wrap(usersHandler));
app.post('/api/checkout', requirePosAuth, wrap(checkoutHandler));
app.get('/api/laporan', requirePosAuth, wrap(laporanHandler));
app.get('/api/laporan/pdf', requirePosAuth, wrap(laporanPdfHandler));

// QRIS Dinamis EMVCo & Listener Notifikasi Akun DANA
app.get('/api/qris/sample', requirePosAuth, wrap(getSampleStaticQrisHandler));
app.post('/api/qris/sandbox-convert', requirePosAuth, wrap(sandboxConvertHandler));
app.post('/api/qris/intent', requirePosAuth, wrap(createQrisIntentHandler));
app.get('/api/qris/intent/:intentId', requirePosAuth, wrap(getQrisIntentHandler));
app.get('/api/qris/stream/:intentId', requirePosAuth, wrap(streamQrisIntentHandler));
app.post('/api/qris/cancel', requirePosAuth, wrap(cancelQrisIntentHandler));
app.post('/api/qris/check-webhook', requirePosAuth, wrap(checkQrisWebhookHandler));
app.post('/api/qris/confirm-manual', requirePosAuth, wrap(confirmManualQrisHandler));
app.get('/api/qris/notifications', requirePosAuth, wrap(getDanaNotificationsHandler));
app.post('/api/qris/webhook-token', requirePosAdmin, wrap(rotateDanaWebhookSecretHandler));
app.post('/api/qris/dana-webhook', webhookRateLimiter, wrap(danaWebhookHandler));

// Customer Display: one-way cashier mirror & token-protected read-only display endpoints
app.get('/api/customer-display/pairing', requirePosAuth, wrap(getDisplayPairingHandler));
app.post('/api/customer-display/mirror', requirePosAuth, wrap(updateCustomerDisplayCartHandler));
app.get('/api/customer-display/state', wrap(getCustomerDisplayStateHandler));
app.get('/api/customer-display/stream', wrap(streamCustomerDisplayHandler));
app.get('/api/customer-display/media/:assetId', wrap(publicCustomerDisplayMediaHandler));

app.use('/api', (req, res) => {
  res.status(404).json({ message: 'Endpoint API tidak ditemukan.' });
});

// Serve Supabase browser bundle locally with compression & 7-day immutable cache
app.get('/vendor/supabase.js', (req, res) => {
  sendStaticOptimized(
    req,
    res,
    path.join(__dirname, 'node_modules/@supabase/supabase-js/dist/umd/supabase.js'),
    {
      contentType: 'application/javascript; charset=utf-8',
      cacheControl: 'public, max-age=604800',
    }
  );
});

app.get(['/manifest.webmanifest', '/manifest.json'], (req, res) => {
  sendStaticOptimized(req, res, path.join(publicDir, 'manifest.webmanifest'), {
    contentType: 'application/manifest+json; charset=utf-8',
    cacheControl: 'no-cache, must-revalidate',
  });
});

app.get('/sw.js', (req, res) => {
  sendStaticOptimized(req, res, path.join(publicDir, 'sw.js'), {
    contentType: 'application/javascript; charset=utf-8',
    cacheControl: 'no-cache, no-store, must-revalidate',
    extraHeaders: { 'Service-Worker-Allowed': '/' },
  });
});

app.get('/offline.html', (req, res) => {
  sendStaticOptimized(req, res, path.join(publicDir, 'offline.html'), {
    contentType: 'text/html; charset=utf-8',
    cacheControl: 'public, max-age=86400',
  });
});

app.get('/icon.svg', (req, res) => {
  sendStaticOptimized(req, res, path.join(publicDir, 'icon.svg'), {
    contentType: 'image/svg+xml; charset=utf-8',
    cacheControl: 'public, max-age=604800',
  });
});

app.get('/js/:file', (req, res, next) => {
  const safeFile = path.basename(String(req.params.file || ''));
  if (!/^[a-zA-Z0-9_.-]+\.js$/.test(safeFile)) return next();
  const target = path.join(publicDir, 'js', safeFile);
  if (!fs.existsSync(target)) return next();
  return sendStaticOptimized(req, res, target, {
    contentType: 'application/javascript; charset=utf-8',
    cacheControl: 'no-cache, must-revalidate',
  });
});

app.get('/icons/:file', (req, res, next) => {
  const safeFile = path.basename(String(req.params.file || ''));
  if (!/^[a-zA-Z0-9_.-]+\.png$/.test(safeFile)) return next();
  const target = path.join(publicDir, 'icons', safeFile);
  if (!fs.existsSync(target)) return next();
  return sendStaticOptimized(req, res, target, {
    contentType: 'image/png',
    cacheControl: 'public, max-age=604800',
    compressible: false,
  });
});

app.get(/^\/customer-display(?:\/.*)?$/, (req, res) => {
  sendStaticOptimized(req, res, path.join(publicDir, 'customer-display.html'), {
    contentType: 'text/html; charset=utf-8',
    cacheControl: 'no-cache, must-revalidate',
  });
});

app.get(/^\/pos(?:\/.*)?$/, (req, res) => {
  sendStaticOptimized(req, res, path.join(publicDir, 'index.html'), {
    contentType: 'text/html; charset=utf-8',
    cacheControl: 'no-cache, must-revalidate',
  });
});

app.use(
  express.static(publicDir, {
    index: false,
    maxAge: '7d',
  })
);

app.use((req, res) => {
  sendStaticOptimized(req, res, path.join(publicDir, 'index.html'), {
    contentType: 'text/html; charset=utf-8',
    cacheControl: 'no-cache, must-revalidate',
  });
});

app.use((err, req, res, _next) => {
  const status = Number(err?.status) || 500;
  if (status >= 500 && status !== 503 && !err?.exposePublic) {
    console.error('Unhandled server error:', err);
  }
  const exposeMessage = status < 500 || err?.exposePublic === true;
  const message = exposeMessage && err?.message ? err.message : 'Terjadi kesalahan pada server.';
  if (req.path.startsWith('/api')) {
    return res.status(status).json({ message });
  }
  res.status(status).send(message);
});

const httpServer = http.createServer(app);
attachCustomerDisplayWebSocket(httpServer);

if (!process.env.VERCEL) {
  httpServer.listen(PORT, '0.0.0.0', () => {
    console.log(`POS server running on http://0.0.0.0:${PORT}`);
  });
}

export default app;
