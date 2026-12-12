import crypto from 'crypto';
import { SERVER_TIME, buildWrite, fsCommit, fsGet } from './_firebase.js';
import { isValidDocId } from './_auth.js';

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

    const txId = `tx_${clientTxId}`;

    // Check idempotency first if client retries the exact same checkout
    const existingTx = await fsGet(req.idToken, `transactions/${txId}`);
    if (existingTx.exists) {
      return res.json({
        message: 'Transaksi sudah tercatat.',
        idempotent: true,
        transaction: { id: txId, ...existingTx.data },
      });
    }

    // Aggregate quantities by product ID to avoid duplicate writes in commit
    const qtyByProduct = new Map();
    for (const item of rawItems) {
      const pid = String(item?.id || '').trim();
      const qty = Math.round(Number(item?.qty));
      if (!isValidDocId(pid) || !Number.isInteger(qty) || qty <= 0 || qty > 10000) {
        return res.status(400).json({ message: 'Item atau kuantitas keranjang tidak valid.' });
      }
      qtyByProduct.set(pid, (qtyByProduct.get(pid) || 0) + qty);
    }

    // Fetch authoritative product docs from Firestore
    const productSnaps = await Promise.all(
      Array.from(qtyByProduct.keys()).map((pid) => fsGet(req.idToken, `products/${pid}`))
    );

    const verifiedItems = [];
    let subtotal = 0;
    let totalItem = 0;

    for (const snap of productSnaps) {
      if (!snap.exists) {
        return res.status(404).json({ message: `Produk ${snap.id} tidak ditemukan.` });
      }
      const p = snap.data;
      const qty = qtyByProduct.get(p.id);
      if (!p.aktif) {
        return res.status(400).json({ message: `Produk "${p.nama}" sedang dinonaktifkan.` });
      }
      if (p.stok < qty) {
        return res.status(400).json({
          message: `Stok "${p.nama}" tidak mencukupi (tersisa ${p.stok}, diminta ${qty}).`,
        });
      }
      const lineTotal = p.harga * qty;
      subtotal += lineTotal;
      totalItem += qty;
      verifiedItems.push({
        snap,
        product: p,
        qty,
        lineTotal,
      });
    }

    if (rawDiskon > subtotal) {
      return res.status(400).json({ message: 'Diskon tidak boleh melebihi subtotal belanja.' });
    }

    const total = subtotal - rawDiskon;
    const bayar = metode === 'Tunai' ? rawBayar : (rawBayar > 0 ? rawBayar : total);
    if (!Number.isInteger(bayar) || bayar < total) {
      return res.status(400).json({ message: 'Nominal uang dibayar kurang dari total tagihan.' });
    }
    const kembalian = bayar - total;

    const { dateKey, iso } = getJakartaDateParts(new Date());
    const txNumber = `TRX-${dateKey.replace(/-/g, '')}-${crypto.randomBytes(2).toString('hex').toUpperCase()}`;

    const txData = {
      txNumber,
      clientTxId,
      kasir: req.posUser.username,
      kasirUid: req.firebaseUser.uid,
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
      createdAt: SERVER_TIME,
    };

    const writes = [
      buildWrite(`transactions/${txId}`, txData, {
        currentDocument: { exists: false },
      }),
    ];

    for (const { snap, product, qty } of verifiedItems) {
      const stockAfter = product.stok - qty;
      writes.push(
        buildWrite(
          `products/${product.id}`,
          {
            id: product.id,
            nama: product.nama,
            kategori: product.kategori,
            deskripsi: product.deskripsi || '',
            harga: product.harga,
            stok: stockAfter,
            minStok: product.minStok ?? 5,
            imageAssetId: product.imageAssetId || '',
            aktif: product.aktif,
            lastTxId: txId,
            updatedAt: SERVER_TIME,
          },
          {
            preserveCreatedAtRaw: snap.rawFields.createdAt,
            currentDocument: { updateTime: snap.updateTime },
          }
        )
      );

      const logId = `log_sale_${clientTxId}_${product.id}`.slice(0, 128);
      writes.push(
        buildWrite(
          `stock_logs/${logId}`,
          {
            productId: product.id,
            productName: product.nama,
            type: 'sale',
            delta: -qty,
            stockBefore: product.stok,
            stockAfter,
            note: `Penjualan ${txNumber}`,
            actorUsername: req.posUser.username,
            actorUid: req.firebaseUser.uid,
            transactionId: txId,
            createdAtIso: iso,
            createdAt: SERVER_TIME,
          },
          { currentDocument: { exists: false } }
        )
      );
    }

    try {
      await fsCommit(req.idToken, writes);
    } catch (err) {
      if (err.code === 'ALREADY_EXISTS') {
        const retryTx = await fsGet(req.idToken, `transactions/${txId}`);
        if (retryTx.exists) {
          return res.json({
            message: 'Transaksi sudah tercatat.',
            idempotent: true,
            transaction: { id: txId, ...retryTx.data },
          });
        }
      }
      if (err.code === 'FAILED_PRECONDITION' || err.code === 'ABORTED' || err.status === 409) {
        return res.status(409).json({
          message: 'Stok produk berubah saat checkout. Silakan periksa stok dan coba bayar lagi.',
        });
      }
      throw err;
    }

    return res.status(201).json({
      message: 'Transaksi berhasil disimpan!',
      id: txId,
      transaction: {
        id: txId,
        ...txData,
        createdAt: iso,
      },
    });
  } catch (err) {
    console.error('Checkout API error:', err);
    return res.status(err.status || 500).json({ message: err.message || 'Gagal memproses pembayaran.' });
  }
}
