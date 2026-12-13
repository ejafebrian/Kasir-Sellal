import express from 'express';
import path from 'path';
import { fileURLToPath } from 'url';
import {
  createSupabaseAnonClient,
  formatSettingsRowToApi,
  getSupabaseAdmin,
  getSupabaseConfig,
} from './lib/_supabase.js';
import {
  getTurnstileConfig,
  normalizeUserRole,
  recordAuthEvent,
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

async function requirePosAuth(req, res, next) {
  try {
    const resolved = await verifySupabaseSessionRequest(req);
    if (!resolved || !resolved.ok) {
      const status = Number(resolved?.status) || 401;
      const reason = resolved?.reason || 'MISSING_TOKEN';
      recordAuthEvent('API_UNAUTHORIZED', {
        method: req.method,
        path: req.path,
        reason,
        status,
      });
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
    const admin = getSupabaseAdmin();

    const [{ data: settingsRow, error: setErr }, { data: adminRows, error: admErr }] = await Promise.all([
      admin.from('store_settings').select('*').eq('id', 1).maybeSingle(),
      admin.from('profiles').select('id').eq('role', 'Admin').limit(1),
    ]);

    if (setErr || admErr) {
      const dbErr = new Error('Database Supabase sementara tidak dapat diakses. Data tetap aman, silakan muat ulang.');
      dbErr.status = 503;
      throw dbErr;
    }

    const needsAdminSetup = !Array.isArray(adminRows) || adminRows.length === 0;
    let logoDataUrl = '';
    if (settingsRow?.logo_asset_id) {
      const { data: asset } = await admin
        .from('media_assets')
        .select('data_url')
        .eq('asset_id', settingsRow.logo_asset_id)
        .maybeSingle();
      logoDataUrl = asset?.data_url || '';
    }

    const rawName = String(settingsRow?.store_name || '').trim();
    const rawSlogan = String(settingsRow?.slogan || '').trim();
    const isDefaultBrand = !rawName || /sellal|kasir\s*pro/i.test(rawName);
    const turnstile = getTurnstileConfig(req);
    const supaCfg = getSupabaseConfig();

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
      supabaseUrl: supaCfg.url,
      supabaseAnonKey: supaCfg.anonKey,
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
app.post('/api/qris/confirm-manual', requirePosAuth, wrap(confirmManualQrisHandler));
app.post('/api/qris/sandbox-simulate-dana', requirePosAuth, wrap(sandboxSimulateDanaHandler));
app.get('/api/qris/notifications', requirePosAuth, wrap(getDanaNotificationsHandler));
app.post('/api/qris/webhook-token', requirePosAdmin, wrap(rotateDanaWebhookSecretHandler));
app.post('/api/qris/dana-webhook', wrap(danaWebhookHandler));

app.use('/api', (req, res) => {
  res.status(404).json({ message: 'Endpoint API tidak ditemukan.' });
});

// Serve Supabase browser bundle locally so PWA offline shell & CSP work without CDN dependency
app.get('/vendor/supabase.js', (req, res) => {
  res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
  res.setHeader('Cache-Control', 'public, max-age=86400');
  res.sendFile(path.join(__dirname, 'node_modules/@supabase/supabase-js/dist/umd/supabase.js'));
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
