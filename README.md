# Voucher Online App

Sistem voucher full online dengan dua peran utama:
- **Admin**: generate voucher unik, lihat status claim, export CSV/PDF, tampilkan QR
- **User**: claim voucher via kode atau scan QR

Ketika user melakukan claim, backend akan menyimpan data ke **PostgreSQL** dan dashboard admin akan ikut berubah otomatis lewat **Server-Sent Events (SSE)**.

## Fitur
- Generate voucher unik massal
- Claim voucher sekali pakai
- Validasi status voucher (tersedia / claimed / expired)
- QR voucher mengarah ke halaman claim user
- Dashboard admin realtime
- Export laporan CSV dan PDF

## Struktur

```bash
voucher-online-app/
├── package.json
├── .env.example
├── public/
│   ├── index.html
│   ├── admin.html
│   ├── user.html
│   └── styles.css
├── sql/
│   └── schema.sql
└── src/
    └── server.js
```

## Cara menjalankan lokal

1. Install dependency
   ```bash
   npm install
   ```

2. Buat file `.env`
   ```bash
   cp .env.example .env
   ```

3. Isi `.env`
   ```env
   PORT=3000
   DATABASE_URL=postgresql://USER:PASSWORD@HOST/DB?sslmode=require
   APP_BASE_URL=http://localhost:3000
   ```

4. Jalankan aplikasi
   ```bash
   npm run dev
   ```

5. Buka di browser
   - `http://localhost:3000/admin.html`
   - `http://localhost:3000/user.html`

## Deploy ke hosting Node.js

Aplikasi ini cocok untuk platform seperti Render, Railway, atau VPS biasa.

Environment variable minimum:
- `DATABASE_URL`
- `PORT`
- `APP_BASE_URL` → isi dengan domain aplikasi, mis. `https://voucher.domainanda.com`

## Deploy ke Netlify

Repository ini sudah disiapkan untuk Netlify:
- folder `public/` dipakai sebagai static site
- API berada di `netlify/functions/api.js`
- route `/api/*` diarahkan otomatis ke Netlify Functions lewat `netlify.toml`

Langkah deploy:
1. Hubungkan repo ke Netlify
2. Set build settings:
   - `Build command`: kosongkan
   - `Publish directory`: `public`
   - `Functions directory`: `netlify/functions`
3. Tambahkan environment variable:
   - `DATABASE_URL`
   - `APP_BASE_URL` opsional, jika ingin claim URL selalu mengarah ke domain tertentu

Catatan Netlify:
- Fitur realtime SSE di dashboard admin akan otomatis fallback ke polling setiap 15 detik jika environment hosting tidak mendukung stream panjang.
- Karena frontend memakai path `/api/...`, tidak perlu ganti URL di HTML saat pindah hosting.

## Catatan produksi
- Saat ini dashboard admin belum memakai login.
- Untuk penggunaan publik, tambahkan autentikasi admin.
- Bisa ditambah rate limit, audit log, dan multi-campaign.
