// Aturan keputusan verifikasi dokumen dari teks OCR. Dipisah agar bisa diuji.
const norm = s => String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
const plain = s => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toUpperCase();   // buang aksen: REPÚBLICA -> REPUBLICA

/** true jika `needle` ada di `hay` dengan paling banyak `maxErr` karakter salah (OCR sering keliru 0/O, 1/I, 5/S). */
function fuzzyIncludes(hay, needle, maxErr = 1) {
  if (!needle) return false;
  if (hay.includes(needle)) return true;
  if (needle.length < 6) return false;
  for (let i = 0; i + needle.length <= hay.length; i++) {
    let err = 0;
    for (let j = 0; j < needle.length && err <= maxErr; j++) if (hay[i + j] !== needle[j]) err++;
    if (err <= maxErr) return true;
  }
  return false;
}

const KEYWORDS = ['REPUBLIKA', 'REPUBLICA', 'DEMOCRATICA', 'DEMOCRATIKA', 'TIMOR', 'LESTE', 'ELEITORAL', 'ELEITOR', 'CARTAUN', 'CARTAO', 'IDENTIDADE', 'BILHETE', 'STAE', 'CNE', 'NASAUN', 'SECRETARIADO', 'ADMINISTRACAO', 'TECNICO', 'NARAN', 'NOME', 'MORIS', 'NASCIMENTO', 'SIDADAUN', 'MORADA', 'VALIDADE'];

function decide(type, text, { number, name }) {
  const T = plain(text), reasons = []; let score = 0;
  if (type === 'pass') {
    const L = T.split('\n').map(l => l.replace(/[^A-Z0-9<]/g, '')).filter(l => l.length >= 40);
    let m = null;
    for (let i = 0; i < L.length - 1; i++) if (L[i][0] === 'P' && L[i + 1].length >= 44) { const b = L[i + 1].slice(0, 44); m = { number: b.slice(0, 9).replace(/</g, '') }; break; }
    if (!m) reasons.push('MRZ pasaporte la hetan');
    else { score += 3; if (fuzzyIncludes(norm(m.number), norm(number), 1) || norm(m.number) === norm(number)) score += 2; else reasons.push('Númeru pasaporte la hanesan'); }
  } else {
    const hits = KEYWORDS.filter(k => T.includes(k)).length; score += Math.min(hits, 3);
    if (hits < 2) reasons.push('Foto la hatudu kartaun Timor-Leste');
    if (norm(number).length >= 4 && fuzzyIncludes(norm(T), norm(number), norm(number).length >= 8 ? 1 : 0)) score += 2; else reasons.push('Númeru la hetan iha foto');
  }
  const parts = plain(name).split(/[^A-Z]+/).filter(w => w.length > 2);
  if (parts.length && parts.filter(w => T.includes(w)).length / parts.length >= 0.5) score += 2;
  else reasons.push('Naran la hanesan ho dokumentu');
  return { score, reasons, status: score >= 6 ? 'verified' : score >= 3 ? 'needs_review' : 'rejected' };
}
module.exports = { decide, fuzzyIncludes, norm };