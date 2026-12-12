import { withDbRead } from './_db.js';

function getJakartaDateKey(offsetDays = 0) {
  const d = new Date(Date.now() + offsetDays * 86400000);
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Jakarta',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(d);
}

export default async function handler(req, res) {
  if (req.method !== 'GET') {
    return res.status(405).json({ message: 'Method tidak diizinkan' });
  }
  try {
    const filter = String(req.query?.filter || 'hari');
    const startDate = String(req.query?.startDate || '').trim();
    const endDate = String(req.query?.endDate || '').trim();
    const isAdmin = req.posUser.role === 'Admin';

    const { allTx, allProducts } = await withDbRead((db) => ({
      allTx: isAdmin
        ? db.transactions.slice()
        : db.transactions.filter((t) => t.kasir === req.posUser.username),
      allProducts: isAdmin
        ? db.products.slice()
        : db.products.filter((p) => p.aktif !== false),
    }));

    const todayKey = getJakartaDateKey(0);
    const yesterdayKey = getJakartaDateKey(-1);
    const sevenDaysAgoKey = getJakartaDateKey(-6);
    const monthPrefix = todayKey.slice(0, 7);

    let filtered = allTx;
    if (filter === 'hari') {
      filtered = allTx.filter((r) => r.dateKey === todayKey);
    } else if (filter === 'kemarin') {
      filtered = allTx.filter((r) => r.dateKey === yesterdayKey);
    } else if (filter === '7hari') {
      filtered = allTx.filter((r) => r.dateKey >= sevenDaysAgoKey && r.dateKey <= todayKey);
    } else if (filter === 'bulan') {
      filtered = allTx.filter((r) => String(r.dateKey || '').startsWith(monthPrefix));
    } else if (filter === 'custom') {
      const isoDateRe = /^\d{4}-\d{2}-\d{2}$/;
      if (startDate && endDate) {
        if (!isoDateRe.test(startDate) || !isoDateRe.test(endDate)) {
          return res.status(400).json({ message: 'Format tanggal laporan tidak valid.' });
        }
        if (startDate > endDate) {
          return res.status(400).json({ message: 'Tanggal mulai tidak boleh melebihi tanggal akhir.' });
        }
        filtered = allTx.filter((r) => r.dateKey >= startDate && r.dateKey <= endDate);
      }
    }

    filtered.sort((a, b) => String(b.createdAtIso || '').localeCompare(String(a.createdAtIso || '')));

    let omzet = 0;
    let totalDiskon = 0;
    let totalItem = 0;
    const productStats = new Map();
    const cashierStats = new Map();

    for (const r of filtered) {
      omzet += r.total || 0;
      totalDiskon += r.diskon || 0;
      totalItem += r.totalItem || 0;

      const cKey = r.kasir || '-';
      const cEntry = cashierStats.get(cKey) || { kasir: cKey, transaksi: 0, total: 0, item: 0 };
      cEntry.transaksi += 1;
      cEntry.total += r.total || 0;
      cEntry.item += r.totalItem || 0;
      cashierStats.set(cKey, cEntry);

      for (const it of r.items || []) {
        const pKey = it.id || it.nama;
        const pEntry = productStats.get(pKey) || { id: pKey, nama: it.nama, qty: 0, omzet: 0 };
        pEntry.qty += it.qty || 0;
        pEntry.omzet += it.subtotal || (it.harga || 0) * (it.qty || 0);
        productStats.set(pKey, pEntry);
      }
    }

    const topProducts = Array.from(productStats.values()).sort((a, b) => b.qty - a.qty || b.omzet - a.omzet);
    const byCashier = Array.from(cashierStats.values()).sort((a, b) => b.total - a.total);
    const lowStockProducts = allProducts
      .filter((p) => p.stok <= (p.minStok ?? 5))
      .sort((a, b) => a.stok - b.stok)
      .slice(0, 15);

    return res.json({
      data: filtered,
      omzet,
      totalDiskon,
      jml: filtered.length,
      totalItem,
      topProducts,
      byCashier,
      lowStockProducts,
      todayKey,
    });
  } catch (err) {
    return res.status(err.status || 500).json({ message: err.message || 'Gagal memuat laporan.' });
  }
}
