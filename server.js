import express from 'express';
import path from 'path';
import { fileURLToPath } from 'url';
import { ensureSessionSecretLoaded, getMediaAsset, withDbRead } from './lib/_db.js';
import { buildPosSessionCookie, parseCookies, signPosToken, verifyPosToken } from './lib/_auth.js';
import loginHandler from './lib/login.js';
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

function extractPublicHostname(raw) {
  const val = String(raw || '').split(',')[0].trim().toLowerCase();
  if (!val || /^0x[0-9a-f]+$/i.test(val)) return '';
  try {
    const withScheme = val.includes('://') ? val : `https://${val}`;
    const host = new URL(withScheme).hostname.toLowerCase();
    if (!host || !host.includes('.') || host === 'localhost' || host === '127.0.0.1') {
      return '';
    }
    return host;
  } catch {
    return '';
  }
}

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

async function requirePosAuth(req, res, next) {
  try {
    const secret = await ensureSessionSecretLoaded();
    const headerToken = typeof req.headers['x-pos-token'] === 'string' ? req.headers['x-pos-token'].trim() : '';
    const cookieToken = parseCookies(req.headers.cookie).pos_session || '';
    const headerUser = headerToken ? verifyPosToken(headerToken, secret) : null;
    const cookieUser = !headerUser && cookieToken ? verifyPosToken(cookieToken, secret) : null;
    const posUser = headerUser || cookieUser;
    if (!posUser) {
      return res.status(401).json({ message: 'Silakan login terlebih dahulu untuk mengakses fitur ini.' });
    }
    const authenticatedViaCookie = !headerUser && Boolean(cookieUser);
    const isMutating = !['GET', 'HEAD', 'OPTIONS'].includes(req.method.toUpperCase());
    if (authenticatedViaCookie && isMutating && !isValidCsrfRequest(req)) {
      return res.status(403).json({ message: 'Permintaan ditolak oleh validasi keamanan (CSRF).' });
    }
    req.posUser = posUser;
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
    const settings = await withDbRead((db) => db.storeSettings);
    let logoDataUrl = '';
    if (settings?.logoAssetId) {
      const asset = await getMediaAsset(settings.logoAssetId);
      logoDataUrl = asset?.dataUrl || '';
    }
    const rawName = String(settings?.storeName || '').trim();
    const rawSlogan = String(settings?.slogan || '').trim();
    const isDefaultBrand = !rawName || /sellal|kasir\s*pro/i.test(rawName);
    const turnstileSecret = String(
      process.env.TURNSTILE_SECRET ||
      process.env.TURNSTILE_SECRET_KEY ||
      process.env.CLOUDFLARE_TURNSTILE_SECRET ||
      process.env.CLOUDFLARE_TURNSTILE_SECRET_KEY ||
      ''
    ).trim();
    const turnstileSiteKey = String(
      process.env.TURNSTILE_SITEKEY ||
      process.env.TURNSTILE_SITE_KEY ||
      process.env.CLOUDFLARE_TURNSTILE_SITEKEY ||
      process.env.CLOUDFLARE_TURNSTILE_SITE_KEY ||
      process.env.VITE_TURNSTILE_SITEKEY ||
      process.env.NEXT_PUBLIC_TURNSTILE_SITE_KEY ||
      ''
    ).trim();
    const reqHost = extractPublicHostname(req.headers['x-forwarded-host'] || req.headers.host);
    const hasTurnstileHosts = Boolean(
      process.env.TURNSTILE_HOSTNAMES ||
      process.env.NG_ALLOWED_HOSTS ||
      process.env.APP_URL ||
      process.env.VERCEL_URL ||
      process.env.VERCEL_BRANCH_URL ||
      process.env.VERCEL_PROJECT_PRODUCTION_URL ||
      reqHost
    );
    const turnstileEnabled = Boolean(turnstileSecret && turnstileSiteKey && hasTurnstileHosts);
    res.json({
      storeName: isDefaultBrand ? 'Sistem Kasir & Manajemen Warung' : rawName,
      slogan: isDefaultBrand
        ? 'Silakan masuk untuk melanjutkan'
        : rawSlogan.replace(/sellal|kasir\s*pro/gi, '').trim() || 'Sistem Kasir & Manajemen Warung',
      logoDataUrl,
      turnstileEnabled,
      turnstileSiteKey: turnstileEnabled ? turnstileSiteKey : '',
    });
  } catch (err) {
    next(err);
  }
});

app.post('/api/login', wrap(loginHandler));

app.get('/api/session', async (req, res, next) => {
  try {
    res.setHeader('Cache-Control', 'no-store');
    const secret = await ensureSessionSecretLoaded();
    const headerToken = typeof req.headers['x-pos-token'] === 'string' ? req.headers['x-pos-token'].trim() : '';
    const cookieToken = parseCookies(req.headers.cookie).pos_session || '';
    const headerUser = headerToken ? verifyPosToken(headerToken, secret) : null;
    const cookieUser = !headerUser && cookieToken ? verifyPosToken(cookieToken, secret) : null;
    const verified = headerUser || cookieUser;
    if (!verified) {
      if (cookieToken) {
        res.setHeader('Set-Cookie', buildPosSessionCookie('', req, 0));
      }
      return res.json({ authenticated: false });
    }

    const result = await withDbRead((db) => ({
      user: db.users.find((u) => u.username === verified.username),
      storeSettings: db.storeSettings,
    }));

    if (!result.user || !result.user.active) {
      res.setHeader('Set-Cookie', buildPosSessionCookie('', req, 0));
      return res.json({ authenticated: false });
    }

    const refreshedToken = signPosToken(
      {
        username: result.user.username,
        displayName: result.user.displayName,
        role: result.user.role,
      },
      secret
    );
    res.setHeader('Set-Cookie', buildPosSessionCookie(refreshedToken, req));

    return res.json({
      authenticated: true,
      username: result.user.username,
      displayName: result.user.displayName,
      role: result.user.role,
      posToken: refreshedToken,
      storeSettings: result.storeSettings,
    });
  } catch (err) {
    next(err);
  }
});

app.post('/api/logout', (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const cookieToken = parseCookies(req.headers.cookie).pos_session;
  const headerToken = req.headers['x-pos-token'];
  if (cookieToken && !headerToken && !isValidCsrfRequest(req)) {
    return res.status(403).json({ message: 'Permintaan logout ditolak oleh validasi keamanan.' });
  }
  res.setHeader('Set-Cookie', buildPosSessionCookie('', req, 0));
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

app.use((err, req, res, next) => {
  console.error('Unhandled server error:', err);
  if (req.path.startsWith('/api')) {
    return res.status(500).json({ message: 'Terjadi kesalahan pada server.' });
  }
  res.status(500).send('Terjadi kesalahan pada server.');
});

if (!process.env.VERCEL) {
  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Kasir PRO server running on http://0.0.0.0:${PORT}`);
  });
}

export default app;
