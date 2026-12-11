// APORTIL — backend (Express + PostgreSQL/Supabase). Versaun kompletu: auth + verifikasaun e-mail + OTP, identidade OCR,
// ró, billete (família), kasir, scanner, estatístika, audit.
require('dotenv').config({ path: require('path').join(__dirname, '.env') });
const express = require('express'), helmet = require('helmet'), rateLimit = require('express-rate-limit');
const multer = require('multer'), sharp = require('sharp'), bcrypt = require('bcryptjs'), jwt = require('jsonwebtoken');
const { Pool, types } = require('pg'), crypto = require('crypto'), fs = require('fs'), path = require('path');
const { createWorker } = require('tesseract.js');
const { decide, norm } = require('./ocr-rules');

for (const k of ['DATABASE_URL', 'JWT_SECRET', 'IMG_KEY']) if (!process.env[k]) throw new Error(k + ' la iha iha .env (hala\'o: node make-env.js)');

/* ---------- database (PostgreSQL / Supabase) ---------- */
types.setTypeParser(20, v => Number(v));      // BIGINT / COUNT(*) -> number (la string)
types.setTypeParser(1082, v => v);            // DATE -> 'YYYY-MM-DD' (la Date object)
const SCHEMA = process.env.DB_SCHEMA || 'aportil';
if (!/^[a-z_][a-z0-9_]*$/i.test(SCHEMA)) throw new Error('DB_SCHEMA la loos.');
const isLocalDb = /@(localhost|127\.0\.0\.1)/.test(process.env.DATABASE_URL);
const pool = new Pool({ connectionString: process.env.DATABASE_URL, ssl: isLocalDb ? false : { rejectUnauthorized: false }, max: 10 });
pool.on('connect', c => { c.query(`SET search_path TO ${SCHEMA}`).catch(e => console.error('search_path erru:', e.message)); });
pool.on('error', e => console.error('DB pool erru:', e.message));
/** "?" -> $1,$2,... (atu kódigu query sei uza estilu MySQL) */
const toPg = sql => { let i = 0; return sql.replace(/\?/g, () => '$' + (++i)); };
/** SELECT -> array rows. INSERT/UPDATE/DELETE -> { affectedRows, insertId (husi RETURNING id), rows } */
const wrap = r => (r.command === 'SELECT' ? r.rows : { affectedRows: r.rowCount, insertId: r.rows[0]?.id, rows: r.rows });
const q = async (sql, p = []) => wrap(await pool.query(toPg(sql), p));
/** Transasaun: fn(cq) -> COMMIT se OK, ROLLBACK se erru. */
async function tx(fn) {
  const c = await pool.connect();
  const cq = async (sql, p = []) => wrap(await c.query(toPg(sql), p));
  try { await c.query('BEGIN'); const r = await fn(cq); await c.query('COMMIT'); return r; }
  catch (e) { await c.query('ROLLBACK').catch(() => {}); throw e; }
  finally { c.release(); }
}

const PROD = process.env.NODE_ENV === 'production';
if (PROD && (process.env.JWT_SECRET.length < 32 || /ganti|change|secret|password/i.test(process.env.JWT_SECRET))) throw new Error('JWT_SECRET fraku liu ba produksaun (minimu 32 karakter random).');
if (PROD && (process.env.MAIL_SIMULATION === '1' || !process.env.RESEND_API_KEY)) console.warn('\n!!! PERIGU: MAIL_SIMULATION=1 iha produksaun — kódigu verifikasaun la haruka ba e-mail. Isi RESEND_API_KEY no troka MAIL_SIMULATION=0 !!!\n');
const KEY = Buffer.from(process.env.IMG_KEY.trim(), 'hex');
if (KEY.length !== 32) throw new Error('IMG_KEY harus 64 karakter hex.');

const DIR = path.join(__dirname, 'private_uploads');
fs.mkdirSync(DIR, { recursive: true });

/* ---------- util ---------- */
const J = v => { if (typeof v !== 'string') return v; try { return JSON.parse(v); } catch { return v; } };   // JSONB husi pg tama ona hanesan objetu; J() de'it atu seguru
const DILI_OFFSET = 9 * 3600e3;                                                                              // Timor-Leste = UTC+9
const dili = () => new Date(Date.now() + DILI_OFFSET);
const today = () => dili().toISOString().slice(0, 10);
const nowMin = () => { const d = dili(); return d.getUTCHours() * 60 + d.getUTCMinutes(); };
const hm = s => { const m = /^(\d{1,2}):(\d{2})/.exec(String(s || '')); return m ? +m[1] * 60 + +m[2] : NaN; };
const envInt = (k, d) => { const v = process.env[k]; return v === undefined || v === '' ? d : (parseInt(v, 10) || 0); };
const PLACES = ['Dili', 'Oecusse', 'Ataúro'];
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const str = (v, n) => String(v ?? '').trim().slice(0, n);
/** Naran kompletu = paling uitoan pallavra rua, kada ida iha letra 2+ (naran + apelidu). */
const fullName = v => String(v || '').trim().split(/\s+/).filter(w => w.replace(/[^\p{L}]/gu, '').length >= 2).length >= 2;
const NAME_ERR = 'Naran tenke kompletu (naran no apelidu).';

const audit = (uid, action, detail) => q('INSERT INTO audit_log(user_id,action,detail) VALUES(?,?,?)', [uid || null, action, JSON.stringify(detail || {})]).catch(() => {});
const B = rows => rows.map(r => ({ ...r, pax: J(r.pax), paid: !!r.paid, boarded: !!r.boarded, needs_price: !!r.needs_price }));

/* ---------- e-mail (kode verifikasaun) ---------- */
const RESEND_KEY = (process.env.RESEND_API_KEY || '').trim();
const MAIL_FROM = process.env.MAIL_FROM || 'APORTIL <onboarding@resend.dev>';
const SIM = process.env.MAIL_SIMULATION === '1' || !RESEND_KEY;
/** Haruka e-mail liu Resend API (https://resend.com). Modu SIMULASI: de'it hatudu iha konsole. */
async function sendMail(to, subject, text) {
  if (SIM) { console.log(`\n[MAIL SIMULASI — la haruka loloos] Ba: ${to}\n  ${subject}\n  ${text}\n`); return; }
  const code = (text.match(/\b\d{6}\b/) || [''])[0];
  const html = `<div style="font-family:Arial,sans-serif;max-width:420px;margin:auto"><h2 style="color:#075a73">APORTIL</h2><p>${String(text).split('\n')[0].replace(/\d{6}/, '')}</p><p style="font-size:34px;font-weight:700;letter-spacing:6px;color:#0a7a9a">${code}</p><p style="color:#58737e;font-size:13px">${String(text).split('\n').slice(1).join(' ')}</p></div>`;
  const r = await fetch(process.env.RESEND_API_URL || 'https://api.resend.com/emails', {
    method: 'POST', headers: { Authorization: 'Bearer ' + RESEND_KEY, 'Content-Type': 'application/json' },
    body: JSON.stringify({ from: MAIL_FROM, to: [to], subject, text, html }), signal: AbortSignal.timeout(15000),
  });
  if (!r.ok) { const d = await r.json().catch(() => ({})); throw new Error(`Resend ${r.status}: ${d.message || d.error || r.statusText}`); }
}
const codeHash = c => crypto.createHash('sha256').update(String(c) + process.env.JWT_SECRET).digest('hex');
const CODE_TTL_MIN = 10, MAX_TRIES = 5, COOLDOWN_S = 45;

