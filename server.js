import express from 'express';
import path from 'path';
import { fileURLToPath } from 'url';
import { getMediaAsset, withDbRead } from './api/_db.js';
import { requirePosAdmin, requirePosAuth } from './api/_auth.js';
import loginHandler from './api/login.js';
import usersHandler from './api/users.js';
import produkHandler from './api/produk.js';
import stokHandler from './api/stok.js';
import settingsHandler from './api/settings.js';
import mediaHandler from './api/media.js';
import checkoutHandler from './api/checkout.js';
import laporanHandler from './api/laporan.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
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

// Public branding for login screen (store name, slogan, and logo only)
app.get('/api/store-public', async (req, res, next) => {
  try {
    const settings = await withDbRead((db) => db.storeSettings);
    let logoDataUrl = '';
    if (settings?.logoAssetId) {
      const asset = await getMediaAsset(settings.logoAssetId);
      logoDataUrl = asset?.dataUrl || '';
    }
    res.json({
      storeName: settings?.storeName || 'SELLAL',
      slogan: settings?.slogan || 'Fried Chicken & Ayam Geprek',
      logoDataUrl,
    });
  } catch (err) {
    next(err);
  }
});

// Direct POS login (no email required)
app.post('/api/login', wrap(loginHandler));

// Authenticated POS routes
app.all('/api/produk', requirePosAuth, wrap(produkHandler));
app.all('/api/stok', requirePosAdmin, wrap(stokHandler));
app.all('/api/settings', requirePosAuth, wrap(settingsHandler));
app.post('/api/media', requirePosAdmin, wrap(mediaHandler));
app.get('/api/media/:assetId', requirePosAuth, wrap(mediaHandler));
app.all('/api/users', requirePosAdmin, wrap(usersHandler));
app.post('/api/checkout', requirePosAuth, wrap(checkoutHandler));
app.get('/api/laporan', requirePosAuth, wrap(laporanHandler));

// Always return JSON 404 for unknown /api routes (never HTML)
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

app.listen(PORT, '0.0.0.0', () => {
  console.log(`SELLAL Kasir PRO running on http://0.0.0.0:${PORT}`);
});
