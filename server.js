import express from 'express';
import path from 'path';
import { fileURLToPath } from 'url';
import { getMediaAsset, sanitizePublicStoreSettings, withDbRead, withDbTransaction } from './lib/_db.js';
import {
  buildPosSessionCookie,
  findSessionUser,
  getTurnstileConfig,
  parseCookies,
  revokeSessionToken,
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
  confirmManualQrisHandler,
  createQrisIntentHandler,
  danaWebhookHandler,
  getDanaNotificationsHandler,
  getQrisIntentHandler,
  getSampleStaticQrisHandler,
  rotateDanaWebhookSecretHandler,
  sandboxConvertHandler,
  sandboxSimulateDanaHandler,
  streamQrisIntentHandler,
} from './lib/qrisHandler.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
app.set('trust proxy', 1);
const PORT = process.env.PORT || 3000;

app.use(express.json({ limit: '1mb' }));
app.use(express.urlencoded({ extended: true, limit: '1mb' }));
app.use((req, res, next) => {
  if (req.body === undefined) req.body = {};
  next();
});

const wrap = (handler) => async (req, res, next) => {
  try {
    await handler(req, res);
  } catch (err) {
    next(err);
  }
};

function isValidCsrfRequest(req) {
  const xrw = String(req.headers['x-requested-with'] || '').trim().toLowerCase();
  if (xrw === 'xmlhttprequest') {
    return true;
  }
  const origin = req.headers.origin;
  const expectedHost = String(req.headers['x-forwarded-host'] || req.headers.host || '')
    .split(',')[0]
    .trim()
    .toLowerCase();
  if (!origin || !expectedHost) return false;
  try {
    const originHost = new URL(origin).host.toLowerCase();
    return Boolean(originHost) && originHost === expectedHost;
  } catch {
    return false;
  }
}

async function resolveAuthenticatedSession(req) {
  const headerToken = typeof req.headers['x-pos-token'] === 'string' ? req.headers['x-pos-token'].trim() : '';
  const queryToken =
    req.method === 'GET' &&
    req.path.startsWith('/api/qris/stream/') &&
    typeof req.query?.token === 'string'
      ? req.query.token.trim()
      : '';
  const effectiveHeaderToken = headerToken || queryToken;
  const cookieToken = parseCookies(req.headers.cookie).pos_session || '';

  return withDbRead((db) => {
    const headerMatch = effectiveHeaderToken ? findSessionUser(db, effectiveHeaderToken) : null;
    if (headerMatch) {
      return {
        user: headerMatch.user,
        token: effectiveHeaderToken,
        authenticatedViaCookie: false,
        storeSettings: sanitizePublicStoreSettings(db.storeSettings),
      };
    }
    const cookieMatch = cookieToken ? findSessionUser(db, cookieToken) : null;
    if (cookieMatch) {
      return {
        user: cookieMatch.user,
        token: cookieToken,
        authenticatedViaCookie: true,
        storeSettings: sanitizePublicStoreSettings(db.storeSettings),
      };
    }
    return null;
  });
}

async function requirePosAuth(req, res, next) {
  try {
    const resolved = await resolveAuthenticatedSession(req);
    if (!resolved) {
      return res.status(401).json({ message: 'Silakan login terlebih dahulu untuk mengakses fitur ini.' });
    }
    const isMutating = !['GET', 'HEAD', 'OPTIONS'].includes(req.method.toUpperCase());
    if (resolved.authenticatedViaCookie && isMutating && !isValidCsrfRequest(req)) {
      return res.status(403).json({ message: 'Permintaan ditolak oleh validasi keamanan (CSRF).' });
    }
    req.posUser = {
      username: resolved.user.username,
      displayName: resolved.user.displayName,
      role: resolved.user.role,
    };
    req.posToken = resolved.token;
    next();
  } catch (err) {
    next(err);
  }
}

function requirePosAdmin(req, res, next) {
  requirePosAuth(req, res, (err) => {
    if (err) return next(err);
    if (!req.posUser || req.posUser.role !== 'Admin') {
      return res.status(403).json({ message: 'Akses ditolak. Fitur ini khusus Admin.' });
    }
    next();
  });
}

