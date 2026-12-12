import express from 'express';
import path from 'path';
import { fileURLToPath } from 'url';
import {
  buildClearSessionCookieHeader,
  extractSessionToken,
  getTurnstileConfig,
  isCsrfValidForCookieRequest,
} from './lib/_auth.js';
import {
  deleteSessionByToken,
  getMediaAsset,
  needsAdminSetup,
  readDb,
  resolveSessionFromToken,
} from './lib/_db.js';
import loginHandler, { setupAdminHandler } from './lib/login.js';
import usersHandler from './lib/users.js';
import produkHandler from './lib/produk.js';
import stokHandler from './lib/stok.js';
import settingsHandler from './lib/settings.js';
import mediaHandler from './lib/media.js';
import checkoutHandler from './lib/checkout.js';
import laporanHandler from './lib/laporan.js';
import laporanPdfHandler from './lib/laporanPdf.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
app.set('trust proxy', 1);
const PORT = process.env.PORT || 3000;

app.use(express.json({ limit: '1mb' }));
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

async function requirePosAuth(req, res, next) {
  try {
    const { token, fromCookie } = extractSessionToken(req);
    if (!token) {
      return res.status(401).json({ message: 'Silakan login terlebih dahulu untuk mengakses fitur ini.' });
    }
    if (fromCookie && !isCsrfValidForCookieRequest(req)) {
      return res.status(403).json({ message: 'Permintaan lintas domain tidak diizinkan.' });
    }
    const resolved = await resolveSessionFromToken(token);
    if (!resolved) {
      res.setHeader('Set-Cookie', buildClearSessionCookieHeader(req));
      return res.status(401).json({ message: 'Sesi login tidak valid atau telah berakhir. Silakan masuk ulang.' });
    }
    req.posToken = token;
    req.posUser = resolved.user;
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
    const db = await readDb();
    const settings = db.storeSettings || {};
    let logoDataUrl = '';
    if (settings.logoAssetId) {
      const asset = await getMediaAsset(settings.logoAssetId);
      logoDataUrl = asset?.dataUrl || '';
    }

    const rawName = String(settings.storeName || '').trim();
    const rawSlogan = String(settings.slogan || '').trim();
    const isDefaultBrand = !rawName || /sellal|kasir\s*pro/i.test(rawName);
    const turnstile = getTurnstileConfig(req);
    const setupRequired = await needsAdminSetup();

    res.setHeader('Cache-Control', 'no-store');
    res.json({
      storeName: isDefaultBrand ? 'Sistem Kasir & Manajemen Warung' : rawName,
      slogan: isDefaultBrand
        ? 'Silakan masuk untuk melanjutkan'
        : rawSlogan.replace(/sellal|kasir\s*pro/gi, '').trim() || 'Sistem Kasir & Manajemen Warung',
      logoDataUrl,
      turnstileEnabled: turnstile.enabled,
      turnstileSiteKey: turnstile.enabled ? turnstile.siteKey : '',
      needsAdminSetup: setupRequired,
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
    const { token } = extractSessionToken(req);
    if (!token) {
      return res.json({ authenticated: false });
    }
    const resolved = await resolveSessionFromToken(token);
    if (!resolved) {
      res.setHeader('Set-Cookie', buildClearSessionCookieHeader(req));
      return res.json({ authenticated: false });
    }
    return res.json({
      authenticated: true,
      username: resolved.user.username,
      displayName: resolved.user.displayName,
      role: resolved.user.role,
      storeSettings: resolved.storeSettings,
    });
  } catch (err) {
    next(err);
  }
});

app.post('/api/logout', async (req, res, next) => {
  try {
    res.setHeader('Cache-Control', 'no-store');
    const { token, fromCookie } = extractSessionToken(req);
    if (fromCookie && !isCsrfValidForCookieRequest(req)) {
      return res.status(403).json({ message: 'Permintaan logout tidak valid.' });
    }
    if (token) {
      await deleteSessionByToken(token);
    }
    res.setHeader('Set-Cookie', buildClearSessionCookieHeader(req));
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

app.use(express.static(publicDir));

app.use((req, res) => {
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