async function issueCode(email, purpose, payload) {
  const [last] = await q('SELECT EXTRACT(EPOCH FROM (now()-created_at))::int AS age FROM email_codes WHERE email=? AND purpose=? ORDER BY id DESC LIMIT 1', [email, purpose]);
  if (last && last.age < COOLDOWN_S) { const e = new Error('Hein segundu ' + (COOLDOWN_S - last.age) + ' molok husu kódigu foun.'); e.status = 429; throw e; }
  const code = String(crypto.randomInt(0, 1e6)).padStart(6, '0');
  await q('DELETE FROM email_codes WHERE email=? AND purpose=?', [email, purpose]);
  await q('INSERT INTO email_codes(email,purpose,code_hash,payload,expires_at) VALUES(?,?,?,?,now() + make_interval(mins => ?))', [email, purpose, codeHash(code), payload ? JSON.stringify(payload) : null, CODE_TTL_MIN]);
  try { await sendMail(email, 'APORTIL — Kódigu verifikasaun ' + code, `Kódigu APORTIL: ${code}\nIha validade minutu ${CODE_TTL_MIN}. Se la'ós ita ne'ebé husu, ignora e-mail ne'e.`); }
  catch (e) { await q('DELETE FROM email_codes WHERE email=? AND purpose=?', [email, purpose]); console.error('Mail erru:', e.message); const x = new Error('E-mail la bele haruka. Haree konfigurasaun e-mail (Resend).' + (PROD ? '' : ' [' + String(e.message).slice(0, 160) + ']')); x.status = 502; throw x; }
}
/** return {row} se kódigu loos; throw se sala/espira. */
async function checkCode(email, purpose, code) {
  const [row] = await q('SELECT *, (expires_at < now()) AS expired FROM email_codes WHERE email=? AND purpose=? ORDER BY id DESC LIMIT 1', [email, purpose]);
  const bad = (m, extra) => { const e = new Error(m); e.status = 401; e.extra = extra; throw e; };
  if (!row) bad('Kódigu la hetan. Husu kódigu foun.');
  if (row.expired) { await q('DELETE FROM email_codes WHERE id=?', [row.id]); bad('Kódigu espira ona. Husu kódigu foun.'); }
  if (row.attempts >= MAX_TRIES) { await q('DELETE FROM email_codes WHERE id=?', [row.id]); bad('Tentativa liu ona. Husu kódigu foun.'); }
  const a = Buffer.from(codeHash(String(code || '').trim())), b = Buffer.from(row.code_hash);
  if (!crypto.timingSafeEqual(a, b)) { await q('UPDATE email_codes SET attempts=attempts+1 WHERE id=?', [row.id]); bad('Kódigu sala.', { attemptsLeft: MAX_TRIES - row.attempts - 1 }); }
  await q('DELETE FROM email_codes WHERE id=?', [row.id]);
  return { ...row, payload: J(row.payload) };
}

/* ---------- app ---------- */
const app = express();
// Wrapper: erru async sira ba error handler (la halo server monu)
for (const m of ['get', 'post', 'patch', 'delete']) {
  const orig = app[m].bind(app);
  app[m] = (p, ...h) => orig(p, ...h.map(f => (f.constructor.name === 'AsyncFunction' ? (req, res, next) => f(req, res, next).catch(next) : f)));
}
app.disable('x-powered-by');
// Di belakang Caddy/Nginx/Cloudflare: TRUST_PROXY=1 (jumlah proxy). Tanpa ini rate-limit melihat semua pengguna sebagai SATU IP.
if (process.env.TRUST_PROXY) app.set('trust proxy', /^\d+$/.test(process.env.TRUST_PROXY) ? +process.env.TRUST_PROXY : process.env.TRUST_PROXY);
app.use(helmet({
  contentSecurityPolicy: { directives: { defaultSrc: ["'self'"], scriptSrc: ["'self'", "'unsafe-inline'"], styleSrc: ["'self'", "'unsafe-inline'"], imgSrc: ["'self'", 'data:', 'blob:'], connectSrc: ["'self'"], workerSrc: ["'self'", 'blob:'], upgradeInsecureRequests: null } }, // upgradeInsecureRequests:null -> app hala'o iha HTTP (IP WiFi)
  hsts: process.env.HSTS === '1' ? { maxAge: 15552000 } : false, crossOriginOpenerPolicy: false, originAgentCluster: false,
}));
app.use(express.json({ limit: '100kb' }));
const origins = (process.env.CORS_ORIGINS || 'http://localhost,https://localhost,capacitor://localhost,http://localhost:5173').split(',').map(s => s.trim()).filter(Boolean);
app.use('/api', require('cors')({ origin: origins }));
app.get('/', (req, res) => res.json({ app: 'APORTIL API', ok: true }));   // API saja, tanpa halaman web

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 8 * 1024 * 1024 } });
const limitAuth = rateLimit({ windowMs: 15 * 60 * 1000, max: 40, message: { error: 'Tentativa barak liu. Hein minutu 15.' } });
const limitOcr = rateLimit({ windowMs: 60 * 60 * 1000, max: 40, message: { error: 'Verifikasaun foto barak liu. Hein oras ida.' } });

/* ========== SAÚDE ========== */
app.get('/api/health', async (req, res) => { await q('SELECT 1'); res.json({ ok: true, mail: SIM ? 'simulasi' : 'resend', time: dili().toISOString() }); });

/* ========== KONFIGURASAUN PÚBLIKU ========== */
// QRIS seidauk konekta ba provedór pagamentu. QRIS_TEST=1 = modu teste (konsidera selu automátiku). Iha produksaun default MAMUK.
const QRIS_TEST = process.env.QRIS_TEST !== undefined ? process.env.QRIS_TEST === '1' : !PROD;
const contact = () => Object.fromEntries(Object.entries({ phone: process.env.CONTACT_PHONE, whatsapp: process.env.CONTACT_WHATSAPP, email: process.env.CONTACT_EMAIL, address: process.env.CONTACT_ADDRESS, hours: process.env.CONTACT_HOURS }).filter(([, v]) => v && v.trim()));
app.get('/api/config', (req, res) => res.json({ qris: QRIS_TEST, contact: contact() }));

/* ========== AUTH ========== */
const sign = u => jwt.sign({ id: u.id, role: u.role, name: u.name }, process.env.JWT_SECRET, { expiresIn: '30d' });
const userCache = new Map();
const auth = async (req, res, next) => {
  let p;
  try { p = jwt.verify((req.headers.authorization || '').replace('Bearer ', ''), process.env.JWT_SECRET); } catch { return res.status(401).json({ error: 'Login uluk' }); }
  let u = userCache.get(p.id);
  if (!u || Date.now() - u.t > 30000) { const [row] = await q('SELECT role,name,disabled FROM users WHERE id=?', [p.id]); u = { role: row && !row.disabled ? row.role : undefined, name: row?.name, t: Date.now() }; userCache.set(p.id, u); }
  if (!u.role) return res.status(401).json({ error: 'Login uluk' });     // konta hamoos ona
  req.user = { ...p, role: u.role, name: u.name };                        // role atuál husi database, la'ós husi token
  next();
};
const role = (...r) => (req, res, next) => (r.includes(req.user.role) ? next() : res.status(403).json({ error: 'La iha direitu asesu' }));

// 1) Rejista: simpan de'it sira-uluk, konta kria depois kódigu loos.
app.post('/api/auth/register', limitAuth, async (req, res) => {
  const b = req.body || {}, email = str(b.email || b.login, 190).toLowerCase(), name = str(b.name, 190), password = String(b.password || '');
  if (!EMAIL_RE.test(email)) return res.status(400).json({ error: 'Formatu e-mail la loos.' });
  if (!fullName(name)) return res.status(400).json({ error: NAME_ERR });
  if (password.length < 6) return res.status(400).json({ error: 'Password minimu 6 karakter.' });
  const [dup] = await q('SELECT id FROM users WHERE login=?', [email]);
  if (dup) return res.status(409).json({ error: 'E-mail ne\'e uza ona.' });
  await issueCode(email, 'register', { name, pw_hash: await bcrypt.hash(password, 12) });
  res.json({ ok: true, pending: true, mail: SIM ? 'simulation' : 'resend' });
});
app.post('/api/auth/register/resend', limitAuth, async (req, res) => {
  const email = str(req.body?.email, 190).toLowerCase();
  const [row] = await q(`SELECT payload FROM email_codes WHERE email=? AND purpose='register' ORDER BY id DESC LIMIT 1`, [email]);
  if (!row) return res.status(404).json({ error: 'Pedidu rejistu la hetan. Rejista fali.' });
  await issueCode(email, 'register', J(row.payload));
  res.json({ ok: true, mail: SIM ? 'simulation' : 'resend' });
});
app.post('/api/auth/register/verify', limitAuth, async (req, res) => {
  const email = str(req.body?.email, 190).toLowerCase();
  let row;
  try { row = await checkCode(email, 'register', req.body?.code); } catch (e) { if (e.status === 401) return res.status(401).json({ error: e.message, ...(e.extra || {}) }); throw e; }
  let id;
  try { id = (await q('INSERT INTO users(login,name,pw_hash) VALUES(?,?,?) RETURNING id', [email, row.payload.name, row.payload.pw_hash])).insertId; }
  catch { return res.status(409).json({ error: 'E-mail ne\'e uza ona.' }); }
  audit(id, 'register', { email });
  res.json({ token: sign({ id, role: 'Pasajeiru', name: row.payload.name }), role: 'Pasajeiru' });
});

