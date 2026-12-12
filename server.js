import express from 'express';
import path from 'path';
import { fileURLToPath } from 'url';
import { ensureSessionSecretLoaded, getMediaAsset, withDbRead } from './lib/_db.js';
import { verifyPosToken } from './lib/_auth.js';
import loginHandler from './lib/login.js';
import usersHandler from './lib/users.js';
import produkHandler from './lib/produk.js';
import stokHandler from './lib/stok.js';
import settingsHandler from './lib/settings.js';
import mediaHandler from './lib/media.js';
import checkoutHandler from './lib/checkout.js';
import laporanHandler from './lib/laporan.js';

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
    const secret = await ensureSessionSecretLoaded();
    const posToken = req.headers['x-pos-token'];
    const posUser = verifyPosToken(posToken, secret);
    if (!posUser) {
      return res.status(401).json({ message: 'Sesi kasir berakhir. Silakan login kembali.' });
    }
    req.posUser = posUser;
    next();
  } catch (err) {
    next(err);
  }
}

async function requirePosAdmin(req, res, next) {
  requirePosAuth(req, res, () => {
    if (req.posUser.role !== 'Admin') {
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
    res.json({
      storeName: isDefaultBrand ? 'Sistem Kasir & Manajemen Warung' : rawName,
      slogan: isDefaultBrand
        ? 'Masuk ke akun kasir atau admin'
        : rawSlogan.replace(/sellal|kasir\s*pro/gi, '').trim() || 'Sistem Kasir & Manajemen Warung',
      logoDataUrl,
    });
  } catch (err) {
    next(err);
  }
});

app.post('/api/login', wrap(loginHandler));

app.all('/api/produk', requirePosAuth, wrap(produkHandler));
app.all('/api/stok', requirePosAdmin, wrap(stokHandler));
app.all('/api/settings', requirePosAuth, wrap(settingsHandler));
app.post('/api/media', requirePosAdmin, wrap(mediaHandler));
app.get('/api/media/:assetId', requirePosAuth, wrap(mediaHandler));
app.all('/api/users', requirePosAdmin, wrap(usersHandler));
app.post('/api/checkout', requirePosAuth, wrap(checkoutHandler));
app.get('/api/laporan', requirePosAuth, wrap(laporanHandler));

app.use('/api', (req, res) => {
  res.status(404).json({ message: 'Endpoint API tidak ditemukan.' });
});

const publicDir = path.join(__dirname, 'public');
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
