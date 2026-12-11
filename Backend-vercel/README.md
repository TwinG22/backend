# APORTIL API (Express + PostgreSQL/Supabase) — tanpa tampilan web

Backend ini hanya API untuk aplikasi HP (`../mobile`). Tidak ada halaman web yang dilayani; membuka `/` hanya menampilkan JSON status.

## Langkah
1. Supabase > SQL Editor: jalankan `aportil_supabase_v2.sql` (skema `aportil`; file ini milik Anda, tidak ada di paket ini).
2. `node make-env.js` lalu isi `DATABASE_URL` di `.env` (connection string Supabase). Jangan pernah membagikan isi `.env`.
3. Buat akun Super Admin pertama (Windows):
   `set U_LOGIN=admin@aportil.tl` / `set U_PW=PasswordKuat` / `set U_NAME=Nama Lengkap` / `set U_ROLE=Super Admin` lalu `node tools\create-user.js`
4. Jalankan: klik `START.bat` (atau `npm install` lalu `node server.js`). Berhenti: `STOP.bat`.
5. Tes dari HP: buka `http://IP-KOMPUTER:3000/api/health` di browser HP, harus muncul `{"ok":true,...}`.
6. Isi `EXPO_PUBLIC_API_URL` di `mobile/.env` dengan alamat itu.

## Catatan
- HTTPS self-signed sekarang opsional (`HTTPS=1`); aplikasi HP tidak membutuhkannya. Untuk produksi pakai domain HTTPS di belakang Caddy/Nginx (`TRUST_PROXY=1`, `NODE_ENV=production`, `MAIL_SIMULATION=0`).
- Folder `lang/` berisi data OCR `eng` dan `por` (diunduh dari tessdata_fast). File `por.traineddata` lama berukuran 0 byte dan akan merusak OCR; jangan dipakai.
- `IMG_KEY` dan `DOC_PEPPER` permanen: cadangkan `.env`.
- Ganti semua kunci yang pernah dikirim lewat chat (service role Supabase, password DB, Resend, JWT_SECRET).