// 2) Login. OTP e-mail (opsionál): LOGIN_OTP=1 -> obrigatóriu ba staff (Scanner/Kasir/Admin/Super Admin) ne'ebé uza e-mail.
const OTP_ON = process.env.LOGIN_OTP === '1';
app.post('/api/auth/login', limitAuth, async (req, res) => {
  const { login, password, otp } = req.body || {};
  const lg = str(login, 190).toLowerCase();
  const [u] = await q('SELECT * FROM users WHERE login=?', [lg]);
  if (!u || !(await bcrypt.compare(String(password || ''), u.pw_hash))) return res.status(401).json({ error: 'Login ka Password sala.' });
  if (u.disabled) return res.status(403).json({ error: 'Konta suspende. Kontaktu Admin.' });
  if (OTP_ON && u.role !== 'Pasajeiru' && lg.includes('@')) {
    if (!otp) { await issueCode(lg, 'login').catch(e => { if (e.status !== 429) throw e; }); return res.status(401).json({ error: 'Kódigu OTP haruka ona ba e-mail.', otpRequired: true }); }
    try { await checkCode(lg, 'login', otp); } catch (e) { if (e.status === 401) return res.status(401).json({ error: e.message, otpRequired: true, ...(e.extra || {}) }); throw e; }
  }
  audit(u.id, 'login', {});
  res.json({ token: sign(u), role: u.role });
});
app.post('/api/auth/otp/resend', limitAuth, async (req, res) => {
  const lg = str(req.body?.login, 190).toLowerCase();
  const [u] = await q('SELECT role FROM users WHERE login=?', [lg]);
  if (OTP_ON && u && u.role !== 'Pasajeiru' && lg.includes('@')) await issueCode(lg, 'login');   // resposta hanesan atu la hatudu konta ezisti ka lae
  res.json({ ok: true });
});

// 3) Haluha password: kódigu e-mail -> password foun.
app.post('/api/auth/forgot', limitAuth, async (req, res) => {
  const email = str(req.body?.email, 190).toLowerCase();
  if (!EMAIL_RE.test(email)) return res.status(400).json({ error: 'Formatu e-mail la loos.' });
  const [u] = await q('SELECT id FROM users WHERE login=?', [email]);
  if (u) await issueCode(email, 'reset').catch(e => { if (e.status !== 429) throw e; });
  res.json({ ok: true, mail: SIM ? 'simulation' : 'resend' });   // resposta hanesan atu la hatudu konta ezisti ka lae
});
app.post('/api/auth/reset', limitAuth, async (req, res) => {
  const email = str(req.body?.email, 190).toLowerCase(), pw = String(req.body?.password || '');
  if (pw.length < 6) return res.status(400).json({ error: 'Password foun minimu 6 karakter.' });
  try { await checkCode(email, 'reset', req.body?.code); } catch (e) { if (e.status === 401) return res.status(401).json({ error: e.message, ...(e.extra || {}) }); throw e; }
  await q('UPDATE users SET pw_hash=? WHERE login=?', [await bcrypt.hash(pw, 12), email]);
  audit(null, 'reset_password', { email });
  res.json({ ok: true });
});
app.post('/api/auth/change-password', auth, limitAuth, async (req, res) => {
  const { current, new: newPw } = req.body || {};
  if (!current || !newPw || String(newPw).length < 6) return res.status(400).json({ error: 'Password foun minimu 6 karakter.' });
  const [u] = await q('SELECT pw_hash FROM users WHERE id=?', [req.user.id]);
  if (!u || !(await bcrypt.compare(String(current), u.pw_hash))) return res.status(401).json({ error: 'Password atuál sala.' });
  await q('UPDATE users SET pw_hash=? WHERE id=?', [await bcrypt.hash(String(newPw), 12), req.user.id]);
  audit(req.user.id, 'change_password', {});
  res.json({ ok: true });
});

app.get('/api/users/me', auth, async (req, res) => {
  const [u] = await q('SELECT name, whatsapp, id_number FROM users WHERE id=?', [req.user.id]);
  if (!u) return res.status(404).json({ error: 'Konta la hetan.' });
  res.json(u);
});
app.patch('/api/users/me', auth, async (req, res) => {
  const { whatsapp, id_number } = req.body || {};
  const sets = [], vals = [];
  if (whatsapp !== undefined) { const w = str(whatsapp, 20); if (w && !/^\+?[0-9 \-]{6,20}$/.test(w)) return res.status(400).json({ error: 'Númeru WhatsApp la loos.' }); sets.push('whatsapp=?'); vals.push(w || null); }
  if (id_number !== undefined) { sets.push('id_number=?'); vals.push(str(id_number, 100) || null); }
  if (!sets.length) return res.status(400).json({ error: 'Laiha mudansa.' });
  await q(`UPDATE users SET ${sets.join(',')} WHERE id=?`, [...vals, req.user.id]);
  res.json({ ok: true });
});

/* ========== OCR & IDENTIDADE ========== */
let workerP;
const LANG_DIR = path.join(__dirname, 'lang');
const langOk = x => { try { return fs.statSync(path.join(LANG_DIR, x + '.traineddata')).size > 1_000_000; } catch { return false; } };   // file hilang / 0 byte = tidak dipakai
const OCR_LANGS = (() => { const l = ['eng', 'por'].filter(langOk); return (l.length ? l : ['eng']).join('+'); })();
if (!langOk('eng')) console.warn('[OCR] PERINGATAN: lang/eng.traineddata tidak ada atau rusak -> verifikasi foto TIDAK akan jalan. Jalankan:  node download-lang.js');
const worker = () => (workerP ||= createWorker(OCR_LANGS, 1, { langPath: path.join(__dirname, 'lang'), gzip: false, cachePath: path.join(__dirname, 'lang') }).catch(e => { workerP = null; throw e; }));
const encrypt = buf => { const iv = crypto.randomBytes(12), c = crypto.createCipheriv('aes-256-gcm', KEY, iv); const enc = Buffer.concat([c.update(buf), c.final()]); return Buffer.concat([iv, c.getAuthTag(), enc]); };
const decrypt = buf => { const d = crypto.createDecipheriv('aes-256-gcm', KEY, buf.subarray(0, 12)); d.setAuthTag(buf.subarray(12, 28)); return Buffer.concat([d.update(buf.subarray(28)), d.final()]); };
const hashDoc = n => crypto.createHash('sha256').update((process.env.DOC_PEPPER || '') + norm(n)).digest('hex');


/** OCR ho beberapa tentativa (sira-sira): foto telepon real sempre la hanesan ho foto teste.
 *  Para dalan bainhira dokumentu verified. Teksu hotu-hotu hamutuk atu desidi. */
let ocrChain = Promise.resolve();
const letters = t => (String(t).match(/\p{L}/gu) || []).length;
function ocrAll(orig, type, info) {
  const run = async () => {
    if (!langOk('eng')) throw Object.assign(new Error('File bahasa OCR (lang/eng.traineddata) tidak ada. Jalankan: node download-lang.js'), { status: 503 });   // tanpa ini, tesseract mematikan seluruh proses
    const w = await worker();
    const prep = fn => fn(sharp(orig, { failOn: 'none' }).rotate()).jpeg({ quality: 90 }).toBuffer();
    const A = await prep(x => x.resize({ width: 2000 }).grayscale().normalize().sharpen());
    const passes = [
      { img: async () => A, psm: '3' },
      { img: async () => A, psm: '11' },
      { img: () => prep(x => x.resize({ width: 2400 }).grayscale().clahe({ width: 48, height: 48, maxSlope: 3 })), psm: '6' },
      { img: () => prep(x => x.resize({ width: 2000 }).grayscale().normalise({ lower: 5, upper: 95 }).linear(1.2, -15).sharpen()), psm: '6' },
      { img: () => prep(x => x.resize({ width: 2000 }).grayscale().normalize().negate()), psm: '11' },
    ];
    let text = '', res = decide(type, '', info);
    const go = async (mk, psm) => {
      let img; try { img = await mk(); } catch (e) { console.warn('[OCR] varian dilewati:', e.message); return; }   // satu varian gagal -> lanjut ke varian lain
      await w.setParameters({ tessedit_pageseg_mode: psm });
      text += '\n' + (await w.recognize(img)).data.text;
      res = decide(type, text, info);
    };
    for (const p of passes) { await go(p.img, p.psm); if (res.status === 'verified') return { text, res }; }
    if (letters(text) < 60) {                                   // kuaze la lee: foto bele pusa 90/180/270
      for (const deg of [90, 270, 180]) {
        await go(() => prep(x => x.rotate(deg).resize({ width: 2000 }).grayscale().normalize().sharpen()), '3');
        if (res.status !== 'rejected') break;
      }
    }
    return { text, res };
  };
  const job = ocrChain.then(run, run);                            // fila: worker ida de'it, la hamutuk
  ocrChain = job.catch(() => {});
  return Promise.race([job, new Promise((_, rej) => setTimeout(() => rej(Object.assign(new Error('OCR hala\'o tempu naruk liu. Koko fali ho foto ne\'ebé liu klaru.'), { status: 504 })), 85000))]);
}

