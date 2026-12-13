# Security Summary

Audit keamanan dan kode menyeluruh telah diselesaikan untuk seluruh modul server (`server.js`, `api/index.js`, `lib/*.js`) serta aset klien (`public/index.html`, `public/sw.js`, `public/js/*.js`) dan konfigurasi paket (`package.json`, `eslint.config.mjs`, `.env.example`).

## Temuan Audit & Perbaikan yang Diterapkan

1. **Penghapusan Kredensial Bawaan & Alur Klaim Admin Pertama**
   - Kredensial bawaan (`admin123` / `kasir123`) dihapus dari `lib/_db.js`. Akun Admin awal dibuat melalui `POS_ADMIN_PASSWORD` di environment server atau melalui endpoint `POST /api/setup-admin` yang terkunci permanen (`409 Conflict`) segera setelah satu akun Admin terdaftar.
   - Login murni menggunakan **Username + Password** (`scrypt` + perbandingan `crypto.timingSafeEqual`) tanpa ketergantungan Firebase maupun petunjuk kredensial pada antarmuka klien.

2. **Sesi Permanen Berbasis Database Tanpa Auto-Logout**
   - Token sesi acak 256-bit (`lib/_auth.js`) di-hash dengan `SHA-256` sebelum disimpan di `db.sessions`, menggantikan token HMAC dengan rahasia fallback sementara di memori.
   - Tidak ada batas waktu kedaluwarsa otomatis pada sisi server, dan cookie `pos_session` diatur dengan atribut `HttpOnly`, masa berlaku 10 tahun (`Max-Age=315360000`), `SameSite=None; Secure; Partitioned` pada koneksi HTTPS (dan `SameSite=Lax` pada HTTP lokal), serta `public/sw.js` tidak lagi memicu `skipWaiting()` maupun reload paksa selama sesi aktif. Sesi hanya berakhir saat pengguna menekan tombol **Logout** atau saat Admin menonaktifkan akun terkait.

3. **Keamanan Endpoint Pembayaran QRIS Dinamis EMVCo & Pembaca Notifikasi DANA**
   - Konversi QRIS statis ke dinamis (`lib/qris.js`) memvalidasi struktur TLV EMVCo (`Tag 00=01`) serta mengecek/menghitung ulang `Tag 63` menggunakan **CRC-16/CCITT-FALSE** (`0x1021`, init `0xFFFF`). Nilai tagihan `Tag 54` dihitung murni dari harga produk dan diskon di database server (`computeVerifiedCartTotals`), sehingga mencegah manipulasi nominal dari sisi klien.
   - Endpoint penerima notifikasi DANA (`POST /api/qris/dana-webhook`) wajib diautentikasi dengan header `X-Webhook-Secret` / `Authorization: Bearer` yang diverifikasi menggunakan `crypto.timingSafeEqual` terhadap `DANA_WEBHOOK_SECRET` atau hash `SHA-256` token webhook toko (hash tidak pernah dikirim ke klien pada `/api/settings`).
   - Penyelesaian transaksi akibat notifikasi DANA masuk bersifat atomik dan idempoten (`clientTxId`), mengabaikan notifikasi transfer keluar/gagal, serta mencegah pemotongan stok ganda jika notifikasi masuk lebih dari satu kali.

4. **Kontrol Akses (RBAC), Proteksi CSRF, & Ketergantungan Paket**
   - Seluruh endpoint produk/stok/pengaturan/manajemen akun memverifikasi sesi (`requirePosAuth`) dan hak akses peran (`requirePosAdmin`), serta memeriksa header `X-Requested-With` atau kesesuaian `Origin`/`Host` untuk mutasi berbasis cookie.
   - Dependensi tidak terpakai (`firebase-admin`, `@firebase/eslint-plugin-security-rules`, `redis`) beserta sisa file Firebase dihapus. Pemeriksaan `bun audit` terhadap seluruh paket aktif melaporkan **0 kerentanan**.
   - Validasi penyampaian DOM di `public/js/*.js` menggunakan `textContent` dan sanitasi `safeImageDataUrl`, menghindari injeksi HTML mentah dari input pengguna maupun notifikasi eksternal.

## PoC Verification

Verifikasi otomatis end-to-end dijalankan terhadap instance Express `server.js` pada lingkungan terisolasi beserta pengecekan langsung pada port `3000`:

1. **Kontrol Akses & Setup Admin Pertama**:
   - `GET /api/produk` dan `GET /api/users` tanpa sesi mengembalikan `401 Unauthorized`.
   - `POST /api/setup-admin` berhasil mendaftarkan Admin pertama (`201 Created`) dengan cookie `pos_session` (`HttpOnly`, `Max-Age=315360000`), dan pemanggilan kedua ke `POST /api/setup-admin` ditolak dengan `409 Conflict`.
   - `GET /api/session` mengonfirmasi sesi bertahan (`authenticated: true`), dan `POST /api/logout` mencabut hash sesi sehingga permintaan berikutnya mengembalikan `authenticated: false`.
2. **Pemisahan Peran Kasir & Proteksi CSRF**:
   - Akun peran `Kasir` menerima `403 Forbidden` pada `GET /api/users`, `GET /api/stok`, `PUT /api/settings`, dan `POST /api/qris/webhook-token`.
   - Permintaan mutasi `POST /api/checkout` menggunakan cookie saja tanpa `X-Requested-With` maupun `Origin` ditolak dengan `403 Forbidden`.
3. **Konversi QRIS EMVCo & Verifikasi CRC-16**:
   - `POST /api/qris/sandbox-convert` mengubah QRIS statis (`010211`) dengan nominal `37500` menjadi string dinamis (`010212` + `540537500`) dengan checksum `Tag 63` valid sesuai kalkulasi CRC-16/CCITT-FALSE independen serta menghasilkan gambar QR PNG lokal.
   - String QRIS statis dengan checksum CRC-16 yang dimanipulasi ditolak (`400 Bad Request`).
4. **Webhook Notifikasi DANA & Idempotensi Stok**:
   - Permintaan ke `POST /api/qris/dana-webhook` tanpa secret atau dengan secret salah ditolak (`503`/`401`).
   - Notifikasi keluar (`Kirim uang Rp 24.000 ke Ani berhasil`) diabaikan (`ignored: true`).
   - Notifikasi masuk valid (`DANA Bisnis: Pembayaran QRIS sebesar Rp 24.000 telah diterima di akun DANA`) mencocokkan tagihan pending Rp 24.000, membuat nomor transaksi `TRX-...`, mengurangi stok `prod_1` tepat 2 unit, dan webhook duplikat tidak melakukan pemotongan stok ulang.
5. **Pemeriksaan Build, Lint, & Kerentanan**:
   - `npm run build` (`node -c server.js`) & pengecekan sintaks semua file JS: lolos tanpa error.
   - `npm run lint` (`eslint .`): lolos dengan 0 error.
   - `bun audit`: `No vulnerabilities found (checked 173 packages)`.
