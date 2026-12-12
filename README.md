# 🍗 SELLAL - Fried Chicken & Ayam Geprek | Kasir PRO

Aplikasi kasir fullstack untuk SELLAL - Fried Chicken & Ayam Geprek, Balapulang.

**Live Demo:** https://sellal-kasir.vercel.app

## Fitur
- Login Admin & Kasir
- Kasir: Keranjang, Diskon, Tunai / QRIS / Transfer, Kembalian, Cetak Struk
- Produk: Tambah, Edit, Hapus, Stok Otomatis Berkurang
- Laporan: Harian / Terbaru / Semua, Omzet, Export CSV
- Database: Vercel KV (Redis) - Permanen & Cepat
- Branding SELLAL Merah-Kuning + Logo

## Login Demo
- Admin: `admin` / `admin123`
- Kasir: `kasir` / `kasir123`

## Deploy
1. Push repo ini ke GitHub
2. Import di Vercel.com
3. Buat Database KV di Vercel Storage -> Connect ke project ini
4. Redeploy

## Tech
Frontend: HTML/CSS/JS (public/index.html)
Backend: Vercel Serverless Functions (api/*.js)
Database: Vercel KV