app.post('/api/identity/verify', auth, limitOcr, upload.single('photo'), async (req, res) => {
  const { type, number, name, review } = req.body || {};
  if (!['local', 'pass'].includes(type) || !str(number, 100) || !req.file) return res.status(400).json({ error: 'Dadus la kompletu.' });
  if (!fullName(name)) return res.status(400).json({ error: NAME_ERR });
  const b0 = req.file.buffer, isJpg = b0[0] === 0xff && b0[1] === 0xd8 && b0[2] === 0xff, isPng = b0.length > 8 && b0.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])), isWebp = b0.length > 12 && b0.subarray(0, 4).toString() === 'RIFF' && b0.subarray(8, 12).toString() === 'WEBP';
  if (!isJpg && !isPng && !isWebp) return res.status(422).json({ error: 'Formatu foto tenke JPG, PNG ka WebP.' });
  let img, meta;
  try {
    const base = sharp(req.file.buffer).rotate();
    meta = await base.metadata();
    img = await base.resize({ width: 1800, withoutEnlargement: true }).grayscale().normalize().jpeg({ quality: 85 }).toBuffer();
  } catch { return res.status(422).json({ error: "Ne'e la'ós imajen." }); }
  // Kontrola kualidade foto: de'it rejeita se ki'ik demais ka nakukun demais. Foto ki'ik la'ós rejeita otomátiku —
  // OCR koko lee (foto sei boot-hadi'a), no medida foto hatudu iha razaun se la liu.
  const st = await sharp(img).stats();
  const W = meta.width || 0, Hh = meta.height || 0, longSide = Math.max(W, Hh);
  const bad = [];
  if (longSide && longSide < 250) bad.push(`Foto ki'ik liu atu lee (${W}x${Hh} piksel)`);
  if (st.channels[0].mean < 35) bad.push('Foto nakukun liu');
  if (bad.length) return res.status(422).json({ error: 'Kualidade foto la sufisiente.', status: 'rejected', reasons: bad });

  let ocr;
  try { ocr = await ocrAll(req.file.buffer, type, { number, name }); }
  catch (e) {                                   // Express 4 tidak menangkap error async -> tanpa ini request menggantung sampai timeout
    workerP = null;                             // paksa worker OCR dibuat ulang pada percobaan berikutnya
    console.error('[OCR] erru:', (e && e.stack) || e);
    const slow = e && e.status === 504;
    return res.status(slow ? 504 : 503).json({ error: slow ? e.message : 'OCR la disponivel iha servidór. Koko fali ka kontaktu Admin.' });
  }
  const { text, res: r } = ocr;
  // Log ba Admin/dezenvolvedór: tansá verifikasaun la liu (OCR_DEBUG=1 hatudu mós teksu ne'ebé OCR lee)
  console.log(`[OCR] user=${req.user.id} tipu=${type} estatutu=${r.status} skor=${r.score} razaun=${r.reasons.join('; ') || '-'}`);
  if (process.env.OCR_DEBUG === '1') console.log('[OCR teksu]', JSON.stringify(String(text).slice(0, 600)));
  if (r.status !== 'verified' && longSide && longSide < 900) r.reasons.push("Foto ki'ik liu atu lee ho di'ak", `Medida foto: ${W}x${Hh} piksel (di'ak liu 1200 ba leten)`);
  if (r.status === 'rejected') {
    if (review !== '1') return res.status(422).json({ error: 'Dokumentu la loos.', status: 'rejected', reasons: r.reasons });
    r.status = 'needs_review'; r.reasons.push('Pemesan husu revee manuál husi Admin');   // jalur ba Admin: billete hold to'o Admin desidi
  }
  const file = crypto.randomUUID() + '.enc';
  fs.writeFileSync(path.join(DIR, file), encrypt(img));
  const ins = await q('INSERT INTO identity_checks(user_id,doc_type,doc_number_hash,status,score,reasons,image_path) VALUES(?,?,?,?,?,?,?) RETURNING id', [req.user.id, type, hashDoc(number), r.status, r.score, JSON.stringify(r.reasons), file]);
  res.json({ identityCheckId: ins.insertId, status: r.status, reasons: r.reasons });
});
/** Kasir hanya boleh melihat/memutuskan dokumen milik tiket yang sedang 'hold' (menunggu verifikasi). */
const kasirMayReview = async id => !!(await q(`SELECT 1 AS x FROM tickets WHERE identity_check_id=? AND status='hold' LIMIT 1`, [id]))[0];
/** Tiket 'hold' yang dokumennya sudah 'verified' tidak boleh tertahan (keputusan sudah masuk tetapi tiket belum ikut berubah). */
const healHold = (extra = '', p = []) => q(`UPDATE tickets t SET status='issued' FROM identity_checks i WHERE i.id=t.identity_check_id AND i.status='verified' AND t.status='hold' ${extra}`, p);
app.get('/api/identity/review', auth, role('Admin', 'Super Admin'), async (req, res) =>
  res.json((await q(`SELECT i.id,i.doc_type,i.score,i.reasons,u.name FROM identity_checks i JOIN users u ON u.id=i.user_id WHERE i.status='needs_review' ORDER BY i.id`)).map(r => ({ ...r, reasons: J(r.reasons) }))));
app.get('/api/identity/:id/image', auth, role('Admin', 'Super Admin', 'Scanner Portu', 'Kasir Loket'), async (req, res) => {
  if (req.user.role === 'Kasir Loket' && !(await kasirMayReview(+req.params.id || 0))) return res.status(403).json({ error: 'La iha direitu asesu' });
  const iid = +req.params.id || 0;
  const [row] = await q('SELECT image_path FROM identity_checks WHERE id=?', [iid]);
  if (!row) return res.status(404).json({ error: 'Dokumentu la hetan iha database.' });
  const fp = path.join(DIR, path.basename(row.image_path || ''));
  let raw; try { raw = fs.readFileSync(fp); } catch (e) { console.error('[FOTO] file la hetan id=' + iid + ' ' + fp + ' :', e.code); return res.status(404).json({ error: 'File foto la iha ona (hamoos tanba retensaun ka pasta private_uploads la hanesan).' }); }
  let buf; try { buf = decrypt(raw); } catch (e) { console.error('[FOTO] dekripsi falla id=' + iid + ' (IMG_KEY troka?):', e.message); return res.status(500).json({ error: 'Foto la bele loke (IMG_KEY la hanesan ho bainhira foto rai).' }); }
  res.set('Cache-Control', 'no-store').type('jpeg').send(buf);
});
app.post('/api/identity/:id/decision', auth, role('Admin', 'Super Admin', 'Kasir Loket'), async (req, res) => {
  const d = req.body?.decision; if (!['approve', 'reject'].includes(d)) return res.status(400).json({ error: 'Desizaun sala.' });
  const ok = d === 'approve', id = +req.params.id || 0;
  if (req.user.role === 'Kasir Loket' && !(await kasirMayReview(id))) return res.status(403).json({ error: 'La iha direitu asesu' });
  await q(`UPDATE identity_checks SET status=?, reviewed_by=? WHERE id=? AND status='needs_review'`, [ok ? 'verified' : 'rejected', req.user.id, id]);
  const [idc] = await q('SELECT status FROM identity_checks WHERE id=?', [id]);
  if (!idc) return res.status(404).json({ error: 'Dokumentu la hetan.' });
  // Ikuti status dokumen yang SEBENARNYA tersimpan (idempoten; keputusan ganda/terlambat tidak menerbitkan tiket dari dokumen yang sudah ditolak)
  let changed = 0;
  if (idc.status === 'verified') changed = (await q(`UPDATE tickets SET status='issued' WHERE identity_check_id=? AND status='hold'`, [id])).affectedRows;
  else if (idc.status === 'rejected') changed = (await q(`UPDATE tickets SET status='cancelled' WHERE identity_check_id=? AND NOT boarded AND status<>'cancelled'`, [id])).affectedRows;
  audit(req.user.id, 'identity_' + d, { id, tickets: changed, by: req.user.role });
  res.json({ ok: true, status: idc.status, tickets: changed });
});

/* ========== RÓ ========== */
// pax = kolum JSONB: {adult, child, infant, familyMembers}
const PX = `(COALESCE((t.pax->>'adult')::int,0)+COALESCE((t.pax->>'child')::int,0)+COALESCE((t.pax->>'infant')::int,0))`;
// Kursi okupa = adultu + labarik (bebé la okupa kursi)
const SEATS = `(COALESCE((t.pax->>'adult')::int,0)+COALESCE((t.pax->>'child')::int,0))`;
app.get('/api/ferries', auth, async (req, res) => {
  const d = /^\d{4}-\d{2}-\d{2}$/.test(String(req.query.date)) ? String(req.query.date) : today();
  res.json(await q(
    `SELECT f.id,f.name,f.origin,f.destination,to_char(f.dep,'HH24:MI') AS dep,to_char(f.arr,'HH24:MI') AS arr,f.price,f.status,f.reason,f.mmsi,f.voyage,f.capacity,
     (SELECT COALESCE(SUM(${SEATS}),0) FROM tickets t WHERE t.ferry_id=f.id AND t.status<>'cancelled' AND t.travel_date=?) AS booked_day,
     (SELECT COALESCE(SUM(${PX}),0) FROM tickets t WHERE t.ferry_id=f.id AND t.paid AND t.status='issued' AND t.boarded AND t.travel_date=?) AS boarded,
     (SELECT COALESCE(SUM(${PX}),0) FROM tickets t WHERE t.ferry_id=f.id AND t.paid AND t.status='issued' AND NOT t.boarded AND t.travel_date=?) AS waiting
     FROM ferries f ORDER BY f.dep`, [d, today(), today()]));
});

