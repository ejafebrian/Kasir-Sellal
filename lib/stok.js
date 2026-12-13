import crypto from 'crypto';
import { isValidDocId } from './_auth.js';
import { withDbRead, withDbTransaction } from './_db.js';

export default async function handler(req, res) {
  try {
    if (req.method === 'GET') {
      const productId = String(req.query?.productId || '').trim();
      if (productId && !isValidDocId(productId)) {
        return res.status(400).json({ message: 'Filter produk tidak valid.' });
      }
      const logs = await withDbRead((db) =>
        db.stockLogs
          .filter((l) => (!productId ? true : l.productId === productId))
          .sort((a, b) => String(b.createdAtIso || '').localeCompare(String(a.createdAtIso || '')))
          .slice(0, 200)
      );
      return res.json(logs);
    }

    if (req.method === 'POST') {
      const productId = String(req.body?.productId || '').trim();
      const mode = String(req.body?.mode || 'add');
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

      const result = await withDbTransaction((db) => {
        const cur = db.products.find((p) => p.id === productId);
        if (!cur) {
          const err = new Error('Produk tidak ditemukan.');
          err.status = 404;
          throw err;
        }

        let newStock = cur.stok;
        if (mode === 'add') newStock = cur.stok + amount;
        else if (mode === 'subtract') newStock = cur.stok - amount;
        else if (mode === 'set') newStock = amount;
        else {
          const err = new Error('Mode perubahan stok tidak valid.');
          err.status = 400;
          throw err;
        }

        if (newStock < 0) {
          const err = new Error(`Stok tidak boleh menjadi minus (stok saat ini: ${cur.stok}).`);
          err.status = 400;
          throw err;
        }

        const delta = newStock - cur.stok;
        if (delta === 0) {
          return { message: 'Tidak ada perubahan stok.', stok: cur.stok };
        }

        const nowIso = new Date().toISOString();
        const before = cur.stok;
        cur.stok = newStock;
        cur.updatedAt = nowIso;

        db.stockLogs.push({
          id: `log_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`,
          productId: cur.id,
          productName: cur.nama,
          type: delta > 0 ? 'restock' : 'adjustment',
          delta,
          stockBefore: before,
          stockAfter: newStock,
          note: note || (delta > 0 ? 'Penambahan stok manual' : 'Pengurangan stok manual'),
          actorUsername: req.posUser.username,
          transactionId: '',
          createdAtIso: nowIso,
        });

        return {
          message: `Stok ${cur.nama} berhasil diperbarui menjadi ${newStock}.`,
          stok: newStock,
        };
      });

      return res.json(result);
    }

    return res.status(405).json({ message: 'Method tidak diizinkan' });
  } catch (err) {
    return res.status(err.status || 500).json({ message: err.message || 'Gagal memperbarui stok.' });
  }
}
