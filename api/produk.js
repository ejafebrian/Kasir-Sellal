import crypto from 'crypto';
import { SERVER_TIME, buildWrite, fsCommit, fsDelete, fsGet, fsList, fsQuery } from './_firebase.js';
import { isValidDocId } from './_auth.js';

export default async function handler(req, res) {
  try {
    if (req.method === 'GET') {
      const isAdmin = req.posUser.role === 'Admin';
      const activeOnly = req.query.activeOnly === '1' || !isAdmin;

      let docs;
      if (activeOnly) {
        docs = await fsQuery(req.idToken, {
          from: [{ collectionId: 'products' }],
          where: {
            fieldFilter: {
              field: { fieldPath: 'aktif' },
              op: 'EQUAL',
              value: { booleanValue: true },
            },
          },
          limit: 300,
        });
      } else {
        docs = await fsList(req.idToken, 'products', 300);
      }

      const products = docs
        .map((d) => d.data)
        .sort((a, b) => (a.kategori || '').localeCompare(b.kategori || '') || (a.nama || '').localeCompare(b.nama || ''));
      return res.json(products);
    }

    // All mutations require Admin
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

      const id = `prod_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
      const nowIso = new Date().toISOString();
      const productPayload = {
        id,
        nama,
        kategori,
        deskripsi,
        harga,
        stok,
        minStok,
        imageAssetId,
        aktif,
        createdAt: SERVER_TIME,
        updatedAt: SERVER_TIME,
      };

      const logId = `log_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
      const logPayload = {
        productId: id,
        productName: nama,
        type: 'initial',
        delta: stok,
        stockBefore: 0,
        stockAfter: stok,
        note: 'Produk baru ditambahkan',
        actorUsername: req.posUser.username,
        actorUid: req.firebaseUser.uid,
        transactionId: '',
        createdAtIso: nowIso,
        createdAt: SERVER_TIME,
      };

      await fsCommit(req.idToken, [
        buildWrite(`products/${id}`, productPayload, { currentDocument: { exists: false } }),
        buildWrite(`stock_logs/${logId}`, logPayload, { currentDocument: { exists: false } }),
      ]);

      return res.status(201).json({ ...productPayload, createdAt: nowIso, updatedAt: nowIso });
    }

    if (req.method === 'PUT') {
      const id = String(req.body?.id || '').trim();
      if (!isValidDocId(id)) {
        return res.status(400).json({ message: 'ID produk tidak valid.' });
      }
      const existing = await fsGet(req.idToken, `products/${id}`);
      if (!existing.exists) {
        return res.status(404).json({ message: 'Produk tidak ditemukan.' });
      }

      const cur = existing.data;
      const nama = req.body?.nama !== undefined ? String(req.body.nama).trim() : cur.nama;
      const kategori = req.body?.kategori !== undefined ? String(req.body.kategori).trim() : cur.kategori;
      const deskripsi = req.body?.deskripsi !== undefined ? String(req.body.deskripsi).trim().slice(0, 300) : (cur.deskripsi || '');
      const harga = req.body?.harga !== undefined ? Math.round(Number(req.body.harga)) : cur.harga;
      const stok = req.body?.stok !== undefined ? Math.round(Number(req.body.stok)) : cur.stok;
      const minStok = req.body?.minStok !== undefined ? Math.round(Number(req.body.minStok)) : (cur.minStok ?? 5);
      const imageAssetId = req.body?.imageAssetId !== undefined ? String(req.body.imageAssetId).trim() : (cur.imageAssetId || '');
      const aktif = req.body?.aktif !== undefined ? Boolean(req.body.aktif) : cur.aktif;

      if (!nama || nama.length > 120) {
        return res.status(400).json({ message: 'Nama produk wajib diisi (maks 120 karakter).' });
      }
      if (!Number.isInteger(harga) || harga < 0 || harga > 100000000) {
        return res.status(400).json({ message: 'Harga jual tidak valid.' });
      }
      if (!Number.isInteger(stok) || stok < 0 || stok > 1000000) {
        return res.status(400).json({ message: 'Stok tidak boleh kurang dari 0.' });
      }
      if (!Number.isInteger(minStok) || minStok < 0 || minStok > 100000) {
        return res.status(400).json({ message: 'Batas minimum stok tidak valid.' });
      }
      if (imageAssetId && !isValidDocId(imageAssetId)) {
        return res.status(400).json({ message: 'ID gambar tidak valid.' });
      }

      const updatedPayload = {
        id: cur.id,
        nama,
        kategori,
        deskripsi,
        harga,
        stok,
        minStok,
        imageAssetId,
        aktif,
        updatedAt: SERVER_TIME,
      };
      if (cur.lastTxId) {
        updatedPayload.lastTxId = cur.lastTxId;
      }

      const writes = [
        buildWrite(`products/${id}`, updatedPayload, {
          preserveCreatedAtRaw: existing.rawFields.createdAt,
          currentDocument: { updateTime: existing.updateTime },
        }),
      ];

      if (stok !== cur.stok) {
        const delta = stok - cur.stok;
        const logId = `log_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
        writes.push(
          buildWrite(
            `stock_logs/${logId}`,
            {
              productId: id,
              productName: nama,
              type: delta > 0 ? 'restock' : 'adjustment',
              delta,
              stockBefore: cur.stok,
              stockAfter: stok,
              note: 'Perubahan stok dari form edit produk',
              actorUsername: req.posUser.username,
              actorUid: req.firebaseUser.uid,
              transactionId: '',
              createdAtIso: new Date().toISOString(),
              createdAt: SERVER_TIME,
            },
            { currentDocument: { exists: false } }
          )
        );
      }

      await fsCommit(req.idToken, writes);
      return res.json({ message: 'Produk berhasil diperbarui.' });
    }

    if (req.method === 'DELETE') {
      const id = String(req.query?.id || '').trim();
      if (!isValidDocId(id)) {
        return res.status(400).json({ message: 'ID produk tidak valid.' });
      }
      const existing = await fsGet(req.idToken, `products/${id}`);
      if (!existing.exists) {
        return res.status(404).json({ message: 'Produk tidak ditemukan.' });
      }
      await fsDelete(req.idToken, `products/${id}`);
      return res.json({ message: 'Produk berhasil dihapus.' });
    }

    return res.status(405).json({ message: 'Method tidak diizinkan' });
  } catch (err) {
    console.error('Produk API error:', err);
    return res.status(err.status || 500).json({ message: err.message || 'Gagal memproses data produk.' });
  }
}
