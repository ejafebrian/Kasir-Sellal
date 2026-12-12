import crypto from 'crypto';
import { withDbRead, withDbTransaction } from './_db.js';
import { isValidDocId } from './_auth.js';

export default async function handler(req, res) {
  try {
    if (req.method === 'GET') {
      const isAdmin = req.posUser.role === 'Admin';
      const activeOnly = req.query.activeOnly === '1' || !isAdmin;

      const products = await withDbRead((db) => {
        let list = db.products.slice();
        if (activeOnly) {
          list = list.filter((p) => p.aktif !== false);
        }
        return list.sort(
          (a, b) =>
            (a.kategori || '').localeCompare(b.kategori || '') ||
            (a.nama || '').localeCompare(b.nama || '')
        );
      });
      return res.json(products);
    }

    if (req.posUser.role !== 'Admin') {
      return res.status(403).json({ message: 'Akses ditolak. Hanya Admin yang dapat mengubah produk.' });
    }

    if (req.method === 'POST') {
      const nama = String(req.body?.nama || '').trim();
      const kategori = String(req.body?.kategori || 'Fried Chicken').trim();
      const deskripsi = String(req.body?.deskripsi || '').trim().slice(0, 300);
      const harga = Math.round(Number(req.body?.harga));
      const stok = Math.round(Number(req.body?.stok ?? 0));
      const minStok = Math.round(Number(req.body?.minStok ?? 5));
      const imageAssetId = String(req.body?.imageAssetId || '').trim();
      const aktif = req.body?.aktif !== false;

      if (!nama || nama.length > 120) {
        return res.status(400).json({ message: 'Nama produk wajib diisi (maks 120 karakter).' });
      }
      if (!kategori || kategori.length > 60) {
        return res.status(400).json({ message: 'Kategori produk wajib diisi.' });
      }
      if (!Number.isInteger(harga) || harga < 0 || harga > 100000000) {
        return res.status(400).json({ message: 'Harga produk tidak valid.' });
      }
      if (!Number.isInteger(stok) || stok < 0 || stok > 1000000) {
        return res.status(400).json({ message: 'Stok awal tidak boleh negatif.' });
      }
      if (!Number.isInteger(minStok) || minStok < 0 || minStok > 100000) {
        return res.status(400).json({ message: 'Batas minimum stok tidak valid.' });
      }
      if (imageAssetId && !isValidDocId(imageAssetId)) {
        return res.status(400).json({ message: 'ID gambar tidak valid.' });
      }

      const created = await withDbTransaction((db) => {
        const id = `prod_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
        const nowIso = new Date().toISOString();
        const product = {
          id,
          nama,
          kategori,
          deskripsi,
          harga,
          stok,
          minStok,
          imageAssetId,
          aktif,
          createdAt: nowIso,
          updatedAt: nowIso,
        };
        db.products.push(product);
        db.stockLogs.unshift({
          id: `log_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`,
          productId: id,
          productName: nama,
          type: 'initial',
          delta: stok,
          stockBefore: 0,
          stockAfter: stok,
          note: 'Produk baru ditambahkan',
          actorUsername: req.posUser.username,
          transactionId: '',
          createdAtIso: nowIso,
        });
        return product;
      });

      return res.status(201).json(created);
    }

    if (req.method === 'PUT') {
      const id = String(req.body?.id || '').trim();
      if (!isValidDocId(id)) {
        return res.status(400).json({ message: 'ID produk tidak valid.' });
      }

      await withDbTransaction((db) => {
        const cur = db.products.find((p) => p.id === id);
        if (!cur) {
          const err = new Error('Produk tidak ditemukan.');
          err.status = 404;
          throw err;
        }

        const nama = req.body?.nama !== undefined ? String(req.body.nama).trim() : cur.nama;
        const kategori = req.body?.kategori !== undefined ? String(req.body.kategori).trim() : cur.kategori;
        const deskripsi = req.body?.deskripsi !== undefined ? String(req.body.deskripsi).trim().slice(0, 300) : (cur.deskripsi || '');
        const harga = req.body?.harga !== undefined ? Math.round(Number(req.body.harga)) : cur.harga;
        const stok = req.body?.stok !== undefined ? Math.round(Number(req.body.stok)) : cur.stok;
        const minStok = req.body?.minStok !== undefined ? Math.round(Number(req.body.minStok)) : (cur.minStok ?? 5);
        const imageAssetId = req.body?.imageAssetId !== undefined ? String(req.body.imageAssetId).trim() : (cur.imageAssetId || '');
        const aktif = req.body?.aktif !== undefined ? Boolean(req.body.aktif) : cur.aktif;

        if (!nama || nama.length > 120) {
          const err = new Error('Nama produk wajib diisi (maks 120 karakter).');
          err.status = 400;
          throw err;
        }
        if (!kategori || kategori.length > 60) {
          const err = new Error('Kategori produk wajib diisi (maks 60 karakter).');
          err.status = 400;
          throw err;
        }
        if (!Number.isInteger(harga) || harga < 0 || harga > 100000000) {
          const err = new Error('Harga jual tidak valid.');
          err.status = 400;
          throw err;
        }
        if (!Number.isInteger(stok) || stok < 0 || stok > 1000000) {
          const err = new Error('Stok tidak boleh kurang dari 0.');
          err.status = 400;
          throw err;
        }
        if (!Number.isInteger(minStok) || minStok < 0 || minStok > 100000) {
          const err = new Error('Batas minimum stok tidak valid.');
          err.status = 400;
          throw err;
        }
        if (imageAssetId && !isValidDocId(imageAssetId)) {
          const err = new Error('ID gambar tidak valid.');
          err.status = 400;
          throw err;
        }

        const nowIso = new Date().toISOString();
        const prevStok = cur.stok;
        cur.nama = nama;
        cur.kategori = kategori;
        cur.deskripsi = deskripsi;
        cur.harga = harga;
        cur.stok = stok;
        cur.minStok = minStok;
        cur.imageAssetId = imageAssetId;
        cur.aktif = aktif;
        cur.updatedAt = nowIso;

        if (stok !== prevStok) {
          const delta = stok - prevStok;
          db.stockLogs.unshift({
            id: `log_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`,
            productId: cur.id,
            productName: cur.nama,
            type: delta > 0 ? 'restock' : 'adjustment',
            delta,
            stockBefore: prevStok,
            stockAfter: stok,
            note: 'Perubahan stok dari form edit produk',
            actorUsername: req.posUser.username,
            transactionId: '',
            createdAtIso: nowIso,
          });
        }
      });

      return res.json({ message: 'Produk berhasil diperbarui.' });
    }

    if (req.method === 'DELETE') {
      const id = String(req.query?.id || '').trim();
      if (!isValidDocId(id)) {
        return res.status(400).json({ message: 'ID produk tidak valid.' });
      }
      await withDbTransaction((db) => {
        const idx = db.products.findIndex((p) => p.id === id);
        if (idx === -1) {
          const err = new Error('Produk tidak ditemukan.');
          err.status = 404;
          throw err;
        }
        db.products.splice(idx, 1);
      });
      return res.json({ message: 'Produk berhasil dihapus.' });
    }

    return res.status(405).json({ message: 'Method tidak diizinkan' });
  } catch (err) {
    return res.status(err.status || 500).json({ message: err.message || 'Gagal memproses data produk.' });
  }
}
