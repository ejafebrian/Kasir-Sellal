import { createClient } from '@supabase/supabase-js';

let cachedAdmin = null;
let cachedAdminKeySig = '';

export function getSupabaseConfig() {
  const url = String(process.env.SUPABASE_URL || '').trim().replace(/\/+$/, '');
  const anonKey = String(process.env.SUPABASE_ANON_KEY || '').trim();
  const serviceRoleKey = String(process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim();
  return { url, anonKey, serviceRoleKey };
}

export function isSupabaseConfigured() {
  const { url, anonKey, serviceRoleKey } = getSupabaseConfig();
  return Boolean(url && anonKey && serviceRoleKey);
}

function createConfigError(message) {
  const err = new Error(message);
  err.status = 503;
  err.exposePublic = true;
  return err;
}

export function getSupabaseAdmin() {
  const { url, serviceRoleKey } = getSupabaseConfig();
  if (!url || !serviceRoleKey) {
    throw createConfigError('Konfigurasi layanan database server belum tersedia.');
  }
  const sig = `${url}|${serviceRoleKey.slice(-8)}`;
  if (!cachedAdmin || cachedAdminKeySig !== sig) {
    cachedAdmin = createClient(url, serviceRoleKey, {
      auth: {
        persistSession: false,
        autoRefreshToken: false,
        detectSessionInUrl: false,
      },
    });
    cachedAdminKeySig = sig;
  }
  return cachedAdmin;
}

export function createSupabaseAnonClient() {
  const { url, anonKey } = getSupabaseConfig();
  if (!url || !anonKey) {
    throw createConfigError('Konfigurasi koneksi layanan publik belum tersedia.');
  }
  return createClient(url, anonKey, {
    auth: {
      persistSession: false,
      autoRefreshToken: false,
      detectSessionInUrl: false,
    },
  });
}

export function createSupabaseUserClient(accessToken) {
  const { url, anonKey } = getSupabaseConfig();
  if (!url || !anonKey) {
    throw createConfigError('Konfigurasi Supabase publik belum tersedia.');
  }
  return createClient(url, anonKey, {
    auth: {
      persistSession: false,
      autoRefreshToken: false,
      detectSessionInUrl: false,
    },
    global: {
      headers: {
        Authorization: `Bearer ${accessToken}`,
      },
    },
  });
}

export function toInternalAuthEmail(username) {
  const clean = String(username || '').trim().toLowerCase().replace(/[^a-z0-9_-]/g, '');
  return `${clean}@kasir.pos.local`;
}

export async function checkSupabaseSchemaReady() {
  if (!isSupabaseConfigured()) {
    return { ready: false, reason: 'NOT_CONFIGURED' };
  }
  try {
    const admin = getSupabaseAdmin();
    const [{ error: profErr }, { error: setErr }] = await Promise.all([
      admin.from('profiles').select('id').limit(1),
      admin.from('store_settings').select('id').limit(1),
    ]);
    if (profErr || setErr) {
      return {
        ready: false,
        reason: profErr?.code || setErr?.code || 'SCHEMA_NOT_READY',
        message: profErr?.message || setErr?.message || 'Skema tabel Supabase belum dibuat.',
      };
    }
    return { ready: true };
  } catch (err) {
    return {
      ready: false,
      reason: 'CONNECTION_ERROR',
      message: err?.message || 'Gagal memeriksa skema Supabase.',
    };
  }
}

export function formatSettingsRowToApi(row, hasDanaSecret = false) {
  const r = row || {};
  return {
    storeName: r.store_name ?? 'SELLAL',
    slogan: r.slogan ?? 'Fried Chicken & Ayam Geprek',
    ownerName: r.owner_name ?? 'Owner SELLAL',
    address: r.address ?? 'Balapulang, Jawa Tengah',
    phone: r.phone ?? '0812-0000-0000',
    socialMedia: r.social_media ?? '@sellal.balapulang',
    logoAssetId: r.logo_asset_id ?? '',
    paperWidth: r.paper_width === '80mm' ? '80mm' : '58mm',
    showLogo: r.show_logo !== false,
    showAddress: r.show_address !== false,
    showPhone: r.show_phone !== false,
    receiptFooter: r.receipt_footer ?? 'Simpan struk ini sebagai bukti pembayaran yang sah',
    thankYouMessage: r.thank_you_message ?? 'TERIMA KASIH TELAH BERBELANJA',
    additionalInfo: r.additional_info ?? 'Ditunggu kedatangannya kembali!',
    staticQrisCode: r.static_qris_code ?? '',
    qrisSandboxMode: r.qris_sandbox_mode !== false,
    updatedBy: r.updated_by ?? 'system',
    updatedAt: r.updated_at ?? new Date().toISOString(),
    hasDanaWebhookSecret: Boolean(process.env.DANA_WEBHOOK_SECRET || hasDanaSecret),
    danaWebhookConfiguredByServer: Boolean(process.env.DANA_WEBHOOK_SECRET),
  };
}

export function formatProductRowToApi(row) {
  return {
    id: row.id,
    nama: row.nama,
    kategori: row.kategori,
    deskripsi: row.deskripsi || '',
    harga: Number(row.harga) || 0,
    stok: Number(row.stok) || 0,
    minStok: Number(row.min_stok ?? 5),
    imageAssetId: row.image_asset_id || '',
    aktif: row.aktif !== false,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function formatStockLogRowToApi(row) {
  return {
    id: row.id,
    productId: row.product_id || '',
    productName: row.product_name,
    type: row.type,
    delta: Number(row.delta) || 0,
    stockBefore: Number(row.stock_before) || 0,
    stockAfter: Number(row.stock_after) || 0,
    note: row.note || '',
    actorUsername: row.actor_username || '',
    transactionId: row.transaction_id || '',
    createdAtIso: row.created_at_iso,
  };
}

export function formatTransactionRowToApi(row, items = []) {
  return {
    id: row.id,
    txNumber: row.tx_number,
    clientTxId: row.client_tx_id,
    kasir: row.kasir,
    pelanggan: row.pelanggan || '-',
    subtotal: Number(row.subtotal) || 0,
    diskon: Number(row.diskon) || 0,
    total: Number(row.total) || 0,
    bayar: Number(row.bayar) || 0,
    kembalian: Number(row.kembalian) || 0,
    metode: row.metode || 'Tunai',
    paymentProof: row.payment_proof || null,
    items: items.map((it) => ({
      id: it.product_id || it.id || '',
      nama: it.nama,
      kategori: it.kategori || '',
      harga: Number(it.harga) || 0,
      qty: Number(it.qty) || 0,
      subtotal: Number(it.subtotal) || 0,
    })),
    totalItem: Number(row.total_item) || 0,
    dateKey: typeof row.date_key === 'string' ? row.date_key.slice(0, 10) : '',
    createdAtIso: row.created_at_iso,
  };
}

export function formatQrisIntentRowToApi(row) {
  if (!row) return null;
  return {
    id: row.id,
    clientTxId: row.client_tx_id,
    kasir: row.kasir,
    pelanggan: row.pelanggan || '-',
    items: Array.isArray(row.items) ? row.items : [],
    subtotal: Number(row.subtotal) || 0,
    diskon: Number(row.diskon) || 0,
    amount: Number(row.amount) || 0,
    dynamicQris: row.dynamic_qris,
    crc: row.crc || '',
    merchantName: row.merchant_name || '',
    merchantCity: row.merchant_city || '',
    isSandboxTemplate: Boolean(row.is_sandbox_template),
    status: row.status,
    createdAtIso: row.created_at_iso,
    updatedAtIso: row.updated_at_iso,
    paidAtIso: row.paid_at_iso || null,
    transactionId: row.transaction_id || null,
    txNumber: row.tx_number || null,
    danaNotification: row.dana_notification || null,
  };
}

export function formatDanaNotificationRowToApi(row) {
  return {
    id: row.id,
    source: row.source,
    packageName: row.package_name || '',
    amount: Number(row.amount) || 0,
    sender: row.sender || '',
    summaryText: row.summary_text || '',
    status: row.status,
    reason: row.reason || '',
    intentId: row.intent_id || '',
    transactionId: row.transaction_id || '',
    txNumber: row.tx_number || '',
    receivedAtIso: row.received_at_iso,
  };
}
