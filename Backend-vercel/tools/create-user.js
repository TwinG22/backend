// Membuat akun di PostgreSQL. Pakai:
//   set U_LOGIN=admin@aportil.tl & set U_PW=PasswordKuat & set U_NAME=Nama Lengkap & set U_ROLE=Super Admin & node tools/create-user.js
require('dotenv').config({ path: require('path').join(__dirname, '..', '.env') });
const { Pool } = require('pg'), bcrypt = require('bcryptjs');
const ROLES = ['Pasajeiru', 'Scanner Portu', 'Kasir Loket', 'Admin', 'Super Admin'];
const { U_LOGIN: login, U_PW: pw, U_NAME: name = 'Super Admin', U_ROLE: role = 'Super Admin' } = process.env;
if (!login || !pw || pw.length < 6) { console.error('Isi U_LOGIN dan U_PW (minimal 6 karakter).'); process.exit(1); }
if (!ROLES.includes(role)) { console.error('U_ROLE harus salah satu dari: ' + ROLES.join(', ')); process.exit(1); }
const schema = process.env.DB_SCHEMA || 'aportil';
if (!/^[a-z_][a-z0-9_]*$/i.test(schema)) { console.error('DB_SCHEMA tidak valid.'); process.exit(1); }
const url = process.env.DATABASE_URL || '';
const pool = new Pool({ connectionString: url, ssl: /@(localhost|127\.0\.0\.1)/.test(url) ? false : { rejectUnauthorized: false } });
(async () => {
  const hash = await bcrypt.hash(pw, 12);
  const r = await pool.query(`INSERT INTO ${schema}.users(login,name,pw_hash,role) VALUES($1,$2,$3,$4) RETURNING id`, [login.trim().toLowerCase(), name, hash, role]);
  console.log('Akun dibuat. id =', r.rows[0].id, '| login =', login.trim().toLowerCase(), '| role =', role);
})().catch(e => { console.error('Gagal:', e.message); process.exit(1); }).finally(() => pool.end());
