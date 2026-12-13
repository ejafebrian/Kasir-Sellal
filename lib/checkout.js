import crypto from 'crypto';
import { withDbTransaction } from './_db.js';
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

export function validateCartItemsInput(rawItems) {
  const items = Array.isArray(rawItems) ? rawItems : [];
  if (items.length === 0 || items.length > 50) {
    const err = new Error('Keranjang transaksi harus berisi 1–50 jenis item.');
    err.status = 400;
    throw err;
  }
  const qtyByProduct = new Map();
  for (const item of items) {
    const pid = String(item?.id || '').trim();
    const qty = Math.round(Number(item?.qty));
    if (!isValidDocId(pid) || !Number.isInteger(qty) || qty <= 0 || qty > 10000) {
      const err = new Error('Item atau kuantitas keranjang tidak valid.');
      err.status = 400;
      throw err;
    }
    qtyByProduct.set(pid, (qtyByProduct.get(pid) || 0) + qty);
  }
  return qtyByProduct;
}

export function computeVerifiedCartTotals(db, rawItems, rawDiskonInput = 0) {
  const qtyByProduct = validateCartItemsInput(rawItems);
  const diskon = Math.round(Number(rawDiskonInput ?? 0));
  if (!Number.isInteger(diskon) || diskon < 0) {
    const err = new Error('Diskon tidak boleh negatif.');
    err.status = 400;
    throw err;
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
      const err = new Error(
        `Stok "${product.nama}" tidak mencukupi (tersisa ${product.stok}, diminta ${qty}).`
      );
      err.status = 400;
      throw err;
    }
    const lineTotal = product.harga * qty;
    subtotal += lineTotal;
    totalItem += qty;
    verifiedItems.push({ product, qty, lineTotal });
  }

  if (diskon > subtotal) {
    const err = new Error('Diskon tidak boleh melebihi subtotal belanja.');
    err.status = 400;
    throw err;
  }

  return {
    verifiedItems,
    subtotal,
    diskon,
    total: subtotal - diskon,
    totalItem,
  };
}

export function executeAtomicCheckout(
  db,
  {
    username,
    clientTxId,
    pelanggan = '-',
    metode = 'Tunai',
    diskon = 0,
    bayar = 0,
    items = [],
    paymentProof = null,
  }
) {
  const txId = `tx_${clientTxId}`;
  const existingTx = db.transactions.find((t) => t.id === txId);
  if (existingTx) {
    return { idempotent: true, transaction: existingTx };
  }

  const { verifiedItems, subtotal, diskon: validDiskon, total, totalItem } = computeVerifiedCartTotals(
    db,
    items,
    diskon
  );

  const rawBayar = Math.round(Number(bayar ?? 0));
  const finalBayar = metode === 'Tunai' ? rawBayar : (rawBayar > 0 ? rawBayar : total);
  if (!Number.isInteger(finalBayar) || finalBayar < total) {
    const err = new Error('Nominal uang dibayar kurang dari total tagihan.');
    err.status = 400;
    throw err;
  }

  const { dateKey, iso } = getJakartaDateParts(new Date());
  const txNumber = `TRX-${dateKey.replace(/-/g, '')}-${crypto.randomBytes(2).toString('hex').toUpperCase()}`;

  const txRecord = {
    id: txId,
    txNumber,
    clientTxId,
    kasir: username,
    pelanggan: String(pelanggan || '').trim().slice(0, 100) || '-',
    subtotal,
    diskon: validDiskon,
    total,
    bayar: finalBayar,
    kembalian: finalBayar - total,
    metode,
    paymentProof: paymentProof || null,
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
    product.updatedAt = iso;
    db.stockLogs.unshift({
      id: `log_sale_${clientTxId}_${product.id}`,
      productId: product.id,
      productName: product.nama,
      type: 'sale',
      delta: -qty,
      stockBefore: before,
      stockAfter: after,
      note: `Penjualan ${txNumber}`,
      actorUsername: username,
      transactionId: txId,
      createdAtIso: iso,
    });
  }

  db.transactions.unshift(txRecord);
  return { idempotent: false, transaction: txRecord };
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

    const outcome = await withDbTransaction((db) =>
      executeAtomicCheckout(db, {
        username: req.posUser.username,
        clientTxId,
        pelanggan,
        metode,
        diskon: rawDiskon,
        bayar: rawBayar,
        items: rawItems,
      })
    );

    return res.status(outcome.idempotent ? 200 : 201).json({
      message: outcome.idempotent ? 'Transaksi sudah tercatat.' : 'Transaksi berhasil disimpan!',
      idempotent: outcome.idempotent,
      id: outcome.transaction.id,
      transaction: outcome.transaction,
    });
  } catch (err) {
    return res.status(err.status || 500).json({ message: err.message || 'Gagal memproses pembayaran.' });
  }
}