const validFerry = (b, partial) => {
  if (!partial || 'name' in b) if (!str(b.name, 190)) return 'Hatama naran ró.';
  if (!partial || 'origin' in b || 'destination' in b) if (!PLACES.includes(b.origin) || !PLACES.includes(b.destination) || b.origin === b.destination) return 'Orixen no destinu tenke diferente.';
  for (const k of ['dep', 'arr']) if (!partial || k in b) if (isNaN(hm(b[k]))) return 'Oráriu tenke formatu HH:MM.';
  if (!partial || 'price' in b) if (!(Number(b.price) >= 0) || b.price === '' || b.price === null) return 'Presu la loos.';
  if ('capacity' in b && !(Number.isInteger(+b.capacity) && +b.capacity >= 1 && +b.capacity <= 5000)) return 'Kapasidade tenke 1 to\'o 5000.';
  if ('mmsi' in b && b.mmsi && !/^\d{9}$/.test(String(b.mmsi).trim())) return 'MMSI tenke dijitu 9.';
  if ('status' in b && !['Active', 'RÓ LA HALAI'].includes(b.status)) return 'Estatutu la loos.';
  return '';
};
app.post('/api/ferries', auth, role('Admin', 'Super Admin'), async (req, res) => {
  const b = req.body || {}, bad = validFerry(b, false); if (bad) return res.status(400).json({ error: bad });
  const r = await q('INSERT INTO ferries(name,origin,destination,dep,arr,price,mmsi,voyage,capacity) VALUES(?,?,?,?,?,?,?,?,?) RETURNING id', [str(b.name, 190), b.origin, b.destination, b.dep, b.arr, +b.price, str(b.mmsi, 9) || null, str(b.voyage, 20) || null, +b.capacity || 300]);
  audit(req.user.id, 'ferry_add', { id: r.insertId, name: b.name });
  res.json({ id: r.insertId });
});
app.patch('/api/ferries/:id', auth, role('Admin', 'Super Admin'), async (req, res) => {
  const b = req.body || {}, bad = validFerry(b, true); if (bad) return res.status(400).json({ error: bad });
  const sets = [], vals = [];
  for (const k of ['name', 'dep', 'arr', 'price', 'status', 'reason', 'mmsi', 'voyage', 'capacity']) if (k in b) { sets.push(`${k}=?`); vals.push(b[k] === '' || b[k] === null ? null : String(b[k]).trim()); }
  if (!sets.length) return res.status(400).json({ error: 'Laiha mudansa.' });
  await q(`UPDATE ferries SET ${sets.join(',')} WHERE id=?`, [...vals, +req.params.id || 0]);
  audit(req.user.id, 'ferry_edit', { id: +req.params.id, ...b });
  res.json({ ok: true });
});
app.delete('/api/ferries/:id', auth, role('Admin', 'Super Admin'), async (req, res) => {
  const id = +req.params.id || 0;
  const r = await q('DELETE FROM ferries WHERE id=? AND NOT EXISTS(SELECT 1 FROM tickets WHERE ferry_id=?)', [id, id]);
  if (!r.affectedRows) return res.status(409).json({ error: 'Ró iha billete ona, la bele hamoos.' });
  audit(req.user.id, 'ferry_delete', { id });
  res.json({ ok: true });
});
app.get('/api/ferries/:id/manifest', auth, role('Admin', 'Super Admin'), async (req, res) =>
  res.json(B(await q(`SELECT t.code,u.name AS holder,t.pax,t.paid,t.status,t.boarded,t.identity_check_id,t.needs_price,to_char(t.travel_date,'YYYY-MM-DD') AS travel_date FROM tickets t JOIN users u ON u.id=t.user_id WHERE t.ferry_id=? ORDER BY t.travel_date DESC,t.created_at DESC LIMIT 300`, [+req.params.id || 0]))));
app.post('/api/tickets/:code/flag-photo', auth, role('Admin', 'Super Admin'), async (req, res) => {
  const [t] = await q('SELECT identity_check_id FROM tickets WHERE code=?', [req.params.code]);
  if (!t) return res.status(404).json({ error: 'Billete la hetan.' });
  await q(`UPDATE identity_checks SET status='rejected', reviewed_by=? WHERE id=?`, [req.user.id, t.identity_check_id]);
  await q(`UPDATE tickets SET status='cancelled' WHERE identity_check_id=? AND NOT boarded`, [t.identity_check_id]);
  audit(req.user.id, 'flag_photo', { code: req.params.code });
  res.json({ ok: true });
});

/* ========== ESTATÍSTIKA ========== */
app.get('/api/stats', auth, role('Admin', 'Super Admin'), async (req, res) => {
  const td = today(), ym = td.slice(0, 7), yr = td.slice(0, 4);
  const OK = `t.paid AND t.status='issued'`;
  const [total] = await q(`SELECT COUNT(*) AS tickets, COALESCE(SUM(CASE WHEN paid AND status<>'cancelled' THEN amount END),0) AS revenue, COUNT(*) FILTER (WHERE NOT paid AND status<>'cancelled') AS pending FROM tickets`);
  const todayRows = await q(`SELECT f.destination AS place, COALESCE(SUM(${PX}),0) AS n FROM tickets t JOIN ferries f ON f.id=t.ferry_id WHERE ${OK} AND t.travel_date=? GROUP BY f.destination`, [td]);
  const weeks = await q(`SELECT (FLOOR((EXTRACT(DAY FROM t.travel_date)-1)/7)+1)::int AS wk, COALESCE(SUM(CASE WHEN f.origin='Dili' THEN ${PX} END),0) AS outb, COALESCE(SUM(CASE WHEN f.destination='Dili' THEN ${PX} END),0) AS inb
    FROM tickets t JOIN ferries f ON f.id=t.ferry_id WHERE ${OK} AND to_char(t.travel_date,'YYYY-MM')=? GROUP BY wk ORDER BY wk`, [ym]);
  const routes = await q(`SELECT (f.origin || ' → ' || f.destination) AS route, COALESCE(SUM(${PX}),0) AS n FROM tickets t JOIN ferries f ON f.id=t.ferry_id WHERE ${OK} AND EXTRACT(YEAR FROM t.travel_date)=? GROUP BY f.origin,f.destination ORDER BY n DESC`, [+yr]);
  res.json({ today: todayRows, weeks, routes, total });
});
app.get('/api/audit', auth, role('Super Admin'), async (req, res) =>
  res.json((await q(`SELECT a.id,a.action,a.detail,a.at,u.name FROM audit_log a LEFT JOIN users u ON u.id=a.user_id ORDER BY a.id DESC LIMIT 100`)).map(a => ({ ...a, detail: J(a.detail) }))));


/* ========== KANSELA BILLETE ========== */
app.post('/api/tickets/:code/cancel', auth, async (req, res) => {
  const [t] = await q('SELECT code,user_id,paid,boarded,status,amount,method FROM tickets WHERE code=?', [req.params.code]);
  if (!t) return res.status(404).json({ error: 'Billete la hetan.' });
  if (t.status === 'cancelled') return res.status(409).json({ error: 'Billete kansela ona.' });
  if (t.boarded) return res.status(409).json({ error: 'Billete usa ona, la bele kansela.' });
  const staff = ['Kasir Loket', 'Admin', 'Super Admin'].includes(req.user.role);
  if (!staff) {
    if (t.user_id !== req.user.id) return res.status(403).json({ error: 'La iha direitu asesu' });
    if (t.paid) return res.status(409).json({ error: 'Billete selu ona. Kontaktu kaixa atu kansela no simu fali osan.' });
  }
  await q(`UPDATE tickets SET status='cancelled' WHERE code=? AND NOT boarded`, [t.code]);
  audit(req.user.id, 'ticket_cancel', { code: t.code, paid: !!t.paid, amount: t.amount, method: t.method, by: staff ? 'staff' : 'owner' });   // se selu ona: fó fali osan manuál
  res.json({ ok: true, refund: !!t.paid, amount: t.amount });
});

