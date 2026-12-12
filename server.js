import express from 'express';
import path from 'path';
import { fileURLToPath } from 'url';
import loginHandler from './api/login.js';
import produkHandler from './api/produk.js';
import checkoutHandler from './api/checkout.js';
import laporanHandler from './api/laporan.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const PORT = 3000;

app.use(express.json());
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

app.all('/api/login', wrap(loginHandler));
app.all('/api/produk', wrap(produkHandler));
app.all('/api/checkout', wrap(checkoutHandler));
app.all('/api/laporan', wrap(laporanHandler));

const publicDir = path.join(__dirname, 'public');
app.use(express.static(publicDir));

app.use((req, res) => {
  res.sendFile(path.join(publicDir, 'index.html'));
});

app.listen(PORT, '0.0.0.0', () => {
  console.log(`SELLAL Kasir server running on http://0.0.0.0:${PORT}`);
});
