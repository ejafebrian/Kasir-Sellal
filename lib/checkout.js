import crypto from 'crypto';
import { isValidDocId } from './_auth.js';
import { createSupabaseUserClient } from './_supabase.js';
import { notifyDisplayPaymentPaid } from './customerDisplay.js';

const ALLOWED_METHODS = new Set(['Tunai', 'QRIS', 'Transfer', 'Debit']);

function getJakartaDateKey(date = new Date()) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Jakarta',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(date);
}

function validateCartItemsInput(rawItems) {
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

export async function computeVerifiedCartTotals(dbClient, rawItems, rawDiskonInput = 0) {
  const qtyByProduct = validateCartItemsInput(rawItems);
  const diskon = Math.round(Number(rawDiskonInput ?? 0));
  if (!Number.isInteger(diskon) || diskon < 0) {
    const err = new Error('Diskon tidak boleh negatif.');
    err.status = 400;
    throw err;
  }

  const productIds = [...qtyByProduct.keys()];
  const { data: prodRows, error } = await dbClient
    .from('products')
    .select('*')
    .in('id', productIds);
  if (error) {
    const err = new Error(error.message || 'Gagal membaca data produk.');
    err.status = 500;
    throw err;
  }
  const byId = new Map((prodRows || []).map((p) => [p.id, p]));

  const verifiedItems = [];
  let subtotal = 0;
  let totalItem = 0;

  for (const [pid, qty] of qtyByProduct.entries()) {
    const product = byId.get(pid);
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
    if (Number(product.stok) < qty) {
      const err = new Error(
        `Stok "${product.nama}" tidak mencukupi (tersisa ${product.stok}, diminta ${qty}).`
      );
      err.status = 400;
      throw err;
    }
    const lineTotal = Number(product.harga) * qty;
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

export async function executeAtomicCheckout(
  dbClient,
  {
    cashierId = null,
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
  const qtyByProduct = validateCartItemsInput(items);
  const normalizedItems = [...qtyByProduct.entries()].map(([id, qty]) => ({ id, qty }));
  const validDiskon = Math.max(0, Math.round(Number(diskon ?? 0)));
  const rawBayar = Math.max(0, Math.round(Number(bayar ?? 0)));
  const dateKey = getJakartaDateKey(new Date());
  const txNumber = `TRX-${dateKey.replace(/-/g, '')}-${crypto.randomBytes(2).toString('hex').toUpperCase()}`;

  const { data, error } = await dbClient.rpc('rpc_execute_checkout', {
    p_client_tx_id: clientTxId,
    p_cashier_id: cashierId,
    p_kasir: username,
    p_pelanggan: String(pelanggan || '').trim().slice(0, 100) || '-',
    p_metode: metode,
    p_diskon: validDiskon,
    p_bayar: rawBayar,
    p_items: normalizedItems,
    p_payment_proof: paymentProof || null,
    p_tx_number: txNumber,
  });

  if (error) {
    const status = error.code === 'P0002' ? 404 : error.code === '42501' ? 403 : 400;
    const err = new Error(error.message || 'Gagal memproses checkout.');
    err.status = status;
    throw err;
  }

  return {
    idempotent: Boolean(data?.idempotent),
    transaction: data?.transaction,
  };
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

    const userClient = createSupabaseUserClient(req.posAccessToken);
    const outcome = await executeAtomicCheckout(userClient, {
      cashierId: req.posUser.id,
      username: req.posUser.username,
      clientTxId,
      pelanggan,
      metode,
      diskon: rawDiskon,
      bayar: rawBayar,
      items: rawItems,
    });

    const displayChannel = String(req.body?.displayChannel || '').trim();
    notifyDisplayPaymentPaid({
      channel: displayChannel,
      transaction: outcome.transaction,
      source: 'checkout',
    }).catch(() => {});

    return res.status(outcome.idempotent ? 200 : 201).json({
      message: outcome.idempotent ? 'Transaksi sudah tercatat.' : 'Transaksi berhasil disimpan!',
      idempotent: outcome.idempotent,
      id: outcome.transaction.id,
      transaction: outcome.transaction,
    });
  } catch (err) {
    const status = err?.status || 500;
    return res.status(status).json({ message: status < 500 && err?.message ? err.message : 'Gagal memproses pembayaran.' });
  }
}