/* ========== TUNDA RÓ (muda data viajen billete hotu) ========== */
app.post('/api/ferries/:id/postpone', auth, role('Admin', 'Super Admin'), async (req, res) => {
  const id = +req.params.id || 0, from = String(req.body?.from || ''), to = String(req.body?.to || '');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to)) return res.status(400).json({ error: 'Data la loos.' });
  if (to < today()) return res.status(422).json({ error: 'Data foun liu ona.' });
  if (from === to) return res.status(400).json({ error: 'Data foun tenke diferente.' });
  const [f] = await q('SELECT id,capacity FROM ferries WHERE id=?', [id]);
  if (!f) return res.status(404).json({ error: 'Ró la hetan.' });
  const out = await tx(async cq => {
    await cq('SELECT id FROM ferries WHERE id=? FOR UPDATE', [id]);
    const [mv] = await cq(`SELECT COUNT(*) AS n, COALESCE(SUM(${SEATS}),0) AS seats FROM tickets t WHERE t.ferry_id=? AND t.travel_date=? AND t.status<>'cancelled' AND NOT t.boarded`, [id, from]);
    const [dest] = await cq(`SELECT COALESCE(SUM(${SEATS}),0) AS seats FROM tickets t WHERE t.ferry_id=? AND t.travel_date=? AND t.status<>'cancelled'`, [id, to]);
    if (Number(dest.seats) + Number(mv.seats) > f.capacity) return { fail: { error: 'Kursi la sufisiente iha data ne\'e.', left: Math.max(0, f.capacity - Number(dest.seats)) } };
    await cq(`UPDATE tickets SET travel_date=? WHERE ferry_id=? AND travel_date=? AND status<>'cancelled' AND NOT boarded`, [to, id, from]);
    return { moved: Number(mv.n) };
  });
  if (out.fail) return res.status(409).json(out.fail);
  audit(req.user.id, 'ferry_postpone', { id, from, to, tickets: out.moved, reason: str(req.body?.reason, 200) });
  res.json({ ok: true, moved: out.moved });
});

/* ========== UZUÁRIU (Super Admin) ========== */
const ROLES = ['Pasajeiru', 'Scanner Portu', 'Kasir Loket', 'Admin', 'Super Admin'];
app.get('/api/users', auth, role('Super Admin'), async (req, res) => {
  const s = str(req.query.q, 60), like = '%' + s.replace(/[%_]/g, '') + '%';
  res.json(await q(`SELECT id,login,name,role,whatsapp,disabled,to_char(created_at,'YYYY-MM-DD') AS created FROM users ${s ? 'WHERE login ILIKE ? OR name ILIKE ?' : ''} ORDER BY (role='Pasajeiru'), role, name LIMIT 200`, s ? [like, like] : []));
});
app.post('/api/users', auth, role('Super Admin'), async (req, res) => {
  const b = req.body || {}, login = str(b.login, 190).toLowerCase(), name = str(b.name, 190), pw = String(b.password || '');
  if (!login) return res.status(400).json({ error: 'Hatama login (e-mail ka telefone).' });
  if (!fullName(name)) return res.status(400).json({ error: NAME_ERR });
  if (pw.length < 6) return res.status(400).json({ error: 'Password minimu 6 karakter.' });
  if (!ROLES.includes(b.role)) return res.status(400).json({ error: 'Funsaun la loos.' });
  const [dup] = await q('SELECT id FROM users WHERE login=?', [login]);
  if (dup) return res.status(409).json({ error: "Login ne'e uza ona." });
  const r = await q('INSERT INTO users(login,name,pw_hash,role) VALUES(?,?,?,?) RETURNING id', [login, name, await bcrypt.hash(pw, 12), b.role]);
  audit(req.user.id, 'user_create', { id: r.insertId, login, role: b.role });
  res.json({ id: r.insertId });
});
app.patch('/api/users/:id', auth, role('Super Admin'), async (req, res) => {
  const id = +req.params.id || 0, b = req.body || {};
  const [u] = await q('SELECT id,role,disabled FROM users WHERE id=?', [id]);
  if (!u) return res.status(404).json({ error: 'Konta la hetan.' });
  const sets = [], vals = [];
  if ('role' in b) { if (!ROLES.includes(b.role)) return res.status(400).json({ error: 'Funsaun la loos.' }); sets.push('role=?'); vals.push(b.role); }
  if ('disabled' in b) { sets.push('disabled=?'); vals.push(!!b.disabled); }
  if ('name' in b) { if (!fullName(b.name)) return res.status(400).json({ error: NAME_ERR }); sets.push('name=?'); vals.push(str(b.name, 190)); }
  if ('password' in b) { if (String(b.password).length < 6) return res.status(400).json({ error: 'Password minimu 6 karakter.' }); sets.push('pw_hash=?'); vals.push(await bcrypt.hash(String(b.password), 12)); }
  if (!sets.length) return res.status(400).json({ error: 'Laiha mudansa.' });
  const losingAdmin = u.role === 'Super Admin' && (('role' in b && b.role !== 'Super Admin') || ('disabled' in b && b.disabled));
  if (losingAdmin) {
    if (id === req.user.id) return res.status(409).json({ error: 'Ita la bele hamenus ka suspende ita-nia an rasik.' });
    const [{ n }] = await q(`SELECT COUNT(*) AS n FROM users WHERE role='Super Admin' AND NOT disabled AND id<>?`, [id]);
    if (!n) return res.status(409).json({ error: 'Tenke iha Super Admin ida ativu.' });
  }
  await q(`UPDATE users SET ${sets.join(',')} WHERE id=?`, [...vals, id]);
  userCache.delete(id);
  audit(req.user.id, 'user_update', { id, fields: Object.keys(b).filter(k => k !== 'password'), pw: 'password' in b });
  res.json({ ok: true });
});

/* ========== BILLETE ========== */
const TK = `SELECT t.code,to_char(t.travel_date,'YYYY-MM-DD') AS travel_date,t.pax,t.amount,t.method,t.paid,t.status,t.boarded,t.needs_price,t.vehicle_fee,t.cargo_tax,t.identity_check_id,
  f.name AS ferry_name,f.origin,f.destination,to_char(f.dep,'HH24:MI') AS dep,u.name AS holder,u.whatsapp FROM tickets t JOIN ferries f ON f.id=t.ferry_id JOIN users u ON u.id=t.user_id`;

app.get('/api/tickets/mine', auth, async (req, res) => {
  await healHold('AND t.user_id=?', [req.user.id]);
  res.json(B(await q(TK + ' WHERE t.user_id=? ORDER BY t.travel_date DESC, t.created_at DESC LIMIT 200', [req.user.id])));
});
app.get('/api/tickets/cash', auth, role('Kasir Loket', 'Admin', 'Super Admin'), async (req, res) => {
  await healHold();
  const s = str(req.query.q, 60);
  if (s) { const like = '%' + s.replace(/[%_]/g, '') + '%'; return res.json(B(await q(TK + ` WHERE t.method='cash' AND t.status<>'cancelled' AND (t.code ILIKE ? OR u.name ILIKE ? OR u.whatsapp ILIKE ?) ORDER BY t.created_at DESC LIMIT 40`, [like, like, like]))); }
  res.json(B(await q(TK + ` WHERE t.method='cash' AND t.status<>'cancelled' ORDER BY t.created_at DESC LIMIT 40`)));
});
app.get('/api/tickets/pending-price', auth, role('Admin', 'Super Admin'), async (req, res) =>
  res.json(B(await q(TK + ` WHERE t.needs_price AND t.status<>'cancelled' ORDER BY t.created_at DESC LIMIT 40`))));
app.post('/api/tickets/:code/price', auth, role('Admin', 'Super Admin'), async (req, res) => {
  const amount = Number(req.body?.amount);
  if (!(amount >= 0) || req.body?.amount === '' || req.body?.amount == null) return res.status(400).json({ error: 'Presu la loos.' });
  const r = await q('UPDATE tickets SET amount=?, needs_price=false, price_set_by=?, price_note=? WHERE code=? AND needs_price', [amount, req.user.id, str(req.body?.note, 255) || null, req.params.code]);
  if (!r.affectedRows) return res.status(404).json({ error: 'Billete la hetan ka presu defini ona.' });
  audit(req.user.id, 'price_set', { code: req.params.code, amount });
  res.json({ ok: true });
});

app.get('/api/rates', auth, async (req, res) => {
  const [vehicles, cargo] = await Promise.all([q('SELECT vtype,base_price,per_kg,need_review FROM vehicle_rates ORDER BY base_price'), q('SELECT ctype,per_kg,per_colli,min_tax,need_review FROM cargo_rates ORDER BY id')]);
  res.json({ vehicles, cargo });
});

