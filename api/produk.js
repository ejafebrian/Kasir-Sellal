import { Redis } from '@upstash/redis';
const kv = Redis.fromEnv();

const DEFAULT = [
  { id: 1, nama: 'Fried Chicken Original', harga: 12000, stok: 50, kategori: 'Fried Chicken' },
  { id: 2, nama: 'Fried Chicken Spicy', harga: 13000, stok: 50, kategori: 'Fried Chicken' },
  { id: 3, nama: 'Ayam Geprek Original', harga: 15000, stok: 40, kategori: 'Ayam Geprek' },
  { id: 4, nama: 'Ayam Geprek Mozzarella', harga: 20000, stok: 30, kategori: 'Ayam Geprek' },
  { id: 5, nama: 'Ayam Geprek Sambal Korek', harga: 16000, stok: 30, kategori: 'Ayam Geprek' },
  { id: 6, nama: 'Paket Hemat SELLAL (Ayam+Nasi+Es Teh)', harga: 18000, stok: 30, kategori: 'Paket Hemat' },
  { id: 7, nama: 'Nasi Putih', harga: 5000, stok: 100, kategori: 'Pelengkap' },
  { id: 8, nama: 'Es Teh Manis', harga: 5000, stok: 100, kategori: 'Minuman' },
];

export default async function handler(req, res) {
  let produk = await kv.get('sellal:produk');
  if (!produk) { produk = DEFAULT; await kv.set('sellal:produk', produk); }
  if (req.method === 'GET') return res.json(produk);
  if (req.method === 'POST') {
    const { nama, harga, stok, kategori } = req.body;
    const baru = { id: Date.now(), nama, harga: +harga, stok: +stok, kategori };
    produk.push(baru); await kv.set('sellal:produk', produk);
    return res.json(baru);
  }
  if (req.method === 'PUT') {
    const { id, nama, harga, stok, kategori } = req.body;
    produk = produk.map(p => p.id == id ? { ...p, nama, harga: +harga, stok: +stok, kategori } : p);
    await kv.set('sellal:produk', produk); return res.json({ message: 'Diupdate!' });
  }
  if (req.method === 'DELETE') {
    const { id } = req.query;
    produk = produk.filter(p => p.id != id); await kv.set('sellal:produk', produk);
    return res.json({ message: 'Dihapus!' });
  }
  res.status(405).json({ message: 'Method salah' });
}
