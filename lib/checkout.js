import crypto from 'crypto';
import { isValidDocId } from './_auth.js';
import { mutateDb } from './_db.js';

const ALLOWED_METHODS = new Set(['Tunai', 'QRIS', 'Transfer', 'Debit']);

function getJakartaDateParts(date = new Date()) {
  const dateKey = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Jakarta',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(date);
  return { dateKey, iso: date.toISOString() };
}

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    return res.status(405).json({ message: 'Method tidak diizinkan' });
  }

  try {
    const clientTxId = String(req.body?.clientTxId || '').trim();
    const pelanggan = String(req.body?.pelanggan || '').trim().slice(0, 100);
    const metode = String(req.body?.metode || 'Tunai').trim();
    const rawDiskon = Math.round(Number(req.body?.diskon ?? 0));
    const rawBayar = Math.round(Number(req.body?.bayar ?? 0));
    const rawItems = Array.isArray(req.body?.items) ? req.body.items : [];

    if (!isValidDocId(clientTxId) || clientTxId.length < 6) {
      return res.status(400).json({ message: 'ID transaksi klien tidak valid.' });
    }
    if (!ALLOWED_METHODS.has(metode)) {
      return res.status(400).json({ message: 'Metode pembayaran tidak valid.' });
    }
    if (rawItems.length === 0 || rawItems.length > 50) {
      return res.status(400).json({ message: 'Keranjang transaksi harus berisi 1–50 jenis item.' });
    }
    if (!Number.isInteger(rawDiskon) || rawDiskon < 0) {
      return res.status(400).json({ message: 'Diskon tidak boleh negatif.' });
    }

    const qtyByProduct = new Map();
    for (const item of rawItems) {
      const pid = String(item?.id || '').trim();
      const qty = Math.round(Number(item?.qty));
      if (!isValidDocId(pid) || !Number.isInteger(qty) || qty <= 0 || qty > 10000) {
        return res.status(400).json({ message: 'Item atau kuantitas keranjang tidak valid.' });
      }
      qtyByProduct.set(pid, (qtyByProduct.get(pid) || 0) + qty);
    }

    const txId = `tx_${clientTxId}`;
    const result = await mutateDb((db) => {
      const existingTx = db.transactions.find((t) => t.id === txId || t.clientTxId === clientTxId);
      if (existingTx) {
        return {
          status: 200,
          payload: {
            message: 'Transaksi sudah tercatat.',
            idempotent: true,
            id: existingTx.id,
            transaction: existingTx,
          },
        };
      }

      const verifiedItems = [];
      let subtotal = 0;
      let totalItem = 0;

      for (const [pid, qty] of qtyByProduct.entries()) {
        const product = db.products.find((p) => p.id === pid);
        if (!product) {
          const err = new Error(`Produk ${pid} tidak ditemukan.`);
          err.status = 404;
          throw err;
        }
        if (product.aktif === false) {
          const err = new Error(`Produk "${product.nama}" sedang dinonaktifkan.`);
          err.status = 400;
          throw err;
        }
        if (product.stok < qty) {
          const err = new Error(`Stok "${product.nama}" tidak mencukupi (tersisa ${product.stok}, diminta ${qty}).`);
          err.status = 400;
          throw err;
        }
        const lineTotal = product.harga * qty;
        subtotal += lineTotal;
        totalItem += qty;
        verifiedItems.push({ product, qty, lineTotal });
      }

      if (rawDiskon > subtotal) {
        const err = new Error('Diskon tidak boleh melebihi subtotal belanja.');
        err.status = 400;
        throw err;
      }

      const total = subtotal - rawDiskon;
      const bayar = metode === 'Tunai' ? rawBayar : (rawBayar > 0 ? rawBayar : total);
      if (!Number.isInteger(bayar) || bayar < total) {
        const err = new Error('Nominal uang dibayar kurang dari total tagihan.');
        err.status = 400;
        throw err;
      }
      const kembalian = bayar - total;

      const { dateKey, iso } = getJakartaDateParts(new Date());
      const txNumber = `TRX-${dateKey.replace(/-/g, '')}-${crypto.randomBytes(2).toString('hex').toUpperCase()}`;

      const txRecord = {
        id: txId,
        txNumber,
        clientTxId,
        kasir: req.posUser.username,
        pelanggan: pelanggan || '-',
        subtotal,
        diskon: rawDiskon,
        total,
        bayar,
        kembalian,
        metode,
        items: verifiedItems.map(({ product, qty, lineTotal }) => ({
          id: product.id,
          nama: product.nama,
          kategori: product.kategori,
          harga: product.harga,
          qty,
          subtotal: lineTotal,
        })),
        totalItem,
        dateKey,
        createdAtIso: iso,
      };

      for (const { product, qty } of verifiedItems) {
        const before = product.stok;
        const after = before - qty;
        product.stok = after;
        product.lastTxId = txId;
        product.updatedAt = iso;
        db.stockLogs.push({
          id: `log_sale_${clientTxId}_${product.id}`,
          productId: product.id,
          productName: product.nama,
          type: 'sale',
          delta: -qty,
          stockBefore: before,
          stockAfter: after,
          note: `Penjualan ${txNumber}`,
          actorUsername: req.posUser.username,
          transactionId: txId,
          createdAtIso: iso,
        });
      }

      db.transactions.push(txRecord);

      return {
        status: 201,
        payload: {
          message: 'Transaksi berhasil disimpan!',
          idempotent: false,
          id: txId,
          transaction: txRecord,
        },
      };
    });

    return res.status(result.status).json(result.payload);
  } catch (err) {
    return res.status(err.status || 500).json({ message: err.message || 'Gagal memproses pembayaran.' });
  }
}
