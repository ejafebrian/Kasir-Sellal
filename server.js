import express from 'express';
import path from 'path';
import { fileURLToPath } from 'url';
import { firebaseConfig } from './api/_firebase.js';
import { requireFirebaseAuth, requirePosAdmin, requirePosAuth } from './api/_auth.js';
import bootstrapHandler from './api/bootstrap.js';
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
const PORT = 3000;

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

// Public Firebase Web Config (scoped client config)
app.get('/api/config', (req, res) => {
  res.json({
    projectId: firebaseConfig.projectId,
    appId: firebaseConfig.appId,
    apiKey: firebaseConfig.apiKey,
    authDomain: firebaseConfig.authDomain,
    firestoreDatabaseId: firebaseConfig.firestoreDatabaseId,
    storageBucket: firebaseConfig.storageBucket,
    messagingSenderId: firebaseConfig.messagingSenderId,
  });
});

// Cloud bootstrap & POS shift login
app.post('/api/bootstrap', requireFirebaseAuth, wrap(bootstrapHandler));
app.post('/api/login', requireFirebaseAuth, wrap(loginHandler));

// Authenticated POS routes (role enforced inside + via middleware)
app.all('/api/produk', requirePosAuth, wrap(produkHandler));
app.all('/api/stok', requirePosAdmin, wrap(stokHandler));
app.all('/api/settings', requirePosAuth, wrap(settingsHandler));
app.post('/api/media', requirePosAdmin, wrap(mediaHandler));
app.get('/api/media/:assetId', requirePosAuth, wrap(mediaHandler));
app.all('/api/users', requirePosAdmin, wrap(usersHandler));
app.post('/api/checkout', requirePosAuth, wrap(checkoutHandler));
app.get('/api/laporan', requirePosAuth, wrap(laporanHandler));

const publicDir = path.join(__dirname, 'public');
app.use(express.static(publicDir));

app.use((req, res) => {
  res.sendFile(path.join(publicDir, 'index.html'));
});

app.use((err, req, res, next) => {
  console.error('Unhandled server error:', err);
  res.status(500).json({ message: 'Terjadi kesalahan pada server.' });
});

app.listen(PORT, '0.0.0.0', () => {
  console.log(`SELLAL Kasir PRO running on http://0.0.0.0:${PORT}`);
});
