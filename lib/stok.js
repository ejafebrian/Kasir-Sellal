import { isValidDocId } from './_auth.js';
import { createSupabaseUserClient, formatStockLogRowToApi } from './_supabase.js';

export default async function handler(req, res) {
  try {
    const userClient = createSupabaseUserClient(req.posAccessToken);

    if (req.method === 'GET') {
      const productId = String(req.query?.productId || '').trim();
      if (productId && !isValidDocId(productId)) {
        return res.status(400).json({ message: 'Filter produk tidak valid.' });
      }
      let query = userClient
        .from('stock_logs')
        .select('*')
        .order('created_at_iso', { ascending: false })
        .limit(200);
      if (productId) {
        query = query.eq('product_id', productId);
      }
      const { data, error } = await query;
      if (error) {
        return res.status(500).json({ message: 'Gagal memuat riwayat stok.' });
      }
      return res.json((data || []).map(formatStockLogRowToApi));
    }

    if (req.method === 'POST') {
      const productId = String(req.body?.productId || '').trim();
      const mode = String(req.body?.mode || 'add');
      const amount = Math.round(Number(req.body?.amount));
      const note = String(req.body?.note || '').trim().slice(0, 200);

      if (!isValidDocId(productId)) {
        return res.status(400).json({ message: 'Produk tidak valid.' });
      }
      if (!Number.isInteger(amount) || amount < 0 || amount > 1000000) {
        return res.status(400).json({ message: 'Jumlah stok harus berupa angka bulat >= 0.' });
      }
      if (mode !== 'set' && amount <= 0) {
        return res.status(400).json({ message: 'Jumlah perubahan stok harus lebih dari 0.' });
      }

      const { data, error } = await userClient.rpc('rpc_adjust_stock', {
        p_product_id: productId,
        p_mode: mode,
        p_amount: amount,
        p_note: note,
        p_actor_id: req.posUser.id,
        p_actor_username: req.posUser.username,
      });

      if (error) {
        const status = error.code === 'P0002' ? 404 : error.code === '42501' ? 403 : 400;
        return res.status(status).json({ message: error.message || 'Gagal memperbarui stok.' });
      }

      if (!data?.changed) {
        return res.json({ message: 'Tidak ada perubahan stok.', stok: data?.stok ?? 0 });
      }
      return res.json({
        message: `Stok ${data.productName} berhasil diperbarui menjadi ${data.stok}.`,
        stok: data.stok,
      });
    }

    return res.status(405).json({ message: 'Method tidak diizinkan' });
  } catch (err) {
    const status = err?.status || 500;
    return res.status(status).json({ message: status < 500 && err?.message ? err.message : 'Gagal memperbarui stok.' });
  }
}
