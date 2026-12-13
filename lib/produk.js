import crypto from 'crypto';
import { isValidDocId } from './_auth.js';
import { createSupabaseUserClient, formatProductRowToApi } from './_supabase.js';

async function resolveCategoryId(userClient, categoryName) {
  const { data: upserted, error } = await userClient
    .from('categories')
    .upsert({ name: categoryName }, { onConflict: 'name' })
    .select('id')
    .single();
  if (!error && upserted?.id) return upserted.id;
  const { data: found } = await userClient
    .from('categories')
    .select('id')
    .eq('name', categoryName)
    .maybeSingle();
  return found?.id || null;
}

export default async function handler(req, res) {
  try {
    const userClient = createSupabaseUserClient(req.posAccessToken);

    if (req.method === 'GET') {
      const activeOnly = req.query.activeOnly === '1' || req.posUser.role !== 'Admin';
      let query = userClient
        .from('products')
        .select('*')
        .order('kategori', { ascending: true })
        .order('nama', { ascending: true });
      if (activeOnly) {
        query = query.eq('aktif', true);
      }
      const { data, error } = await query;
      if (error) {
        return res.status(500).json({ message: 'Gagal memuat data produk.' });
      }
      return res.json((data || []).map(formatProductRowToApi));
    }

    if (req.posUser.role !== 'Admin') {
      return res.status(403).json({ message: 'Akses ditolak. Hanya Admin yang dapat mengubah produk.' });
    }

    if (req.method === 'POST') {
      const nama = String(req.body?.nama || '').trim();
      const kategori = String(req.body?.kategori || 'Fried Chicken').trim();
      const deskripsi = String(req.body?.deskripsi || '').trim().slice(0, 300);
      const harga = Math.round(Number(req.body?.harga));
      const stok = Math.round(Number(req.body?.stok ?? 0));
      const minStok = Math.round(Number(req.body?.minStok ?? 5));
      const imageAssetId = String(req.body?.imageAssetId || '').trim();
      const aktif = req.body?.aktif !== false;

      if (!nama || nama.length > 120) {
        return res.status(400).json({ message: 'Nama produk wajib diisi (maks 120 karakter).' });
      }
      if (!kategori || kategori.length > 60) {
        return res.status(400).json({ message: 'Kategori produk wajib diisi.' });
      }
      if (!Number.isInteger(harga) || harga < 0 || harga > 100000000) {
        return res.status(400).json({ message: 'Harga produk tidak valid.' });
      }
      if (!Number.isInteger(stok) || stok < 0 || stok > 1000000) {
        return res.status(400).json({ message: 'Stok awal tidak boleh negatif.' });
      }
      if (!Number.isInteger(minStok) || minStok < 0 || minStok > 100000) {
        return res.status(400).json({ message: 'Batas minimum stok tidak valid.' });
      }
      if (imageAssetId && !isValidDocId(imageAssetId)) {
        return res.status(400).json({ message: 'ID gambar tidak valid.' });
      }

      const categoryId = await resolveCategoryId(userClient, kategori);
      const id = `prod_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
      const logId = `log_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
      const nowIso = new Date().toISOString();

      const { data: inserted, error: insErr } = await userClient
        .from('products')
        .insert({
          id,
          nama,
          category_id: categoryId,
          kategori,
          deskripsi,
          harga,
          stok,
          min_stok: minStok,
          image_asset_id: imageAssetId,
          aktif,
          created_at: nowIso,
          updated_at: nowIso,
        })
        .select('*')
        .single();
      if (insErr) {
        return res.status(400).json({ message: insErr.message || 'Gagal menambah produk.' });
      }

      await userClient.from('stock_logs').insert({
        id: logId,
        product_id: id,
        product_name: nama,
        type: 'initial',
        delta: stok,
        stock_before: 0,
        stock_after: stok,
        note: 'Produk baru ditambahkan',
        actor_id: req.posUser.id,
        actor_username: req.posUser.username,
        transaction_id: null,
        created_at_iso: nowIso,
      });

      return res.status(201).json(formatProductRowToApi(inserted));
    }

    if (req.method === 'PUT') {
      const id = String(req.body?.id || '').trim();
      if (!isValidDocId(id)) {
        return res.status(400).json({ message: 'ID produk tidak valid.' });
      }

      const { data: cur, error: findErr } = await userClient
        .from('products')
        .select('*')
        .eq('id', id)
        .maybeSingle();
      if (findErr) {
        return res.status(500).json({ message: 'Gagal membaca produk.' });
      }
      if (!cur) {
        return res.status(404).json({ message: 'Produk tidak ditemukan.' });
      }

      const nama = req.body?.nama !== undefined ? String(req.body.nama).trim() : cur.nama;
      const kategori = req.body?.kategori !== undefined ? String(req.body.kategori).trim() : cur.kategori;
      const deskripsi = req.body?.deskripsi !== undefined ? String(req.body.deskripsi).trim().slice(0, 300) : (cur.deskripsi || '');
      const harga = req.body?.harga !== undefined ? Math.round(Number(req.body.harga)) : cur.harga;
      const stok = req.body?.stok !== undefined ? Math.round(Number(req.body.stok)) : cur.stok;
      const minStok = req.body?.minStok !== undefined ? Math.round(Number(req.body.minStok)) : (cur.min_stok ?? 5);
      const imageAssetId = req.body?.imageAssetId !== undefined ? String(req.body.imageAssetId).trim() : (cur.image_asset_id || '');
      const aktif = req.body?.aktif !== undefined ? Boolean(req.body.aktif) : Boolean(cur.aktif);

      if (!nama || nama.length > 120) {
        return res.status(400).json({ message: 'Nama produk wajib diisi (maks 120 karakter).' });
      }
      if (!kategori || kategori.length > 60) {
        return res.status(400).json({ message: 'Kategori produk wajib diisi (maks 60 karakter).' });
      }
      if (!Number.isInteger(harga) || harga < 0 || harga > 100000000) {
        return res.status(400).json({ message: 'Harga jual tidak valid.' });
      }
      if (!Number.isInteger(stok) || stok < 0 || stok > 1000000) {
        return res.status(400).json({ message: 'Stok tidak boleh kurang dari 0.' });
      }
      if (!Number.isInteger(minStok) || minStok < 0 || minStok > 100000) {
        return res.status(400).json({ message: 'Batas minimum stok tidak valid.' });
      }
      if (imageAssetId && !isValidDocId(imageAssetId)) {
        return res.status(400).json({ message: 'ID gambar tidak valid.' });
      }

      const categoryId = kategori !== cur.kategori ? await resolveCategoryId(userClient, kategori) : cur.category_id;
      const nowIso = new Date().toISOString();
      const prevStok = Number(cur.stok) || 0;

      const { error: updErr } = await userClient
        .from('products')
        .update({
          nama,
          category_id: categoryId,
          kategori,
          deskripsi,
          harga,
          stok,
          min_stok: minStok,
          image_asset_id: imageAssetId,
          aktif,
          updated_at: nowIso,
        })
        .eq('id', id);
      if (updErr) {
        return res.status(400).json({ message: updErr.message || 'Gagal memperbarui produk.' });
      }

      if (stok !== prevStok) {
        const delta = stok - prevStok;
        await userClient.from('stock_logs').insert({
          id: `log_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`,
          product_id: id,
          product_name: nama,
          type: delta > 0 ? 'restock' : 'adjustment',
          delta,
          stock_before: prevStok,
          stock_after: stok,
          note: 'Perubahan stok dari form edit produk',
          actor_id: req.posUser.id,
          actor_username: req.posUser.username,
          transaction_id: null,
          created_at_iso: nowIso,
        });
      }

      return res.json({ message: 'Produk berhasil diperbarui.' });
    }

    if (req.method === 'DELETE') {
      const id = String(req.query?.id || '').trim();
      if (!isValidDocId(id)) {
        return res.status(400).json({ message: 'ID produk tidak valid.' });
      }

      const { data: deleted, error: delErr } = await userClient
        .from('products')
        .delete()
        .eq('id', id)
        .select('id')
        .maybeSingle();
      if (delErr) {
        return res.status(400).json({ message: delErr.message || 'Gagal menghapus produk.' });
      }
      if (!deleted) {
        return res.status(404).json({ message: 'Produk tidak ditemukan.' });
      }

      return res.json({ message: 'Produk berhasil dihapus.' });
    }

    return res.status(405).json({ message: 'Method tidak diizinkan' });
  } catch (err) {
    const status = err?.status || 500;
    return res.status(status).json({ message: status < 500 && err?.message ? err.message : 'Gagal memproses data produk.' });
  }
}
