// ═══════════════════════════════════════════════════════════════
//  JALUR FEED — pembaca pusat data Jalur Pembuka (numpang di bot-feed-server.js)
//  GET /api/jalur-publik            -> status, parameter, tukar, pool (dibaca VPS tiap 30 detik)
//  GET /api/jalur-akun?address=0x.. -> hak, klaimable, saldo INDC lama, LP, antrean, ikut (cache 15 detik)
//  Semua pembacaan digabung jadi SATU panggilan (Multicall3) supaya hemat RPC.
//  Hanya MEMBACA blockchain, tidak ada kunci/transaksi di sini.
// ═══════════════════════════════════════════════════════════════
const fs = require('fs');
const { ethers } = require('ethers');

const JALUR = '0x293ae0d56583D2acd7dca4a62c0DF84923c259d6';
const IKUT  = '0x9Cb26260B418D61bE68aa21a61721EB8c61093bD';
const OLD   = '0xD772c96e1beFd2ea9C9a83182c71f4d32f306571';
const PAIR  = '0x4dC1211BD4b2C72adE9328Fc3E2459C7be0784b1';
const USDT  = '0x55d398326f99059fF775485246999027B3197955';
const MC    = '0xcA11bde05977b3631167028862bE2a173976CA11';
const IKUT_JALUR = [1, 2, 3, 4, 6, 8, 9];
const TUKAR = [5, 10, 11];
const PARAM = [[1,'persen'],[1,'maksUpline'],[1,'patokan'],[2,'persen'],[2,'slot'],[3,'persen'],[3,'tenor3'],[3,'tenor6'],[3,'tenor12'],[4,'persen'],[5,'persenPool'],[5,'batasRp'],[5,'jangkar'],[6,'persen'],[6,'hari'],[7,'batasRp'],[8,'persen'],[8,'hari'],[9,'persen'],[10,'jangkar'],[10,'batasRp'],[11,'batasRp']];

const PUBLIK_MS = 30 * 1000;
const AKUN_TTL = 15 * 1000;

const iJalur = new ethers.utils.Interface([
  'function aktif(uint256) view returns (bool)', 'function param(uint8,bytes32) view returns (uint256)',
  'function maxSlot(uint256) view returns (uint256)', 'function maxPerOrang(uint256) view returns (uint256)',
  'function jedaHari(uint256) view returns (uint256)', 'function rasioTetap(uint256) view returns (uint256)', 'function rasioMin(uint256) view returns (uint256)',
  'function hargaRef() view returns (uint256)', 'function lpBonusBps() view returns (uint256)', 'function lpKunci() view returns (uint256)', 'function rasioHak() view returns (uint256)',
  'function hak(address) view returns (uint256)', 'function klaimable(address) view returns (uint256)', 'function antri(uint8,address) view returns (uint256)',
]);
const iIkut = new ethers.utils.Interface(['function totalIkut(uint8) view returns (uint256)', 'function ikut(uint8,address) view returns (bool)', 'function urutan(uint8,address) view returns (uint256)']);
const iErc = new ethers.utils.Interface(['function balanceOf(address) view returns (uint256)', 'function totalSupply() view returns (uint256)']);
const iPair = new ethers.utils.Interface(['function getReserves() view returns (uint112,uint112,uint32)', 'function token0() view returns (address)']);
const iMc = new ethers.utils.Interface(['function aggregate3(tuple(address target,bool allowFailure,bytes callData)[] calls) payable returns (tuple(bool success,bytes returnData)[] returnData)']);

// ---- RPC: yang gratis dulu, Alchemy (dari .env keeper) paling akhir ----
const RPCS = ['https://bsc-dataseed1.binance.org', 'https://bsc-dataseed2.binance.org', 'https://bsc-rpc.publicnode.com', 'https://bsc-dataseed3.binance.org', 'https://binance.llamarpc.com'];
try {
  const env = fs.readFileSync(process.env.JALUR_ENV || '/root/keeper/.env', 'utf8');
  const m = env.split('\n').find((l) => /^RPC\s*=/.test(l));
  if (m) RPCS.push(m.split('=').slice(1).join('=').trim().replace(/^["']|["']$/g, ''));
} catch (e) {}
const provs = RPCS.map((u) => new ethers.providers.StaticJsonRpcProvider(u, 56));
let mulai = 0;
const batas = (p, ms) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error('lambat')), ms))]);

