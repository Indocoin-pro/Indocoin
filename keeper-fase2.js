// ═══════════════════════════════════════════════════════════════
//  KEEPER JALUR PEMBUKA — FASE 2 (proses terpisah, tidak menyentuh keeper fase 1)
//  Mengerjakan: Jalur 2 (Harga Naik)
//  Jalankan dari /root/keeper :  pm2 start keeper-fase2.js --name keeper2
//  Memakai .env yang sama dengan keeper fase 1 (KEEPER_PK, RPC_URL).
//
//  Aturan Jalur 2 (disepakati):
//    - tiap hari 00:00 WIB dihitung "kenaikan likuiditas" hari sebelumnya
//      = selisih bersih USDT yang masuk lewat jual-beli di pool (USDT masuk - USDT keluar).
//      Penambahan LP oleh Dev tidak dihitung.
//    - hanya `persen` (default 10%) dari kenaikan itu yang dibuka, dibagi RATA
//      ke maksimal `slot` (default 100) peserta pertama yang menekan IKUT di Jalur 2 (kontrak JalurIkut)
//      dan masih punya sisa vesting.
//    - kalau hari itu tidak naik: tidak ada pembukaan.
//    - jumlah dibayar dalam INDC sesuai harga acuan, dibatasi sisa vesting tiap member (oleh kontrak).
// ═══════════════════════════════════════════════════════════════
const fs = require('fs');
try { require('dotenv').config({ path: (process.env.KEEPER_DIR || process.cwd()) + '/.env' }); } catch (e) {}
try { require('fs').readFileSync((process.env.KEEPER_DIR || process.cwd()) + '/.env', 'utf8').split('\n').forEach((l) => { const m = l.match(/^\s*([A-Za-z_0-9]+)\s*=\s*(.*?)\s*$/); if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^["']|["']$/g, ''); }); } catch (e) {}   // .env dibaca sendiri; mengisi variabel yang kosong/belum ada (pm2 bisa menyimpan RPC_URL kosong)
const { ethers } = require('ethers');

// RPC gratis dipakai LEBIH DULU; Alchemy (RPC_URL) hanya cadangan terakhir, supaya tagihan/kuota Alchemy tidak bisa melumpuhkan keeper.
// Bila ingin Alchemy didahulukan lagi, isi RPC_DULU=alchemy di .env.
const RPC_GRATIS = ['https://bsc-dataseed1.binance.org', 'https://bsc-rpc.publicnode.com', 'https://bsc-dataseed.bnbchain.org', 'https://bsc-dataseed1.defibit.io', 'https://bsc-dataseed2.binance.org', 'https://binance.llamarpc.com'];
const RPCS = (process.env.RPC_DULU === 'alchemy' ? [process.env.RPC_URL, ...RPC_GRATIS] : [...RPC_GRATIS, process.env.RPC_URL]).filter(Boolean);
const JALUR = '0x293ae0d56583D2acd7dca4a62c0DF84923c259d6';
const PAIR = '0x4dC1211BD4b2C72adE9328Fc3E2459C7be0784b1';
const NEW = '0xd87DA6BaF2C127f93b7215Ae527D5785292DdD41';
const IKUT = '0x9Cb26260B418D61bE68aa21a61721EB8c61093bD';
const STATE_FILE = process.env.STATE_FILE2 || './keeper2-state.json';
const MAX_SPAN = Number(process.env.MAX_SPAN || 60000);          // maks blok dibaca per paket; kemajuan disimpan tiap paket
const BUDGET_MS = Number(process.env.SCAN_BUDGET_MS || 240000);   // maks waktu satu langkah menyusul per siklus
const STEP_MS = Number(process.env.STEP_MS || 480000);            // batas waktu satu langkah siklus (supaya tidak macet selamanya)
const RPC_MS = Number(process.env.RPC_MS || 30000);               // batas waktu satu panggilan getLogs
const CHUNK = 10;                 // batas getLogs paket gratis Alchemy
const LOOP_MS = Number(process.env.LOOP_MS || 600 * 1000);   // siklus tiap 10 menit (hemat CU Alchemy)
const JAM_HITUNG = 10 * 60;       // jalan setelah 00:10 WIB (keeper fase 1 jalan 00:02, supaya nonce tidak tabrakan)

const ABI_JALUR = [
  'function kredit(address user,uint8 jalur,uint256 jumlah,bytes32 ref)',
  'function kreditBatch(address[] users,uint8 jalur,uint256[] jumlah,bytes32[] refs)',
  'function refDipakai(bytes32) view returns (bool)',
  'function hak(address) view returns (uint256)',
  'function hargaRef() view returns (uint256)',
  'function aktif(uint256) view returns (bool)',
  'function param(uint8,bytes32) view returns (uint256)'
];
const ABI_IKUT = [
  'function ikut(uint8,address) view returns (bool)',
  'function jumlah(uint8) view returns (uint256)',
  'function daftar(uint8,uint256) view returns (address)'
];
const ABI_PAIR = [
  'event Swap(address indexed sender,uint256 amount0In,uint256 amount1In,uint256 amount0Out,uint256 amount1Out,address indexed to)',
  'function token0() view returns (address)'
];

const E18 = ethers.BigNumber.from(10).pow(18);
const BPS = ethers.BigNumber.from(10000);
const b = (x) => ethers.BigNumber.from(x);
const key = (s) => ethers.utils.formatBytes32String(s);
const log = (...a) => console.log(new Date().toISOString(), ...a);
const wibDay = (ts) => Math.floor((ts + 7 * 3600) / 86400);

if (!process.env.KEEPER_PK) { console.error('KEEPER_PK belum diisi'); process.exit(1); }
const provider = new ethers.providers.FallbackProvider(
  RPCS.map((u, i) => ({ provider: new ethers.providers.StaticJsonRpcProvider(u, 56), priority: i + 1, weight: 1, stallTimeout: 1500 })), 1);
const wallet = new ethers.Wallet(process.env.KEEPER_PK, provider);
// getLogs hanya bisa lewat Alchemy (RPC gratis menolak getLogs); semua bacaan lain tetap lewat RPC gratis supaya hemat CU
const providerLog = process.env.RPC_URL ? new ethers.providers.StaticJsonRpcProvider(process.env.RPC_URL, 56) : provider;
const jalur = new ethers.Contract(JALUR, ABI_JALUR, wallet);
// pembacaan langsung (tanpa FallbackProvider) untuk cek ref; lempar error bila 3x gagal
const jalurBacaDaftar = RPCS.slice(0, 5).map((u) => new ethers.Contract(JALUR, ABI_JALUR, new ethers.providers.StaticJsonRpcProvider(u, 56)));
async function refPakai(ref) {
  let err;
  for (let k = 0; k < 5; k++) { try { return await jalurBacaDaftar[k % jalurBacaDaftar.length].refDipakai(ref); } catch (e) { err = e; await new Promise((r) => setTimeout(r, 300)); } }
  throw err;
}
const pair = new ethers.Contract(PAIR, ABI_PAIR, provider);
const ikutC = new ethers.Contract(IKUT, ABI_IKUT, provider);
// aturan IKUT: masa 7 hari, jeda 24 jam, saldo vesting minimal 500 INDC (lihat keeper-aturan.js)
const aturan = require('./keeper-aturan.js')({ provider, logProvider: providerLog, jalur, stateFile: process.env.STATE_IKUT || './ikut-state.json', log, bacaSaja: true });

// ---------- state ----------
let S = { lastPair: 0, net: {}, lastJ2: 0, j2Plan: null };
function load() { try { S = Object.assign(S, JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'))); } catch (e) {} }
function save() { fs.writeFileSync(STATE_FILE, JSON.stringify(S)); }

async function logsChunked(contract, filter, from, to) {
  // ukuran paket adaptif: mulai besar (cepat menyusul), turun bila RPC menolak, minimal CHUNK
  const out = []; let size = Number(process.env.CHUNK_MAX || 2000); let f = from;
  if (to - from > 5000) log('menyusul', to - from + 1, 'blok untuk', (filter && filter.address) || 'event');
  while (f <= to) {
    const t = Math.min(f + size - 1, to);
    try { out.push(...await Promise.race([contract.connect(providerLog).queryFilter(filter, f, t), new Promise((_, rej) => setTimeout(() => rej(new Error('getLogs lambat')), RPC_MS))])); f = t + 1; }
    catch (e) { if (size > CHUNK) { size = Math.max(CHUNK, Math.floor(size / 2)); continue; } throw e; }
  }
  return out;
}
async function send(tx) { const r = await tx; await r.wait(); return r; }

// ---------- catat selisih USDT bersih per hari WIB dari event Swap ----------
const cacheBlok = {};
async function waktuBlok(n) { if (!cacheBlok[n]) { cacheBlok[n] = (await provider.getBlock(n)).timestamp; const k = Object.keys(cacheBlok); if (k.length > 200) delete cacheBlok[k[0]]; } return cacheBlok[n]; }
async function scanSwap(head) {
  if (!S.lastPair) S.lastPair = head - 5;
  const t0 = (await pair.token0()).toLowerCase() === NEW.toLowerCase();   // true: INDC token0, USDT token1
  const mulai0 = Date.now();
  while (S.lastPair < head) {
  const akhir = Math.min(head, S.lastPair + MAX_SPAN);
  const evs = await logsChunked(pair, pair.filters.Swap(), S.lastPair + 1, akhir);
  for (const ev of evs) {
    const a = ev.args;
    const usdtIn = t0 ? a.amount1In : a.amount0In;
    const usdtOut = t0 ? a.amount1Out : a.amount0Out;
    const d = String(wibDay(await waktuBlok(ev.blockNumber)));
    S.net[d] = b(S.net[d] || 0).add(usdtIn).sub(usdtOut).toString();
  }
  S.lastPair = akhir; save();
  if (Date.now() - mulai0 > BUDGET_MS) break;
  }
  if (S.lastPair < head) throw new Error('data swap belum menyusul sampai blok terbaru');
  // rapikan hari lama
  const hariIni = wibDay(Math.floor(Date.now() / 1000));
  Object.keys(S.net).forEach((d) => { if (Number(d) < hariIni - 10) delete S.net[d]; });
}

// ---------- Jalur 2: dihitung sekali per hari ----------
// kirim kredit J2 ke peserta yang belum menerima; yang gagal (mis. gas habis) diulang di siklus berikutnya

// ---------- batas per akun per hari (jalur kredit) ----------
// Param 'batasAkun' tiap jalur (INDC baru per akun per hari), diatur di Panel Dev. 0 = tanpa batas.
// Dicatat per hari WIB di berkas lokal; kredit yang melebihi batas dipotong, yang sudah penuh dilewati.
const AKUN_FILE = process.env.AKUN_FILE || './batas-akun2.json';
function akunBaca() { const h = wibDay(Math.floor(Date.now() / 1000)); try { const o = JSON.parse(fs.readFileSync(AKUN_FILE, 'utf8')); if (o.day === h) return o; } catch (e) {} return { day: h, v: {} }; }
function akunTulis(o) { try { fs.writeFileSync(AKUN_FILE, JSON.stringify(o)); } catch (e) {} }
const akunKunci = (j, u) => j + ':' + String(u).toLowerCase();
async function terapkanBatasAkun(items, todo) {
  const A = akunBaca(); const cap = {}; const lolos = []; const lokal = {};   // lokal: jumlah akun yang sama di daftar ini
  for (const i of todo) {
    const it = items[i];
    if (cap[it.j] === undefined) { try { cap[it.j] = await jalur.param(it.j, key('batasAkun')); } catch (e) { cap[it.j] = b(0); } }
    const c = cap[it.j];
    if (c.isZero()) { lolos.push(i); continue; }
    const kk = akunKunci(it.j, it.user);
    const pakai = b(A.v[kk] || '0').add(lokal[kk] || b(0));
    const sisa = c.gt(pakai) ? c.sub(pakai) : b(0);
    if (sisa.isZero()) { log('batas akun jalur', it.j, it.user, 'sudah penuh hari ini, dilewati'); continue; }
    if (it.amt.gt(sisa)) { log('batas akun jalur', it.j, it.user, 'dipotong ke', ethers.utils.formatUnits(sisa, 18)); items[i] = Object.assign({}, it, { amt: sisa }); }
    lokal[kk] = (lokal[kk] || b(0)).add(items[i].amt);
    lolos.push(i);
  }
  return lolos;
}
function catatAkun(it) { if (it.ekstra) catatNilai(it); const A = akunBaca(); const k = akunKunci(it.j, it.user); A.v[k] = b(A.v[k] || '0').add(it.amt).toString(); akunTulis(A); }

// ---------- batas NILAI vesting (jalur 1; jalur lain menyusul satu per satu) ----------
// Nilai vesting member = hak di kontrak x patokan (param jalur1/patokan, 1e18 USDT; kosong = $0,02).
// Tiap kredit memakai nilai = INDC x harga. Bagian di atas patokan dicatat sebagai 'ekstra' di berkas lokal.
// Kredit dipotong/dihentikan bila nilai kredit melebihi sisa (hak x patokan - ekstra).
const NILAI_FILE = process.env.NILAI_FILE || './nilai-state.json';
const NILAI_JALUR = [1, 2, 3, 4, 6, 8, 9];   // semua jalur kredit; jatah nilai dipakai bersama
function nilaiBaca() { try { return JSON.parse(fs.readFileSync(NILAI_FILE, 'utf8')); } catch (e) { return { v: {} }; } }
function nilaiTulis(o) { try { fs.writeFileSync(NILAI_FILE, JSON.stringify(o)); } catch (e) {} }
async function patokanUsd() { const p = await jalur.param(1, key('patokan')); return p.isZero() ? b('20000000000000000') : p; }
async function terapkanBatasNilai(items, todo) {
  const N = nilaiBaca(); const pat = await patokanUsd(); const lolos = []; const lokal = {};
  let harga0 = b(0); try { harga0 = await jalur.hargaRef(); } catch (e) {}
  for (const i of todo) {
    const it = items[i];
    const harga = it.harga || harga0;
    if (!NILAI_JALUR.includes(it.j) || harga.isZero()) { lolos.push(i); continue; }
    const k = String(it.user).toLowerCase();
    const hak = await jalur.hak(it.user);
    const pakai = b(N.v[k] || '0').add(lokal[k] || b(0));
    const nilaiHak = hak.mul(pat).div(E18);
    const sisa = nilaiHak.gt(pakai) ? nilaiHak.sub(pakai) : b(0);
    let amt = it.amt;
    if (amt.mul(harga).div(E18).gt(sisa)) amt = sisa.mul(E18).div(harga);
    if (amt.isZero()) { log('nilai vesting habis jalur', it.j, it.user, ', dilewati'); continue; }
    if (amt.lt(it.amt)) log('nilai vesting jalur', it.j, it.user, 'dipotong ke', ethers.utils.formatUnits(amt, 18));
    const ekstra = harga.gt(pat) ? amt.mul(harga.sub(pat)).div(E18) : b(0);
    items[i] = Object.assign({}, it, { amt, ekstra });
    lokal[k] = (lokal[k] || b(0)).add(amt.mul(harga).div(E18));
    lolos.push(i);
  }
  return lolos;
}
function catatNilai(it) { const N = nilaiBaca(); const k = String(it.user).toLowerCase(); N.v[k] = b(N.v[k] || '0').add(it.ekstra).toString(); nilaiTulis(N); }

// kredit banyak peserta sekaligus (kreditBatch, dikelompokkan per jalur, maks BATCH per transaksi).
// items: [{user,j,amt,ref}]. Mengembalikan Set indeks yang GAGAL (akan diulang). Kelompok yang gagal dicoba satu per satu.
const BATCH = 25;
async function krBatch(items) {
  const gagal = new Set(); const todo = []; const lihat = new Set();
  for (let i = 0; i < items.length; i++) {
    if (lihat.has(items[i].ref)) continue; lihat.add(items[i].ref);   // ref kembar dalam satu daftar: cukup sekali
    try { if (await refPakai(items[i].ref)) continue; } catch (e) { log('cek ref gagal, ditunda', items[i].user, e.reason || e.message); gagal.add(i); continue; }
    todo.push(i);
  }
  todo.splice(0, todo.length, ...(await terapkanBatasAkun(items, todo)));
  todo.splice(0, todo.length, ...(await terapkanBatasNilai(items, todo)));
  const grup = {};
  for (const i of todo) (grup[items[i].j] = grup[items[i].j] || []).push(i);
  for (const j of Object.keys(grup)) {
    for (let s = 0; s < grup[j].length; s += BATCH) {
      const idx = grup[j].slice(s, s + BATCH);
      let okBatch = false;
      if (idx.length > 1) {
        try {
          await send(jalur.kreditBatch(idx.map((i) => items[i].user), Number(j), idx.map((i) => items[i].amt), idx.map((i) => items[i].ref)));
          okBatch = true; log('batch jalur', j, idx.length, 'peserta'); idx.forEach((i) => catatAkun(items[i]));
        } catch (e) { log('batch gagal, coba satu-satu', j, idx.length, e.reason || e.message); }
      }
      if (okBatch) continue;
      for (const i of idx) {
        const it = items[i];
        try { await send(jalur.kredit(it.user, it.j, it.amt, it.ref)); catatAkun(it); }
        catch (e) {
          let sudah = false; try { sudah = await refPakai(it.ref); } catch (x) {}
          if (sudah) log('ref sudah dipakai, dianggap selesai', it.j, it.user);
          else { log('kredit gagal jalur', it.j, it.user, e.reason || e.message); gagal.add(i); }
        }
      }
    }
  }
  return gagal;
}

async function kirimJ2(today) {
  const P = S.j2Plan; const each = b(P.each);
  const items = P.sisa.map((u) => ({ user: u, j: 2, amt: each, ref: ethers.utils.id('J2:' + P.day + ':' + u) }));
  const g = await krBatch(items);
  const sisa = [];
  items.forEach((it, i) => { if (g.has(i)) sisa.push(it.user); else log('J2', it.user, ethers.utils.formatUnits(each, 18)); });
  P.sisa = sisa;
  if (!sisa.length) { S.lastJ2 = today; log('J2 selesai hari', P.day); }
  else if (++P.coba >= 720) { S.lastJ2 = today; log('J2 menyerah', sisa.length, 'peserta'); }
}

async function hitungJ2(today) {
  if (S.lastJ2 === today) return;
  const day = today - 1;
  // ditahan dari Panel Dev (param 2/tahan = 1): tidak ada eksekusi; hari ini dilewati, tidak dibayar belakangan
  if ((await jalur.param(2, key('tahan'))).gt(0)) {
    if (S.j2TahanLog !== today) { log('J2 ditahan (Panel Dev), hari', day, 'dilewati'); S.j2TahanLog = today; }
    S.j2Plan = null; S.lastJ2 = today; return;
  }
  if (S.j2Plan && S.j2Plan.day === day && S.j2Plan.sisa.length) { await kirimJ2(today); return; }
  if (!(await jalur.aktif(2))) { log('J2 mati, dilewati'); S.lastJ2 = today; return; }
  const net = b(S.net[String(day)] || 0);
  const persen = await jalur.param(2, key('persen'));
  const slot = (await jalur.param(2, key('slot'))).toNumber() || 100;
  const price = await jalur.hargaRef();
  if (price.isZero()) { log('J2: hargaRef kosong, ditunda'); return; }
  if (net.lte(0)) { log('J2 hari', day, 'tidak naik (net USDT', ethers.utils.formatUnits(net, 18) + '), tidak ada pembukaan'); S.lastJ2 = today; return; }

  // peserta: yang IKUT Jalur 2, masih dalam masa 7 hari, saldo vesting >= minimum; urut waktu mulai periode ikut
  try { await aturan.segarkan(); } catch (e) { log('IKUT segarkan gagal:', e.message); }
  const kandidat = [];
  const n = (await ikutC.jumlah(2)).toNumber();
  for (let i = 0; i < n; i++) {
    const u = await ikutC.daftar(2, i);
    if (await aturan.layak(2, u)) kandidat.push({ u, m: aturan.mulai(2, u), i });
  }
  kandidat.sort((a, b) => a.m - b.m || a.i - b.i);
  const layak = kandidat.slice(0, slot).map((x) => x.u);
  if (!layak.length) { log('J2: belum ada peserta'); S.lastJ2 = today; return; }

  const totalUsdt = net.mul(persen).div(BPS);
  const totalIndc = totalUsdt.mul(E18).div(price);
  const each = totalIndc.div(layak.length);
  log('J2 hari', day, 'net USDT', ethers.utils.formatUnits(net, 18), '| dibuka', ethers.utils.formatUnits(totalIndc, 18), 'INDC | peserta', layak.length);
  S.j2Plan = { day, each: each.toString(), sisa: layak, coba: 0 };
  await kirimJ2(today);
}


// ---------- gas: bila BNB keeper habis, berhenti mencoba (tidak menghitung gagal); lanjut otomatis setelah diisi ----------
const GAS_MIN = ethers.utils.parseEther(process.env.GAS_MIN || '0.0015');
let gasHabis = false;
async function gasCukup() {
  try {
    const bal = await provider.getBalance(wallet.address); const ok = bal.gte(GAS_MIN);
    if (!ok && !gasHabis) log('GAS HABIS: keeper menunggu BNB diisi', ethers.utils.formatEther(bal));
    if (ok && gasHabis) { log('GAS TERISI: kerja dilanjutkan', ethers.utils.formatEther(bal)); }
    gasHabis = !ok; return ok;
  } catch (e) { return true; }
}
async function siklus() {
  const head = await provider.getBlockNumber();
  let scanOk = false;
  try { await scanSwap(head); save(); scanOk = true; } catch (e) { log('scanSwap gagal:', e.reason || e.message); }
  const nowS = Math.floor(Date.now() / 1000);
  const detik = (nowS + 7 * 3600) % 86400;
  if (detik >= JAM_HITUNG && scanOk && await gasCukup()) {      // hitung J2 hanya bila data swap sudah lengkap
    const today = wibDay(nowS);
    // susul hari yang terlewat (maks 3 hari ke belakang); ref per hari mencegah kredit ganda
    for (let t = Math.max((S.lastJ2 || 0) + 1, today - 3); t <= today; t++) {
      if (t < today) log('J2 menyusul untuk hari', t - 1);
      try { await hitungJ2(t); } catch (e) { log('J2 gagal:', e.reason || e.message); break; }
      if (S.lastJ2 < t) break;
    }
  }
  save();
}

(async () => {
  load();
  log('keeper fase 2 jalan sebagai', wallet.address);
  for (;;) {
    try { await siklus(); } catch (e) { log('siklus error:', e.reason || e.message); }
    await new Promise((r) => setTimeout(r, LOOP_MS));
  }
})();
