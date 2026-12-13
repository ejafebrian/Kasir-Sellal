import express from 'express';
import path from 'path';
import { fileURLToPath } from 'url';
import { getMediaAsset, sanitizePublicStoreSettings, withDbRead, withDbTransaction } from './lib/_db.js';
import {
  buildPosSessionCookie,
  createSessionRecord,
  getTurnstileConfig,
  inspectSessionToken,
  normalizeUserRole,
  parseCookies,
  recordAuthEvent,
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

  recordAuthEvent('SESSION_VALIDATION_STARTED', {
    method: req.method,
    path: req.path,
    via: effectiveHeaderToken ? (cookieToken ? 'header+cookie' : 'header') : cookieToken ? 'cookie' : 'none',
  });

  return withDbRead((db) => {
    const headerInspection = effectiveHeaderToken ? inspectSessionToken(db, effectiveHeaderToken) : null;
    if (headerInspection?.ok) {
      recordAuthEvent('SESSION_VALIDATION_SUCCESS', {
        method: req.method,
        path: req.path,
        username: headerInspection.user.username,
        role: headerInspection.user.role,
        via: 'header',
      });
      return {
        ok: true,
        user: headerInspection.user,
        session: headerInspection.session,
        token: effectiveHeaderToken,
        authenticatedViaCookie: false,
        storeSettings: sanitizePublicStoreSettings(db.storeSettings),
      };
    }

    const cookieInspection = cookieToken ? inspectSessionToken(db, cookieToken) : null;
    if (cookieInspection?.ok) {
      recordAuthEvent('SESSION_VALIDATION_SUCCESS', {
        method: req.method,
        path: req.path,
        username: cookieInspection.user.username,
        role: cookieInspection.user.role,
        via: 'cookie',
      });
      return {
        ok: true,
        user: cookieInspection.user,
        session: cookieInspection.session,
        token: cookieToken,
        authenticatedViaCookie: true,
        storeSettings: sanitizePublicStoreSettings(db.storeSettings),
      };
    }

    const failureReason =
      headerInspection?.reason || cookieInspection?.reason || 'MISSING_TOKEN';
    recordAuthEvent('SESSION_VALIDATION_FAILED', {
      method: req.method,
      path: req.path,
      reason: failureReason,
    });
    return { ok: false, reason: failureReason };
  });
}

async function requirePosAuth(req, res, next) {
  try {
    const resolved = await resolveAuthenticatedSession(req);
    if (!resolved || !resolved.ok) {
      const reason = resolved?.reason || 'MISSING_TOKEN';
      recordAuthEvent('API_UNAUTHORIZED', {
        method: req.method,
        path: req.path,
        reason,
        status: 401,
      });
      return res.status(401).json({
        code: 'UNAUTHENTICATED',
        reason,
        message: 'Silakan login terlebih dahulu untuk mengakses fitur ini.',
      });
    }
    const isMutating = !['GET', 'HEAD', 'OPTIONS'].includes(req.method.toUpperCase());
    if (resolved.authenticatedViaCookie && isMutating && !isValidCsrfRequest(req)) {
      return res.status(403).json({
        code: 'FORBIDDEN',
        reason: 'CSRF_CHECK_FAILED',
        message: 'Permintaan ditolak oleh validasi keamanan (CSRF).',
      });
    }
    req.posUser = {
      username: resolved.user.username,
      displayName: resolved.user.displayName,
      role: normalizeUserRole(resolved.user.role),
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
    const { settings, needsAdminSetup } = await withDbRead((db) => ({
      settings: db.storeSettings,
      needsAdminSetup: !db.users.some((u) => normalizeUserRole(u.role) === 'Admin'),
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
      adminSetupChecked: true,
      turnstileEnabled: turnstile.enabled,
      turnstileSiteKey: turnstile.enabled ? turnstile.siteKey : '',
    });
  } catch (err) {
    next(err);
  }
});

app.post('/api/setup-admin', wrap(setupAdminHandler));
app.post('/api/login', wrap(loginHandler));

async function handleSessionOrRefresh(req, res, forceRefresh = false) {
  res.setHeader('Cache-Control', 'no-store');
  if (forceRefresh) {
    recordAuthEvent('TOKEN_REFRESH_STARTED', { method: req.method, path: req.path });
  }
  const resolved = await resolveAuthenticatedSession(req);
  if (!resolved || !resolved.ok) {
    const reason = resolved?.reason || 'MISSING_TOKEN';
    if (forceRefresh) {
      recordAuthEvent('TOKEN_REFRESH_FAILED', {
        method: req.method,
        path: req.path,
        reason,
        status: 200,
      });
    }
    return res.json({ authenticated: false, reason });
  }

  let activeToken = resolved.token;
  let expiresAt = resolved.session?.exp || null;
  let renewedFlag = false;
  if (forceRefresh || resolved.session?.shouldRefresh) {
    if (!forceRefresh) {
      recordAuthEvent('TOKEN_REFRESH_STARTED', {
        method: req.method,
        path: req.path,
        username: resolved.user.username,
      });
    }
    const renewed = await withDbTransaction((db) => {
      const targetUser = db.users.find((u) => u.username === resolved.user.username && u.active);
      if (!targetUser) return null;
      return createSessionRecord(db, targetUser.username);
    });
    if (renewed) {
      renewedFlag = true;
      activeToken = renewed;
      const verified = await withDbRead((db) => inspectSessionToken(db, renewed));
      expiresAt = verified?.ok ? verified.session?.exp : expiresAt;
      recordAuthEvent('TOKEN_REFRESH_SUCCESS', {
        method: req.method,
        path: req.path,
        username: resolved.user.username,
        role: normalizeUserRole(resolved.user.role),
        renewed: true,
      });
    }
  }

  res.setHeader('Set-Cookie', buildPosSessionCookie(activeToken, req));

  return res.json({
    authenticated: true,
    username: resolved.user.username,
    displayName: resolved.user.displayName,
    role: normalizeUserRole(resolved.user.role),
    posToken: activeToken,
    expiresAt,
    renewed: renewedFlag,
    storeSettings: resolved.storeSettings,
  });
}

app.get('/api/session', async (req, res, next) => {
  try {
    return await handleSessionOrRefresh(req, res, false);
  } catch (err) {
    next(err);
  }
});

app.post('/api/refresh', async (req, res, next) => {
  try {
    if (!isValidCsrfRequest(req) && !req.headers['x-pos-token']) {
      return res.status(403).json({ code: 'FORBIDDEN', message: 'Permintaan refresh ditolak oleh validasi keamanan.' });
    }
    return await handleSessionOrRefresh(req, res, true);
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
  const status = Number(err?.status) || 500;
  const message = status >= 500 && err?.message ? err.message : 'Terjadi kesalahan pada server.';
  if (req.path.startsWith('/api')) {
    return res.status(status).json({ message });
  }
  res.status(status).send(message);
});

if (!process.env.VERCEL) {
  app.listen(PORT, '0.0.0.0', () => {
    console.log(`POS server running on http://0.0.0.0:${PORT}`);
  });
}

export default app;