// calls: [{ to, i (Interface), f (nama fungsi), a (argumen) }] -> array hasil (undefined bila gagal)
async function multi(calls) {
  const data = iMc.encodeFunctionData('aggregate3', [calls.map((c) => ({ target: c.to, allowFailure: true, callData: c.i.encodeFunctionData(c.f, c.a || []) }))]);
  let err;
  for (let k = 0; k < provs.length; k++) {
    const p = provs[(mulai + k) % provs.length];
    try {
      const raw = await batas(p.call({ to: MC, data }), 9000);
      const out = iMc.decodeFunctionResult('aggregate3', raw)[0];
      mulai = (mulai + k) % provs.length;
      return out.map((o, n) => { if (!o.success) return undefined; try { return calls[n].i.decodeFunctionResult(calls[n].f, o.returnData); } catch (e) { return undefined; } });
    } catch (e) { err = e; }
  }
  throw err || new Error('semua RPC gagal');
}
const S = (v) => (v === undefined ? undefined : v.toString());

// ---- DATA PUBLIK ----
let publik = null;
async function segarkanPublik() {
  const c = [];
  const add = (to, i, f, a) => { c.push({ to, i, f, a }); return c.length - 1; };
  const idx = { tot: {}, aktif: {}, p: {}, t: {} };
  IKUT_JALUR.forEach((j) => { idx.tot[j] = add(IKUT, iIkut, 'totalIkut', [j]); });
  for (let j = 1; j <= 11; j++) idx.aktif[j] = add(JALUR, iJalur, 'aktif', [j]);
  PARAM.forEach(([j, k]) => { idx.p[j + k] = add(JALUR, iJalur, 'param', [j, ethers.utils.formatBytes32String(k)]); });
  TUKAR.forEach((j) => { idx.t[j] = [add(JALUR, iJalur, 'maxSlot', [j]), add(JALUR, iJalur, 'maxPerOrang', [j]), add(JALUR, iJalur, 'jedaHari', [j]), add(JALUR, iJalur, 'rasioTetap', [j]), add(JALUR, iJalur, 'rasioMin', [j])]; });
  const iRes = add(PAIR, iPair, 'getReserves'), iT0 = add(PAIR, iPair, 'token0'), iTs = add(PAIR, iErc, 'totalSupply');
  const iHr = add(JALUR, iJalur, 'hargaRef'), iLb = add(JALUR, iJalur, 'lpBonusBps'), iLk = add(JALUR, iJalur, 'lpKunci'), iRh = add(JALUR, iJalur, 'rasioHak');
  const r = await multi(c);
  const g = (n) => (r[n] === undefined ? undefined : r[n][0]);
  const d = { ok: true, t: Math.floor(Date.now() / 1000), tot: {}, aktif: {}, p: {}, tukar: {} };
  IKUT_JALUR.forEach((j) => { const v = g(idx.tot[j]); if (v !== undefined) d.tot[j] = Number(v); });
  for (let j = 1; j <= 11; j++) { const v = g(idx.aktif[j]); if (v !== undefined) d.aktif[j] = !!v; }
  PARAM.forEach(([j, k]) => { const v = g(idx.p[j + k]); if (v !== undefined) d.p[j + k] = S(v); });
  TUKAR.forEach((j) => { const v = idx.t[j].map(g); if (v.every((x) => x !== undefined)) d.tukar[j] = { slot: S(v[0]), max: S(v[1]), jeda: S(v[2]), tetap: S(v[3]), min: S(v[4]) }; });
  if (r[iRes] !== undefined && r[iT0] !== undefined && r[iTs] !== undefined) {
    const t0 = String(r[iT0][0]).toLowerCase();
    d.pair = { rU: S(t0 === USDT.toLowerCase() ? r[iRes][0] : r[iRes][1]), ts: S(r[iTs][0]) };
  }
  if (g(iHr) !== undefined) d.hr = S(g(iHr));
  if (g(iLb) !== undefined) d.lpBps = S(g(iLb));
  if (g(iLk) !== undefined) d.lpKunci = S(g(iLk));
  if (g(iRh) !== undefined) d.rasioHak = S(g(iRh));
  // data lama yang kali ini gagal dibaca dipertahankan dari bacaan sebelumnya
  if (publik) {
    for (const k of ['tot', 'aktif', 'p', 'tukar']) for (const x of Object.keys(publik[k] || {})) if (d[k][x] === undefined) d[k][x] = publik[k][x];
    for (const k of ['pair', 'hr', 'lpBps', 'lpKunci', 'rasioHak']) if (d[k] === undefined && publik[k] !== undefined) d[k] = publik[k];
  }
  publik = d;
}
async function putarPublik() {
  try { await segarkanPublik(); } catch (e) { console.log('[jalur-feed] publik gagal:', e.message); }
  setTimeout(putarPublik, PUBLIK_MS);
}
putarPublik();

