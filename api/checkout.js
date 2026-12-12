import { Redis } from '@upstash/redis';
const kv = Redis.fromEnv();

export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ message: 'Method salah' });
  const { kasir, pelanggan, total, bayar, kembalian, metode, diskon, items } = req.body;
  let produk = await kv.get('sellal:produk') || [];
  for (let item of items) {
    let p = produk.find(x => x.id == item.id);
    if (!p || p.stok < item.qty) return res.status(400).json({ message: `Stok ${item.nama} tidak cukup!` });
  }
  produk = produk.map(p => {
    let it = items.find(i => i.id == p.id);
    return it ? { ...p, stok: p.stok - it.qty } : p;
  });
  await kv.set('sellal:produk', produk);
  let transaksi = await kv.get('sellal:transaksi') || [];
  const baru = { id: Date.now(), kasir, pelanggan: pelanggan || '-', total, bayar, kembalian, metode, diskon: diskon || 0, items, created_at: new Date().toLocaleString('id-ID', { timeZone: 'Asia/Jakarta' }) };
  transaksi.unshift(baru);
  await kv.set('sellal:transaksi', transaksi);
  res.json({ message: 'Sukses!', id: baru.id });
}