app.post('/api/tickets', auth, async (req, res) => {
  const { ferryId, travelDate, pax = {}, method, identityCheckId, whatsapp, idNumber, vehicles = [], cargo = [] } = req.body || {};
  if (!['qris', 'cash'].includes(method)) return res.status(400).json({ error: 'Métodu pagamentu la loos.' });
  if (method === 'qris' && !QRIS_TEST) return res.status(422).json({ error: 'QRIS seidauk ativu. Uza pagamentu cash iha loket.' });
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(travelDate))) return res.status(400).json({ error: 'Data la loos.' });
  const td = today(), maxD = new Date(Date.parse(td) + 90 * 864e5).toISOString().slice(0, 10);
  if (travelDate < td) return res.status(422).json({ error: 'Data viajen liu ona.' });
  if (travelDate > maxD) return res.status(422).json({ error: 'Bele book to\'o loron 90 de\'it.' });
  const [f] = await q(`SELECT *, to_char(dep,'HH24:MI') AS dep_s FROM ferries WHERE id=? AND status='Active'`, [+ferryId || 0]);
  if (!f) return res.status(404).json({ error: 'Ró la ativu.' });
  if (travelDate === td && nowMin() >= hm(f.dep_s) - envInt('BOOKING_CLOSE_MIN', 0)) return res.status(422).json({ error: 'Ró ne\'e sai ona ohin. Hili data seluk.' });
  const [idc] = await q('SELECT * FROM identity_checks WHERE id=? AND user_id=?', [+identityCheckId || 0, req.user.id]);
  if (!idc || idc.status === 'rejected') return res.status(422).json({ error: 'Verifika dokumentu uluk.' });

  const a = Math.min(20, Math.max(1, Math.floor(+pax.adult) || 1)), c = Math.min(20, Math.max(0, Math.floor(+pax.child) || 0)), inf = Math.min(10, Math.max(0, Math.floor(+pax.infant) || 0));
  const fam = (Array.isArray(req.body.familyMembers) ? req.body.familyMembers : []).slice(0, 30)
    .map(m => ({ name: str(m?.name, 120), docNumber: str(m?.docNumber, 60), relation: str(m?.relation, 20) || 'Familiar' }));
  if (fam.some(m => !m.name || !m.docNumber)) return res.status(400).json({ error: 'Naran no númeru BI família tenke kompletu.' });
  if (fam.some(m => !fullName(m.name))) return res.status(400).json({ error: NAME_ERR });
  if (fam.length > a + c + inf - 1) return res.status(422).json({ error: 'Família liu númeru pasajeiru. Aumenta pasajeiru iha pasu 1.' });

  if (!Array.isArray(vehicles) || !Array.isArray(cargo) || vehicles.length > 5 || cargo.length > 10) return res.status(400).json({ error: 'Dadus veikulu/karga la loos.' });
  const vOk = vehicles.length ? await q('SELECT vtype FROM vehicle_rates') : [], cOk = cargo.length ? await q('SELECT ctype FROM cargo_rates') : [];
  if (vehicles.some(v => !vOk.some(r => r.vtype === v?.vtype) || !str(v?.plate, 20))) return res.status(400).json({ error: 'Veikulu presiza tipu no plat númeru.' });
  if (cargo.some(g => !cOk.some(r => r.ctype === g?.ctype) || !((+g.weight_kg || 0) > 0 || (+g.colli || 0) > 0))) return res.status(400).json({ error: 'Karga presiza tipu no todan (kg) ka kuantidade koli.' });

  const baseAmount = Number(f.price) * a + Number(f.price) * 0.5 * c;
  let vehicleFee = 0, cargoTax = 0, needsPrice = false;
  const vRates = vehicles.length ? await q('SELECT * FROM vehicle_rates') : [], cRates = cargo.length ? await q('SELECT * FROM cargo_rates') : [];
  const vFees = vehicles.map(v => { const r = vRates.find(x => x.vtype === v.vtype); if (!r) return 0; if (r.need_review) needsPrice = true; return Number(r.base_price) + Number(r.per_kg) * (Number(v.weight_kg) || 0); });
  const cTaxes = cargo.map(g => { const r = cRates.find(x => x.ctype === g.ctype); if (!r) return 0; if (r.need_review) needsPrice = true; return Math.max(Number(r.min_tax), Number(r.per_kg) * (Number(g.weight_kg) || 0) + Number(r.per_colli) * (Number(g.colli) || 0)); });
  vehicleFee = vFees.reduce((s, x) => s + x, 0); cargoTax = cTaxes.reduce((s, x) => s + x, 0);
  const amount = Math.round((baseAmount + vehicleFee + cargoTax) * 100) / 100;

  const wa = str(whatsapp, 20) || null;
  if (wa || idNumber) await q('UPDATE users SET whatsapp=COALESCE(?,whatsapp), id_number=COALESCE(?,id_number) WHERE id=?', [wa, str(idNumber, 100) || null, req.user.id]);
  const status = idc.status === 'verified' ? 'issued' : 'hold';       // needs_review -> hein Admin
  const paxJson = JSON.stringify({ adult: a, child: c, infant: inf, familyMembers: fam });

  const out = await tx(async cq => {
    await cq('SELECT id FROM ferries WHERE id=? FOR UPDATE', [f.id]);                 // kunci ró: evita 2 pessoa book kursi ikus hamutuk
    const [bk] = await cq(`SELECT COALESCE(SUM(${SEATS}),0) AS n FROM tickets t WHERE t.ferry_id=? AND t.travel_date=? AND t.status<>'cancelled'`, [f.id, travelDate]);
    const left = Math.max(0, f.capacity - Number(bk.n));
    if (a + c > left) return { fail: { error: 'Kursi la sufisiente iha data ne\'e.', left } };
    let code, inserted = false;
    for (let i = 0; i < 5 && !inserted; i++) {
      code = 'ORG-' + crypto.randomBytes(3).toString('hex').toUpperCase();
      // ON CONFLICT: iha PostgreSQL erru insert halo transasaun hotu falla, tan ne'e la uza try/catch
      const r = await cq('INSERT INTO tickets(code,ferry_id,user_id,identity_check_id,travel_date,pax,amount,method,paid,status,vehicle_fee,cargo_tax,needs_price,whatsapp) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT (code) DO NOTHING',
        [code, f.id, req.user.id, idc.id, travelDate, paxJson, amount, method, method === 'qris', status, vehicleFee, cargoTax, needsPrice, wa]);
      inserted = r.affectedRows > 0;
    }
    if (!inserted) throw new Error('La bele kria kódigu billete. Koko fali.');
    for (let i = 0; i < vehicles.length; i++) await cq('INSERT INTO vehicles(ticket_code,vtype,plate,brand,model,year,fee) VALUES(?,?,?,?,?,?,?)', [code, str(vehicles[i].vtype, 30), str(vehicles[i].plate, 20), str(vehicles[i].brand, 100) || null, str(vehicles[i].model, 100) || null, +vehicles[i].year || null, vFees[i]]);
    for (let i = 0; i < cargo.length; i++) await cq('INSERT INTO cargo_items(ticket_code,ctype,weight_kg,colli,description,tax_amount) VALUES(?,?,?,?,?,?)', [code, str(cargo[i].ctype, 30), +cargo[i].weight_kg || 0, +cargo[i].colli || 0, str(cargo[i].description, 500) || null, cTaxes[i]]);
    return { code };
  });
  if (out.fail) return res.status(409).json(out.fail);
  audit(req.user.id, 'ticket_new', { code: out.code, amount, method });
  res.json({ code: out.code, amount, status, paid: method === 'qris', needs_price: needsPrice });
});

app.post('/api/tickets/:code/confirm-cash', auth, role('Kasir Loket', 'Admin', 'Super Admin'), async (req, res) => {
  const [t] = await q('SELECT * FROM tickets WHERE code=?', [req.params.code]);
  if (!t) return res.status(404).json({ error: 'Booking la hetan.' });
  if (t.method !== 'cash') return res.status(409).json({ error: 'Booking ne\'e la\'ós cash.' });
  if (t.paid) return res.status(409).json({ error: 'Billete ne\'e selu ona.' });
  if (t.status === 'cancelled') return res.status(409).json({ error: 'Billete kansela ona.' });
  if (t.needs_price) return res.status(409).json({ error: 'Hein presu husi Admin.' });
  if (String(t.travel_date).slice(0, 10) < today()) return res.status(409).json({ error: 'Data viajen liu ona.' });
  await q('UPDATE tickets SET paid=true WHERE code=?', [req.params.code]);
  audit(req.user.id, 'confirm_cash', { code: req.params.code, amount: t.amount });
  const [d] = await q(TK + ' WHERE t.code=?', [req.params.code]);
  res.json({ ok: true, ticket: B([d])[0] });
});

