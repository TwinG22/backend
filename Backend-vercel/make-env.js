// Membuat .env otomatis (PostgreSQL/Supabase). Pakai: node make-env.js [--force]
const fs = require('fs'), path = require('path'), crypto = require('crypto');
const file = path.join(__dirname, '.env');
if (fs.existsSync(file) && !process.argv.includes('--force')) { console.log('.env sudah ada. Pakai --force untuk menimpa.'); process.exit(0); }
const r = () => crypto.randomBytes(32).toString('hex');
fs.writeFileSync(file, `PORT=3000
# Supabase > Project Settings > Database > Connection string (URI). Ganti [PASSWORD] dan host. Password dengan karakter khusus harus di-URL-encode.
DATABASE_URL=postgresql://postgres.ctjznjyrahmhhptixsas:Veatches1922123@aws-0-ap-southeast-1.pooler.supabase.com:5432/postgres
DB_SCHEMA=aportil
JWT_SECRET=efc88902-51b6-4e93-9bce-bca7c1c25f38
IMG_KEY=
DOC_PEPPER=
# CATATAN: IMG_KEY dan DOC_PEPPER permanen. Cadangkan file ini; jika hilang, foto dokumen lama tidak bisa dibuka.
CORS_ORIGINS=http://localhost
# --- E-MAIL via Resend (https://resend.com) ---
RESEND_API_KEY=re_WskhT7Td_3qZiPBtuRsVRsjegpm8cZJyU
MAIL_FROM=koboyotml2.com
# 1 = uji lokal: kode verifikasi hanya tampil di jendela server, e-mail TIDAK dikirim. Ubah ke 0 saat produksi.
MAIL_SIMULATION=1
LOGIN_OTP=0
# --- Kontak (tampil di halaman Kontaktu aplikasi) ---
CONTACT_PHONE=+6287764397826
CONTACT_WHATSAPP=+6287764397826
CONTACT_EMAIL=veatcheslov@gmail.com
CONTACT_ADDRESS=+6287764397826
CONTACT_HOURS=+6287764397826
# --- Retensi data ---
# Foto dokumen (data sensitif) dihapus setelah N hari sejak keberangkatan. Tiket disimpan selamanya (statistik butuh riwayat); isi TICKET_RETENTION_DAYS hanya jika ingin menghapus tiket lama.
# PHOTO_RETENTION_DAYS=3
# TICKET_RETENTION_DAYS=0
# --- Produksi (aktifkan baris ini di server publik, dan MAIL_SIMULATION=0) ---
# NODE_ENV=production
# TRUST_PROXY=1
# QRIS_TEST=0
# BOOKING_CLOSE_MIN=0
# BOARDING_GRACE_MIN=0
`);
console.log('.env dibuat di: ' + file + '\nSekarang buka file itu dan isi DATABASE_URL dengan koneksi Supabase Anda.');