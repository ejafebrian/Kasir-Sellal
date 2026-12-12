import crypto from 'crypto';
import { SERVER_TIME, buildWrite, fsCommit, fsGet, fsList } from './_firebase.js';
import { isValidDocId } from './_auth.js';

export default async function handler(req, res) {
  try {
    if (req.method === 'GET') {
      const productId = String(req.query?.productId || '').trim();
      const docs = await fsList(req.idToken, 'stock_logs', 300);
      let logs = docs.map((d) => ({ id: d.id, ...d.data }));
      if (productId) {
        logs = logs.filter((l) => l.productId === productId);
      }
      logs.sort((a, b) => String(b.createdAtIso || '').localeCompare(String(a.createdAtIso || '')));
      return res.json(logs.slice(0, 200));
    }

    if (req.method === 'POST') {
      const productId = String(req.body?.productId || '').trim();
      const mode = String(req.body?.mode || 'add'); // 'add' | 'subtract' | 'set'
      const amount = Math.round(Number(req.body?.amount));
      const note = String(req.body?.note || '').trim().slice(0, 200);

      if (!isValidDocId(productId)) {
        return res.status(400).json({ message: 'Produk tidak valid.' });
      }
      if (!Number.isInteger(amount) || amount < 0 || amount > 1000000) {
        return res.status(400).json({ message: 'Jumlah stok harus berupa angka bulat >= 0.' });
      }
      if (mode !== 'set' && amount <= 0) {
        return res.status(400).json({ message: 'Jumlah perubahan stok harus lebih dari 0.' });
      }

      const existing = await fsGet(req.idToken, `products/${productId}`);
      if (!existing.exists) {
        return res.status(404).json({ message: 'Produk tidak ditemukan.' });
      }

      const cur = existing.data;
      let newStock = cur.stok;
      if (mode === 'add') newStock = cur.stok + amount;
      else if (mode === 'subtract') newStock = cur.stok - amount;
      else if (mode === 'set') newStock = amount;
      else return res.status(400).json({ message: 'Mode perubahan stok tidak valid.' });

      if (newStock < 0) {
        return res.status(400).json({ message: `Stok tidak boleh menjadi minus (stok saat ini: ${cur.stok}).` });
      }

      const delta = newStock - cur.stok;
      if (delta === 0) {
        return res.json({ message: 'Tidak ada perubahan stok.', stok: cur.stok });
      }

      const productPayload = {
        id: cur.id,
        nama: cur.nama,
        kategori: cur.kategori,
        deskripsi: cur.deskripsi || '',
        harga: cur.harga,
        stok: newStock,
        minStok: cur.minStok ?? 5,
        imageAssetId: cur.imageAssetId || '',
        aktif: cur.aktif,
        updatedAt: SERVER_TIME,
      };
      if (cur.lastTxId) productPayload.lastTxId = cur.lastTxId;

      const logId = `log_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
      const logPayload = {
        productId: cur.id,
        productName: cur.nama,
        type: delta > 0 ? 'restock' : 'adjustment',
        delta,
        stockBefore: cur.stok,
        stockAfter: newStock,
        note: note || (delta > 0 ? 'Penambahan stok manual' : 'Pengurangan stok manual'),
        actorUsername: req.posUser.username,
        actorUid: req.firebaseUser.uid,
        transactionId: '',
        createdAtIso: new Date().toISOString(),
        createdAt: SERVER_TIME,
      };

      await fsCommit(req.idToken, [
        buildWrite(`products/${productId}`, productPayload, {
          preserveCreatedAtRaw: existing.rawFields.createdAt,
          currentDocument: { updateTime: existing.updateTime },
        }),
        buildWrite(`stock_logs/${logId}`, logPayload, {
          currentDocument: { exists: false },
        }),
      ]);

      return res.json({
        message: `Stok ${cur.nama} berhasil diperbarui menjadi ${newStock}.`,
        stok: newStock,
      });
    }

    return res.status(405).json({ message: 'Method tidak diizinkan' });
  } catch (err) {
    console.error('Stok API error:', err);
    return res.status(err.status || 500).json({ message: err.message || 'Gagal memperbarui stok.' });
  }
}