// ---- DATA PER WALLET ----
// Waktu mulai/akhir masa ikut dibaca dari catatan keeper (ikut-state.json), supaya HP member tidak perlu membaca riwayat blockchain.
const IKUT_STATE = process.env.IKUT_STATE_FILE || '/root/keeper/ikut-state.json';
let ikutCache = { m: 0, rec: {} };
function rwAkun(a) {
  try {
    const st = fs.statSync(IKUT_STATE);
    if (st.mtimeMs !== ikutCache.m) ikutCache = { m: st.mtimeMs, rec: JSON.parse(fs.readFileSync(IKUT_STATE, 'utf8')).rec || {} };
  } catch (e) { return undefined; }
  const out = {}; const k = a.toLowerCase();
  IKUT_JALUR.forEach((j) => { const r = ikutCache.rec[j + ':' + k]; if (r && r.mulai) out[j] = { mulai: r.mulai, akhir: r.akhir || 0 }; });
  return out;
}
const akunCache = new Map();
async function bacaAkun(a, segar) {
  const key = a.toLowerCase();
  const ada = segar ? null : akunCache.get(key);
  if (ada && Date.now() - ada.at < AKUN_TTL) return ada.d;
  if (ada && ada.p) return ada.p;
  const p = (async () => {
    const c = [
      { to: JALUR, i: iJalur, f: 'hak', a: [a] }, { to: JALUR, i: iJalur, f: 'klaimable', a: [a] },
      { to: OLD, i: iErc, f: 'balanceOf', a: [a] }, { to: PAIR, i: iErc, f: 'balanceOf', a: [a] },
    ];
    TUKAR.forEach((j) => c.push({ to: JALUR, i: iJalur, f: 'antri', a: [j, a] }));
    IKUT_JALUR.forEach((j) => { c.push({ to: IKUT, i: iIkut, f: 'ikut', a: [j, a] }); c.push({ to: IKUT, i: iIkut, f: 'urutan', a: [j, a] }); });
    const r = await multi(c);
    // angka inti wajib ada; kalau tidak, anggap gagal supaya halaman memakai bacaan langsung
    if ([0, 1, 2, 3].some((n) => r[n] === undefined)) throw new Error('bacaan akun belum lengkap');
    const d = { ok: true, t: Math.floor(Date.now() / 1000), hak: S(r[0][0]), klaim: S(r[1][0]), old: S(r[2][0]), lp: S(r[3][0]), antri: {}, ikut: {}, urut: {}, rw: rwAkun(a) };
    let n = 4;
    TUKAR.forEach((j) => { if (r[n] !== undefined) d.antri[j] = S(r[n][0]); n++; });
    IKUT_JALUR.forEach((j) => { if (r[n] !== undefined) d.ikut[j] = !!r[n][0]; if (r[n + 1] !== undefined) d.urut[j] = Number(r[n + 1][0]); n += 2; });
    return d;
  })();
  akunCache.set(key, { at: 0, p });
  try {
    const d = await p;
    akunCache.set(key, { at: Date.now(), d });
    if (akunCache.size > 5000) akunCache.clear();
    return d;
  } catch (e) { akunCache.delete(key); throw e; }
}

// ---- ROUTE ----
function kirim(res, code, obj) { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); }
function handle(req, res) {
  if (req.method !== 'GET') return false;
  if (req.url.startsWith('/api/jalur-publik')) {
    if (!publik) kirim(res, 503, { ok: false, error: 'belum siap' }); else kirim(res, 200, publik);
    return true;
  }
  if (req.url.startsWith('/api/jalur-akun')) {
    let a = '';
    try { a = new URL(req.url, 'http://x').searchParams.get('address') || ''; } catch (e) {}
    if (!ethers.utils.isAddress(a)) { kirim(res, 400, { ok: false, error: 'alamat salah' }); return true; }
    bacaAkun(a, req.url.includes('fresh=1')).then((d) => kirim(res, 200, d)).catch((e) => kirim(res, 503, { ok: false, error: e.message }));
    return true;
  }
  return false;
}
module.exports = { handle };
