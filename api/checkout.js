import { kvGet, kvSet } from './_redis.js';

export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ message: 'Method salah' });
  const { kasir, pelanggan, total, bayar, kembalian, metode, diskon, items } = req.body;
  let produk = await kvGet('sellal:produk') || [];
  for (let item of items) {
    let p = produk.find(x => x.id == item.id);
    if (!p || p.stok < item.qty) return res.status(400).json({ message: `Stok ${item.nama} tidak cukup!` });
  }
  produk = produk.map(p => {
    let it = items.find(i => i.id == p.id);
    return it ? { ...p, stok: p.stok - it.qty } : p;
  });
  await kvSet('sellal:produk', produk);
  let transaksi = await kvGet('sellal:transaksi') || [];
  const baru = { id: Date.now(), kasir, pelanggan: pelanggan || '-', total, bayar, kembalian, metode, diskon: diskon || 0, items, created_at: new Date().toLocaleString('id-ID', { timeZone: 'Asia/Jakarta' }) };
  transaksi.unshift(baru);
  await kvSet('sellal:transaksi', transaksi);
  res.json({ message: 'Sukses!', id: baru.id });
}