app.get('/api/store-public', async (req, res, next) => {
  try {
    res.setHeader('Cache-Control', 'no-store');
    const { settings, needsAdminSetup } = await withDbRead((db) => ({
      settings: db.storeSettings,
      needsAdminSetup: !db.users.some((u) => u.role === 'Admin'),
    }));
    let logoDataUrl = '';
    if (settings?.logoAssetId) {
      const asset = await getMediaAsset(settings.logoAssetId);
      logoDataUrl = asset?.dataUrl || '';
    }
    const rawName = String(settings?.storeName || '').trim();
    const rawSlogan = String(settings?.slogan || '').trim();
    const isDefaultBrand = !rawName || /sellal|kasir\s*pro/i.test(rawName);
    const turnstile = getTurnstileConfig(req);

    res.json({
      storeName: isDefaultBrand ? 'Sistem Kasir & Manajemen Warung' : rawName,
      slogan: isDefaultBrand
        ? 'Silakan masuk untuk melanjutkan'
        : rawSlogan.replace(/sellal|kasir\s*pro/gi, '').trim() || 'Sistem Kasir & Manajemen Warung',
      logoDataUrl,
      needsAdminSetup,
      turnstileEnabled: turnstile.enabled,
      turnstileSiteKey: turnstile.enabled ? turnstile.siteKey : '',
    });
  } catch (err) {
    next(err);
  }
});

app.post('/api/setup-admin', wrap(setupAdminHandler));
app.post('/api/login', wrap(loginHandler));

app.get('/api/session', async (req, res, next) => {
  try {
    res.setHeader('Cache-Control', 'no-store');
    const resolved = await resolveAuthenticatedSession(req);
    if (!resolved) {
      return res.json({ authenticated: false });
    }

    // Perpanjang cookie tanpa batas waktu kadaluarsa agar Admin/Kasir tidak pernah ter-logout otomatis
    res.setHeader('Set-Cookie', buildPosSessionCookie(resolved.token, req));

    return res.json({
      authenticated: true,
      username: resolved.user.username,
      displayName: resolved.user.displayName,
      role: resolved.user.role,
      posToken: resolved.token,
      storeSettings: resolved.storeSettings,
    });
  } catch (err) {
    next(err);
  }
});

app.post('/api/logout', async (req, res, next) => {
  try {
    res.setHeader('Cache-Control', 'no-store');
    const cookieToken = parseCookies(req.headers.cookie).pos_session || '';
    const headerToken = typeof req.headers['x-pos-token'] === 'string' ? req.headers['x-pos-token'].trim() : '';
    if (cookieToken && !headerToken && !isValidCsrfRequest(req)) {
      return res.status(403).json({ message: 'Permintaan logout ditolak oleh validasi keamanan.' });
    }
    if (headerToken || cookieToken) {
      await withDbTransaction((db) => {
        if (headerToken) revokeSessionToken(db, headerToken);
        if (cookieToken) revokeSessionToken(db, cookieToken);
      });
    }
    res.setHeader('Set-Cookie', buildPosSessionCookie('', req, 0));
    return res.json({ ok: true });
  } catch (err) {
    next(err);
  }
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
app.post('/api/qris/confirm-manual', requirePosAuth, wrap(confirmManualQrisHandler));
app.post('/api/qris/sandbox-simulate-dana', requirePosAuth, wrap(sandboxSimulateDanaHandler));
app.get('/api/qris/notifications', requirePosAuth, wrap(getDanaNotificationsHandler));
app.post('/api/qris/webhook-token', requirePosAdmin, wrap(rotateDanaWebhookSecretHandler));
app.post('/api/qris/dana-webhook', wrap(danaWebhookHandler));

app.use('/api', (req, res) => {
  res.status(404).json({ message: 'Endpoint API tidak ditemukan.' });
});

const publicDir = path.join(__dirname, 'public');

app.get(['/manifest.webmanifest', '/manifest.json'], (req, res) => {
  res.setHeader('Content-Type', 'application/manifest+json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache');
  res.sendFile(path.join(publicDir, 'manifest.webmanifest'));
});

app.get('/sw.js', (req, res) => {
  res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
  res.setHeader('Service-Worker-Allowed', '/');
  res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
  res.sendFile(path.join(publicDir, 'sw.js'));
});

app.use(
  express.static(publicDir, {
    setHeaders: (res, filePath) => {
      if (/\.(html|js|css|webmanifest)$/i.test(filePath)) {
        res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
      }
    },
  })
);

app.use((req, res) => {
  res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
  res.sendFile(path.join(publicDir, 'index.html'));
});

app.use((err, req, res, _next) => {
  console.error('Unhandled server error:', err);
  if (req.path.startsWith('/api')) {
    return res.status(500).json({ message: 'Terjadi kesalahan pada server.' });
  }
  res.status(500).send('Terjadi kesalahan pada server.');
});

if (!process.env.VERCEL) {
  app.listen(PORT, '0.0.0.0', () => {
    console.log(`POS server running on http://0.0.0.0:${PORT}`);
  });
}

export default app;
