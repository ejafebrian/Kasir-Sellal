import { fsList, fsQuery } from './_firebase.js';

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

    // Fetch transactions scoped by role
    let txDocs;
    if (isAdmin) {
      txDocs = await fsList(req.idToken, 'transactions', 300);
    } else {
      txDocs = await fsQuery(req.idToken, {
        from: [{ collectionId: 'transactions' }],
        where: {
          fieldFilter: {
            field: { fieldPath: 'kasirUid' },
            op: 'EQUAL',
            value: { stringValue: req.firebaseUser.uid },
          },
        },
        limit: 300,
      });
    }

    let allTx = txDocs.map((d) => ({ id: d.id, ...d.data }));
    if (!isAdmin) {
      allTx = allTx.filter((t) => t.kasir === req.posUser.username);
    }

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
    } else if (filter === 'custom' && startDate && endDate) {
      filtered = allTx.filter((r) => r.dateKey >= startDate && r.dateKey <= endDate);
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

    // Fetch low stock products
    let productDocs;
    if (isAdmin) {
      productDocs = await fsList(req.idToken, 'products', 300);
    } else {
      productDocs = await fsQuery(req.idToken, {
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
    }

    const lowStockProducts = productDocs
      .map((d) => d.data)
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
    console.error('Laporan API error:', err);
    return res.status(err.status || 500).json({ message: err.message || 'Gagal memuat laporan.' });
  }
}
