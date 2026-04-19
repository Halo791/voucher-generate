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

## Catatan produksi
- Saat ini dashboard admin belum memakai login.
- Untuk penggunaan publik, tambahkan autentikasi admin.
- Bisa ditambah rate limit, audit log, dan multi-campaign.
