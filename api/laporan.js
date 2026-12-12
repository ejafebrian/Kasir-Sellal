import { kvGet } from './_redis.js';

export default async function handler(req, res) {
  const { filter } = req.query;
  let data = await kvGet('sellal:transaksi') || [];
  if (filter === 'hari') {
    const today = new Date().toLocaleDateString('id-ID', { timeZone: 'Asia/Jakarta' });
    data = data.filter(r => r.created_at.includes(today));
  }
  const omzet = data.reduce((a, r) => a + (r.total || 0), 0);
  const totalItem = data.reduce((a, r) => a + (r.items?.reduce((x, y) => x + y.qty, 0) || 0), 0);
  res.json({ data, omzet, jml: data.length, totalItem });
                                }
