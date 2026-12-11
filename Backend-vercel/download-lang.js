// Mengunduh data bahasa OCR (eng + por) ke folder lang/. Jalankan di folder backend:  node download-lang.js
// Tanpa paket tambahan. Aman dijalankan ulang (file rusak/0 byte akan diunduh ulang).
const fs = require('fs'), path = require('path'), https = require('https');
const DIR = path.join(__dirname, 'lang');
const BASE = 'https://github.com/tesseract-ocr/tessdata_fast/raw/main/';
const MIN = 1_000_000;   // eng ~4 MB, por ~2 MB; di bawah 1 MB berarti rusak/terpotong
fs.mkdirSync(DIR, { recursive: true });

function get(url, hops = 0) {
  return new Promise((resolve, reject) => {
    https.get(url, { headers: { 'User-Agent': 'aportil-setup' } }, res => {
      if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location && hops < 5) {
        res.resume(); return resolve(get(new URL(res.headers.location, url).href, hops + 1));
      }
      if (res.statusCode !== 200) { res.resume(); return reject(new Error('HTTP ' + res.statusCode)); }
      const chunks = []; res.on('data', c => chunks.push(c)); res.on('end', () => resolve(Buffer.concat(chunks)));
    }).on('error', reject).setTimeout(60000, function () { this.destroy(new Error('timeout')); });
  });
}

(async () => {
  let bad = 0;
  for (const l of ['eng', 'por']) {
    const file = path.join(DIR, l + '.traineddata');
    const size = fs.existsSync(file) ? fs.statSync(file).size : 0;
    if (size >= MIN) { console.log(`[OK ] ${l}.traineddata sudah ada (${(size / 1048576).toFixed(1)} MB)`); continue; }
    process.stdout.write(`[ .. ] mengunduh ${l}.traineddata ... `);
    try {
      const buf = await get(BASE + l + '.traineddata');
      if (buf.length < MIN) throw new Error('ukuran tidak wajar (' + buf.length + ' byte)');
      fs.writeFileSync(file + '.tmp', buf); fs.renameSync(file + '.tmp', file);
      console.log(`selesai (${(buf.length / 1048576).toFixed(1)} MB)`);
    } catch (e) { bad++; console.log('GAGAL: ' + e.message); }
  }
  if (bad) { console.log('\nBeberapa file gagal. Cek internet, atau unduh manual dari:\n  ' + BASE + 'eng.traineddata\n  ' + BASE + 'por.traineddata\nlalu simpan ke folder lang/'); process.exit(1); }
  console.log('\nSelesai. Jalankan ulang server: node server.js');
})();