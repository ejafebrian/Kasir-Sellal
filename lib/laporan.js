import {
  createSupabaseUserClient,
  formatProductRowToApi,
  formatSettingsRowToApi,
  formatTransactionRowToApi,
} from './_supabase.js';

export function getJakartaDateKey(offsetDays = 0) {
  const d = new Date(Date.now() + offsetDays * 86400000);
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Jakarta',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(d);
}

const FILTER_LABELS = {
  hari: 'Hari Ini',
  kemarin: 'Kemarin',
  '7hari': '7 Hari Terakhir',
  bulan: 'Bulan Ini',
  semua: 'Semua Transaksi',
};

export async function buildLaporanData({
  posUser,
  accessToken,
  filter = 'hari',
  startDate = '',
  endDate = '',
}) {
  const isAdmin = posUser.role === 'Admin';
  const userClient = createSupabaseUserClient(accessToken);

  const todayKey = getJakartaDateKey(0);
  const yesterdayKey = getJakartaDateKey(-1);
  const sevenDaysAgoKey = getJakartaDateKey(-6);
  const monthPrefix = todayKey.slice(0, 7);

  let periodLabel = FILTER_LABELS[filter] || 'Hari Ini';
  let txQuery = userClient
    .from('transactions')
    .select('*, transaction_items(*)')
    .order('created_at_iso', { ascending: false });

  if (!isAdmin && posUser.id) {
    txQuery = txQuery.eq('cashier_id', posUser.id);
  }

  if (filter === 'hari') {
    txQuery = txQuery.eq('date_key', todayKey);
    periodLabel = `Hari Ini (${todayKey})`;
  } else if (filter === 'kemarin') {
    txQuery = txQuery.eq('date_key', yesterdayKey);
    periodLabel = `Kemarin (${yesterdayKey})`;
  } else if (filter === '7hari') {
    txQuery = txQuery.gte('date_key', sevenDaysAgoKey).lte('date_key', todayKey);
    periodLabel = `7 Hari Terakhir (${sevenDaysAgoKey} s/d ${todayKey})`;
  } else if (filter === 'bulan') {
    const monthStart = `${monthPrefix}-01`;
    txQuery = txQuery.gte('date_key', monthStart).lte('date_key', todayKey);
    periodLabel = `Bulan Ini (${monthPrefix})`;
  } else if (filter === 'custom') {
    const isoDateRe = /^\d{4}-\d{2}-\d{2}$/;
    if (startDate && endDate) {
      if (!isoDateRe.test(startDate) || !isoDateRe.test(endDate)) {
        const err = new Error('Format tanggal laporan tidak valid.');
        err.status = 400;
        throw err;
      }
      if (startDate > endDate) {
        const err = new Error('Tanggal mulai tidak boleh melebihi tanggal akhir.');
        err.status = 400;
        throw err;
      }
      txQuery = txQuery.gte('date_key', startDate).lte('date_key', endDate);
      periodLabel = `${startDate} s/d ${endDate}`;
    } else {
      periodLabel = 'Rentang Tanggal Khusus';
    }
  } else if (filter === 'semua') {
    periodLabel = 'Semua Transaksi';
  }

  let prodQuery = userClient.from('products').select('*');
  if (!isAdmin) {
    prodQuery = prodQuery.eq('aktif', true);
  }

  const [
    { data: txRows, error: txErr },
    { data: prodRows, error: prodErr },
    { data: setRow },
  ] = await Promise.all([
    txQuery,
    prodQuery,
    userClient.from('store_settings').select('*').eq('id', 1).maybeSingle(),
  ]);

  if (txErr) {
    const err = new Error('Gagal memuat data transaksi laporan.');
    err.status = 500;
    throw err;
  }
  if (prodErr) {
    const err = new Error('Gagal memuat data produk laporan.');
    err.status = 500;
    throw err;
  }

  const filtered = (txRows || []).map((row) =>
    formatTransactionRowToApi(row, row.transaction_items || [])
  );
  const allProducts = (prodRows || []).map(formatProductRowToApi);
  const storeSettings = formatSettingsRowToApi(setRow, false);

  let omzet = 0;
  let totalDiskon = 0;
  let totalItem = 0;
  const productStats = new Map();
  const cashierStats = new Map();
  const methodStats = new Map();

  for (const r of filtered) {
    omzet += r.total || 0;
    totalDiskon += r.diskon || 0;
    totalItem += r.totalItem || 0;

    const mKey = r.metode || 'Tunai';
    const mEntry = methodStats.get(mKey) || { metode: mKey, transaksi: 0, total: 0 };
    mEntry.transaksi += 1;
    mEntry.total += r.total || 0;
    methodStats.set(mKey, mEntry);

    if (isAdmin) {
      const cKey = r.kasir || '-';
      const cEntry = cashierStats.get(cKey) || { kasir: cKey, transaksi: 0, total: 0, item: 0 };
      cEntry.transaksi += 1;
      cEntry.total += r.total || 0;
      cEntry.item += r.totalItem || 0;
      cashierStats.set(cKey, cEntry);
    }

    for (const it of r.items || []) {
      const pKey = it.id || it.nama;
      const pEntry = productStats.get(pKey) || { id: pKey, nama: it.nama, qty: 0, omzet: 0 };
      pEntry.qty += it.qty || 0;
      pEntry.omzet += it.subtotal || (it.harga || 0) * (it.qty || 0);
      productStats.set(pKey, pEntry);
    }
  }

  const topProducts = Array.from(productStats.values()).sort((a, b) => b.qty - a.qty || b.omzet - a.omzet);
  const byCashier = isAdmin
    ? Array.from(cashierStats.values()).sort((a, b) => b.total - a.total)
    : [];
  const byMethod = Array.from(methodStats.values()).sort((a, b) => b.total - a.total);
  const lowStockProducts = isAdmin
    ? allProducts
        .filter((p) => p.stok <= (p.minStok ?? 5))
        .sort((a, b) => a.stok - b.stok)
        .slice(0, 15)
    : [];

  return {
    role: posUser.role,
    isAdmin,
    periodLabel,
    data: filtered,
    omzet,
    totalDiskon,
    jml: filtered.length,
    avgOrder: filtered.length > 0 ? Math.round(omzet / filtered.length) : 0,
    totalItem,
    topProducts,
    byCashier,
    byMethod,
    lowStockProducts,
    todayKey,
    storeSettings,
  };
}

export default async function handler(req, res) {
  if (req.method !== 'GET') {
    return res.status(405).json({ message: 'Method tidak diizinkan' });
  }
  try {
    const filter = String(req.query?.filter || 'hari');
    const startDate = String(req.query?.startDate || '').trim();
    const endDate = String(req.query?.endDate || '').trim();

    const report = await buildLaporanData({
      posUser: req.posUser,
      accessToken: req.posAccessToken,
      filter,
      startDate,
      endDate,
    });

    const { storeSettings: _omitSettings, ...publicReport } = report;
    return res.json(publicReport);
  } catch (err) {
    const status = err?.status || 500;
    return res.status(status).json({ message: status < 500 && err?.message ? err.message : 'Gagal memuat laporan.' });
  }
}