app.post('/api/tickets/:code/scan', auth, role('Scanner Portu', 'Admin', 'Super Admin'), async (req, res) => {
  const code = req.params.code;
  await healHold('AND t.code=?', [code]);
  const [t] = await q(`SELECT t.paid,t.status,t.boarded,t.identity_check_id,to_char(t.travel_date,'YYYY-MM-DD') AS d,u.name AS holder,f.name AS ferry,to_char(f.dep,'HH24:MI') AS dep FROM tickets t JOIN users u ON u.id=t.user_id JOIN ferries f ON f.id=t.ferry_id WHERE t.code=?`, [code]);
  const no = m => res.status(409).json({ ok: false, message: m });
  if (!t) return no('Billete la ezisti.');
  if (t.status === 'cancelled') return no('Billete kansela ona.');
  if (t.status === 'hold') return no('Hein verifikasaun dokumentu husi Admin.');
  if (t.boarded) return no('Billete usa ona.');
  if (!t.paid) return no('Seidauk selu — favór ba loket.');
  if (t.d !== today()) return no(t.d < today() ? 'Billete espira ona (data ' + t.d + ').' : 'Billete ba data seluk: ' + t.d + '.');
  const grace = process.env.BOARDING_GRACE_MIN;
  if (grace !== undefined && grace !== '' && nowMin() > hm(t.dep) + envInt('BOARDING_GRACE_MIN', 0)) return no('Ró sai ona. Billete la vale tan.');
  const r = await q(`UPDATE tickets SET boarded=true, boarded_at=now() WHERE code=? AND paid AND status='issued' AND NOT boarded`, [code]);
  if (!r.affectedRows) return no('Billete usa ona.');
  audit(req.user.id, 'scan', { code });
  res.json({ ok: true, message: 'VÁLIDU — IHA RÓ LARAN ONA', holder: t.holder, ferry: t.ferry, identityCheckId: t.identity_check_id });
});

/* ========== LIMPA OTOMÁTIKU ==========
 * Tiket TIDAK lagi dihapus otomatis (statistik pendapatan/rute butuh riwayat). Yang dibersihkan adalah data sensitif: foto dokumen.
 *   PHOTO_RETENTION_DAYS  (default 3)  hari setelah keberangkatan sampai file foto terenkripsi dihapus.
 *   TICKET_RETENTION_DAYS (default 0)  0 = simpan tiket selamanya; isi angka untuk menghapus tiket yang lebih tua dari itu. */
const PHOTO_DAYS = Math.max(0, envInt('PHOTO_RETENTION_DAYS', 3)), TICKET_DAYS = Math.max(0, envInt('TICKET_RETENTION_DAYS', 0));
const dayCut = n => new Date(Date.parse(today()) - n * 864e5).toISOString().slice(0, 10);
const rmFile = p => { try { fs.unlinkSync(path.join(DIR, path.basename(p))); return true; } catch { return false; } };
async function cleanup() {
  try {
    let nT = 0, nP = 0;
    if (TICKET_DAYS > 0) nT = (await q('DELETE FROM tickets WHERE travel_date < ?', [dayCut(TICKET_DAYS)])).affectedRows;
    // (a) cek dokumen yang tidak dipakai tiket manapun -> hapus baris + file
    const orphan = await q(`SELECT id,image_path FROM identity_checks WHERE created_at < now() - make_interval(days => ?) AND NOT EXISTS(SELECT 1 FROM tickets t WHERE t.identity_check_id=identity_checks.id)`, [PHOTO_DAYS]);
    for (const o of orphan) { rmFile(o.image_path); await q('DELETE FROM identity_checks WHERE id=?', [o.id]); nP++; }
    // (b) cek dokumen milik tiket lama (semua tiketnya sudah lewat PHOTO_DAYS dan tidak ada yang 'hold') -> hapus FILE saja, tiket tetap
    const used = await q(`SELECT i.id,i.image_path FROM identity_checks i WHERE EXISTS(SELECT 1 FROM tickets t WHERE t.identity_check_id=i.id) AND NOT EXISTS(SELECT 1 FROM tickets t WHERE t.identity_check_id=i.id AND (t.travel_date >= ? OR t.status='hold'))`, [dayCut(PHOTO_DAYS)]);
    for (const o of used) if (rmFile(o.image_path)) nP++;
    await q('DELETE FROM email_codes WHERE expires_at < now()');
    if (nT || nP) console.log(`[Limpa] billete ${nT}, foto ${nP}`);
  } catch (e) { console.error('Limpa erru:', e.message); }
}
setInterval(cleanup, 60 * 60 * 1000); setTimeout(cleanup, 15000);

/* ========== 404 + ERRU ========== */
app.use('/api', (req, res) => res.status(404).json({ error: 'Endpoint la hetan.' }));
app.use((err, req, res, next) => { // eslint-disable-line no-unused-vars
  if (err.code === 'LIMIT_FILE_SIZE') return res.status(413).json({ error: 'Foto boot liu (maksimu 8 MB).' });
  if (err.name === 'MulterError' || /multipart|boundary|unexpected end of form/i.test(String(err.message))) return res.status(400).json({ error: 'Dadus la kompletu.' });
  if (err.status && err.status < 500) return res.status(err.status).json({ error: err.message });
  console.error(err);
  res.status(err.status || 500).json({ error: (err.status === 502 || err.status === 504) ? err.message : 'Erru iha servidor. Koko fali.' });
});
process.on('unhandledRejection', e => console.error('Unhandled:', e));
process.on('uncaughtException', e => console.error('Uncaught:', e));   // worker OCR yang error tidak lagi mematikan seluruh server

const PORT = process.env.PORT || 3000;
// Skema database kria liu file aportil_supabase_v2.sql (SQL Editor Supabase). Iha ne'e de'it tesi konesaun.
pool.query('SELECT count(*)::int AS n FROM ferries')
  .then(r => console.log(`Supabase (PostgreSQL) konekta OK — schema "${SCHEMA}", ró: ${r.rows[0].n}`))
  .catch(e => console.error('Database LA konekta ka tabela seidauk iha:', e.message));
const lanIps = () => { const r = []; for (const l of Object.values(require('os').networkInterfaces())) for (const i of l || []) if (i.family === 'IPv4' && !i.internal) r.push(i.address); return r.sort(); };

/** Sertifikat HTTPS (self-signed) kria rasik bainhira server hahú; kria fali se IP komputer troka. */
function ensureCert() {
  const dir = path.join(__dirname, 'certs'), kf = path.join(dir, 'key.pem'), cf = path.join(dir, 'cert.pem'), idf = path.join(dir, 'ips.json');
  const sig = JSON.stringify(lanIps());
  let ok = fs.existsSync(kf) && fs.existsSync(cf);
  if (ok) { try { ok = fs.readFileSync(idf, 'utf8') === sig; } catch { ok = false; } }
  if (!ok) {
    const selfsigned = require('selfsigned');
    const altNames = [{ type: 2, value: 'localhost' }, { type: 7, ip: '127.0.0.1' }, ...lanIps().map(ip => ({ type: 7, ip }))];
    const p = selfsigned.generate([{ name: 'commonName', value: 'APORTIL' }], { days: 825, keySize: 2048, algorithm: 'sha256',
      extensions: [{ name: 'basicConstraints', cA: false }, { name: 'keyUsage', digitalSignature: true, keyEncipherment: true }, { name: 'extKeyUsage', serverAuth: true }, { name: 'subjectAltName', altNames }] });
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(kf, p.private); fs.writeFileSync(cf, p.cert); fs.writeFileSync(idf, sig);
    console.log('Sertifikat HTTPS kria ona.');
  }
  return { key: fs.readFileSync(kf), cert: fs.readFileSync(cf) };
}

// Porta ida de'it (3000) simu HTTP no HTTPS: byte primeiru 0x16 = TLS (HTTPS), seluk = HTTP. HTTPS presiza ba kamera scanner iha telefone.
// HTTPS self-signed hanya jika HTTPS=1; aplikasi HP tidak membutuhkannya.
let tls = null;
if (process.env.HTTPS === '1') { try { tls = ensureCert(); } catch (e) { console.warn('HTTPS la ativu (' + e.message + '). Hala\'o "npm install" iha folder ne\'e, depois hahú fali server.'); } }
const mode = SIM ? "(e-mail: SIMULASI — kódigu hatudu iha jendela ne'e)" : '(e-mail: Resend)';
if (tls) {
  const httpSrv = require('http').createServer(app), httpsSrv = require('https').createServer(tls, app);
  require('net').createServer(sock => {
    sock.on('error', () => {});
    sock.once('data', buf => { sock.pause(); sock.unshift(buf); (buf[0] === 22 ? httpsSrv : httpSrv).emit('connection', sock); process.nextTick(() => sock.resume()); });
  }).listen(PORT, '0.0.0.0', () => {
    console.log('APORTIL API iha port', PORT, '(HTTP no HTTPS iha porta hanesan)', mode);
    for (const ip of lanIps()) console.log(`  Telefone (kamera servisu): https://${ip}:${PORT}   |   sein kamera: http://${ip}:${PORT}`);
  });
} else {
  app.listen(PORT, '0.0.0.0', () => console.log('APORTIL API iha port', PORT, mode));
}

for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, async () => { console.log('Server para (' + sig + ')…'); try { await pool.end(); } catch { /* ignore */ } process.exit(0); });