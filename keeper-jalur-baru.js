// ═══════════════════════════════════════════════════════════════
//  KEEPER JALUR PEMBUKA — fase 1 (DRAF, belum diuji di mainnet)
//  Jalankan di VPS:  KEEPER_PK=0x... node keeper-jalur.js
//  (private key HANYA lewat environment variable, jangan ditulis di file)
//  ethers v5.   Cek:  node -e "console.log(require('ethers').version)"
//
//  Fase 1 mengerjakan: setHarga harian, jalur 5/10/11 (tukar),
//  jalur 1 (stake tim), jalur 3 (stake sendiri + tenor harian), jalur 6 (beli di pasar).
//  Belum: jalur 2 (harga naik), 4 (PPOB), 8 (Flex), 9 (Bazar) -> fase 2.
// ═══════════════════════════════════════════════════════════════
const fs = require('fs');
const { ethers } = require('ethers');
try { require('fs').readFileSync((process.env.KEEPER_DIR || process.cwd()) + '/.env', 'utf8').split('\n').forEach((l) => { const m = l.match(/^\s*([A-Za-z_0-9]+)\s*=\s*(.*?)\s*$/); if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^["']|["']$/g, ''); }); } catch (e) {}   // .env dibaca sendiri; mengisi variabel yang kosong/belum ada (pm2 bisa menyimpan RPC_URL kosong)

// RPC gratis dipakai LEBIH DULU; Alchemy (RPC_URL) hanya cadangan terakhir, supaya tagihan/kuota Alchemy tidak bisa melumpuhkan keeper.
// Bila ingin Alchemy didahulukan lagi, isi RPC_DULU=alchemy di .env.
const RPC_GRATIS = ['https://bsc-dataseed1.binance.org', 'https://bsc-rpc.publicnode.com', 'https://bsc-dataseed.bnbchain.org', 'https://bsc-dataseed1.defibit.io', 'https://bsc-dataseed2.binance.org', 'https://binance.llamarpc.com'];
const RPCS = (process.env.RPC_DULU === 'alchemy' ? [process.env.RPC_URL, ...RPC_GRATIS] : [...RPC_GRATIS, process.env.RPC_URL]).filter(Boolean);
const JALUR = '0x293ae0d56583D2acd7dca4a62c0DF84923c259d6';
const STAKING = '0x8f415dE5Be0E197009Fc579a6411A69773ec3943';
const REFERRAL = '0xde257f4C4fe50A650E7D7771ebe43a842CBE35D9';
const PAIR = '0x4dC1211BD4b2C72adE9328Fc3E2459C7be0784b1';
const NEW = '0xd87DA6BaF2C127f93b7215Ae527D5785292DdD41';
const IKUT = '0x9Cb26260B418D61bE68aa21a61721EB8c61093bD';   // catatan IKUT per jalur
const STATE_FILE = process.env.STATE_FILE || './keeper-state.json';
const MAX_SPAN = Number(process.env.MAX_SPAN || 60000);          // maks blok dibaca per paket; kemajuan disimpan tiap paket
const BUDGET_MS = Number(process.env.SCAN_BUDGET_MS || 240000);   // maks waktu satu langkah menyusul per siklus
const STEP_MS = Number(process.env.STEP_MS || 480000);            // batas waktu satu langkah siklus (supaya tidak macet selamanya)
const RPC_MS = Number(process.env.RPC_MS || 30000);               // batas waktu satu panggilan getLogs
const CHUNK = 10;            // blok per getLogs (batas paket gratis Alchemy)
const LOOP_MS = Number(process.env.LOOP_MS || 600 * 1000);   // siklus tiap 10 menit (hemat CU Alchemy)

const ABI_JALUR = [
  'function kredit(address user,uint8 jalur,uint256 jumlah,bytes32 ref)',
  'function kreditBatch(address[] users,uint8 jalur,uint256[] jumlah,bytes32[] refs)',
  'function proses(uint8 jalur,address[] users,uint256[] tokenLama,uint256 tokenLamaPerBaru)',
  'function setHarga(uint256 usdtPerIndc)',
  'function setMaxHarian(uint8 jalur,uint256 v)',
  'function hak(address) view returns (uint256)',
  'function refDipakai(bytes32) view returns (bool)',
  'function hargaRef() view returns (uint256)',
  'function aktif(uint256) view returns (bool)',
  'function param(uint8,bytes32) view returns (uint256)',
  'function antri(uint8,address) view returns (uint256)',
  'function terakhirTukar(uint8,address) view returns (uint256)',
  'function jedaHari(uint256) view returns (uint256)',
  'function maxSlot(uint256) view returns (uint256)',
  'function maxPerOrang(uint256) view returns (uint256)',
  'function rasioMin(uint256) view returns (uint256)',
  'function rasioTetap(uint256) view returns (uint256)',
  'event Antre(address indexed user,uint8 indexed jalur,uint256 tokenLama)'
];
const ABI_STAKING = [
  'event Staked(address indexed user,uint256 indexed id,uint256 usdt,uint256 X)',
  'function getStake(uint256) view returns (tuple(address user,uint8 tier,uint64 start,uint64 lockEnd,uint64 lastAccrual,uint256 usdt,uint256 X,uint256 bought,uint256 pendingNet,uint256 reservedLeft,uint256 cicilanDone,bool principalPaid,bool closedEmergency,bool emergencyReq,bool emergencyOk,bool noFee))',
  'function tiers(uint256) view returns (uint32 rateBps,uint32 lockDays,bool active,uint256 minUsdt,uint256 maxUsdt,uint256 quotaUsdt,uint256 stakedUsdt)'
];
const ABI_REF = ['function getUserInfo(address) view returns (bool registered,address upline)'];
const ABI_PAIR = [
  'event Swap(address indexed sender,uint256 amount0In,uint256 amount1In,uint256 amount0Out,uint256 amount1Out,address indexed to)',
  'function getReserves() view returns (uint112,uint112,uint32)',
  'function token0() view returns (address)'
];
const ABI_ERC20 = ['function balanceOf(address) view returns (uint256)'];
const ABI_IKUT = ['function ikut(uint8,address) view returns (bool)'];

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
const staking = new ethers.Contract(STAKING, ABI_STAKING, provider);
const referral = new ethers.Contract(REFERRAL, ABI_REF, provider);
const pair = new ethers.Contract(PAIR, ABI_PAIR, provider);
const indc = new ethers.Contract(NEW, ABI_ERC20, provider);
const ikutC = new ethers.Contract(IKUT, ABI_IKUT, provider);
// aturan IKUT: masa 7 hari, jeda 24 jam, saldo vesting minimal 500 INDC (lihat keeper-aturan.js)
const aturan = require('./keeper-aturan.js')({ provider, logProvider: providerLog, jalur, stateFile: process.env.STATE_IKUT || './ikut-state.json', log });

// ---------- state ----------
let S = { kreditAntre: [], kreditFlush: 0, lastStake: 0, lastPair: 0, lastAntre: 0, stakes: {}, pending6: [], antre: {}, samples: [], lastDaily: 0, lastTenor: 0, ulang: {}, tenorSisa: [], tenorHari: 0, tenorCoba: 0, bnbCek: 0 };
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
// tulis nama fungsi kontrak + alasan penolakan, supaya jelas transaksi mana yang gagal
function detail(e) {
  try {
    let n = '';
    if (e.transaction && e.transaction.data) { try { n = '[' + jalur.interface.parseTransaction({ data: e.transaction.data }).name + '] '; } catch (_) {} }
    const r = (e.error && (e.error.reason || e.error.message)) || e.reason || e.message;
    return n + (e.code || '') + ' ' + r;
  } catch (_) { return e.reason || e.message; }
}
async function send(tx) { const r = await tx; await r.wait(); return r; }

// ---------- harga ----------
async function spot() {
  const [r0, r1] = await pair.getReserves();
  const t0 = await pair.token0();
  const [indcSide, usdtSide] = t0.toLowerCase() === NEW.toLowerCase() ? [r0, r1] : [r1, r0];
  return { price: usdtSide.mul(E18).div(indcSide), usdtSide, indcSide };   // USDT per 1 INDC (1e18)
}
async function sampleHarga() {
  const { price } = await spot();
  S.samples.push([Math.floor(Date.now() / 1000), price.toString()]);
  const cutoff = Date.now() / 1000 - 86400;
  S.samples = S.samples.filter((x) => x[0] >= cutoff);
}
function twap() {
  if (!S.samples.length) return null;
  let sum = b(0); S.samples.forEach((x) => { sum = sum.add(x[1]); });
  return sum.div(S.samples.length);
}
async function pushHarga() {
  const p = twap(); if (!p) return;
  await send(jalur.setHarga(p));
  log('setHarga', ethers.utils.formatUnits(p, 18));
}
const usdtToIndc = (usdt, price) => usdt.mul(E18).div(price);

// ---------- antrean kredit (hemat gas) ----------
// Kredit tidak langsung dikirim. Dikumpulkan di S.kreditAntre, lalu dikirim sekali tiap FLUSH_MS (default 1 jam)
// atau bila sudah >= FLUSH_MIN item, dalam batch penuh. Ref/batas akun/batas nilai dicek saat dikirim.
const FLUSH_MS = Number(process.env.FLUSH_MS || 3600e3);
const FLUSH_MIN = Number(process.env.FLUSH_MIN || 75);
function enqueue(items) {
  S.kreditAntre = S.kreditAntre || [];
  const ada = new Set(S.kreditAntre.map((x) => x.ref));
  for (const it of items) { if (ada.has(it.ref)) continue; ada.add(it.ref); S.kreditAntre.push({ user: it.user, j: it.j, amt: it.amt.toString(), ref: it.ref, coba: 0 }); }
}
async function kr(user, j, amt, ref) { enqueue([{ user, j, amt, ref }]); return true; }
async function kirimAntrean() {
  const Q = S.kreditAntre || []; if (!Q.length) return;
  if (Date.now() - (S.kreditFlush || 0) < FLUSH_MS && Q.length < FLUSH_MIN) return;
  S.kreditFlush = Date.now();
  const items = Q.map((x) => ({ user: x.user, j: x.j, amt: b(x.amt), ref: x.ref, coba: x.coba || 0 }));
  const g = await krBatch(items);
  const sisa = [];
  items.forEach((it, i) => {
    if (!g.has(i)) return;
    if (it.coba + 1 >= 48) { log('kredit antrean menyerah', it.j, it.user); return; }
    sisa.push({ user: it.user, j: it.j, amt: it.amt.toString(), ref: it.ref, coba: it.coba + 1 });
  });
  S.kreditAntre = sisa;
  log('antrean kredit dikirim', items.length - sisa.length, 'sisa', sisa.length);
}

// ---------- batas per akun per hari (jalur kredit) ----------
// Param 'batasAkun' tiap jalur (INDC baru per akun per hari), diatur di Panel Dev. 0 = tanpa batas.
// Dicatat per hari WIB di berkas lokal; kredit yang melebihi batas dipotong, yang sudah penuh dilewati.
const AKUN_FILE = process.env.AKUN_FILE || './batas-akun.json';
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

// kredit jalur 3 (stake sendiri) dan jalur 1 (upline) untuk satu stake. true bila semuanya beres
async function kreditStake(id, user, usdt, price) {
  let ok = true;
  if ((await jalur.aktif(3)) && (await aturan.layak(3, user))) {
    const pct = await jalur.param(3, key('persen'));
    const amt = usdtToIndc(usdt.mul(pct).div(BPS), price);
    if (await kr(user, 3, amt, ethers.utils.id('J3:' + id))) log('J3', user, ethers.utils.formatUnits(amt, 18)); else ok = false;
  }
  if (await jalur.aktif(1)) {
    const pct = await jalur.param(1, key('persen'));
    const maks = (await jalur.param(1, key('maksUpline'))).toNumber() || 10;
    let cur = user; const ikut = [];
    for (let lvl = 0; lvl < maks; lvl++) {
      const info = await referral.getUserInfo(cur);
      const up = info.upline;
      if (!up || up === ethers.constants.AddressZero) break;
      if ((await jalur.hak(up)).gt(0) && (await aturan.layak(1, up))) ikut.push(up);
      cur = up;
    }
    if (ikut.length) {
      const total = usdtToIndc(usdt.mul(pct).div(BPS), price);
      const each = total.div(ikut.length);
      const items = ikut.map((up) => ({ user: up, j: 1, amt: each, harga: price, ref: ethers.utils.id('J1:' + id + ':' + up) }));
      enqueue(items);
      items.forEach((it) => log('J1 antre', it.user, ethers.utils.formatUnits(each, 18)));
    }
  }
  return ok;
}

// ulangi kredit stake yang gagal (mis. gas habis); menyerah setelah 720 percobaan (~12 jam)
async function ulangKredit() {
  const ids = Object.keys(S.ulang);
  if (!ids.length) return;
  const price = await jalur.hargaRef(); if (price.isZero()) return;
  for (const id of ids) {
    const st = S.stakes[id]; if (!st) { delete S.ulang[id]; continue; }
    let ok = false;
    try { ok = await kreditStake(id, st.user, b(st.usdt), price); } catch (e) {}
    if (ok) { delete S.ulang[id]; log('kredit ulang berhasil stake', id); }
    else if (++S.ulang[id] >= 720) { delete S.ulang[id]; log('kredit stake menyerah', id); }
  }
}

// ---------- jalur 1 & 3: baca event stake ----------
async function scanStakes(head) {
  if (!S.lastStake) S.lastStake = head - 5;
  const mulai0 = Date.now();
  while (S.lastStake < head) {
  const akhir = Math.min(head, S.lastStake + MAX_SPAN);
  const evs = await logsChunked(staking, staking.filters.Staked(), S.lastStake + 1, akhir);
  const price = await jalur.hargaRef();
  for (const ev of evs) {
    const { user, id, usdt } = ev.args;
    const blk = await ev.getBlock();
    // simpan untuk tenor harian
    let tenor = 'tenor3', lockEnd = blk.timestamp + 90 * 86400;
    try {
      const st = await staking.getStake(id); const t = await staking.tiers(st.tier);
      tenor = t.lockDays <= 90 ? 'tenor3' : t.lockDays <= 180 ? 'tenor6' : 'tenor12';
      lockEnd = st.lockEnd.toNumber();
    } catch (e) { log('getStake gagal', id.toString(), e.message); }
    S.stakes[id.toString()] = { user, usdt: usdt.toString(), start: blk.timestamp, tenor, lockEnd };
    if (price.isZero()) { log('hargaRef kosong, lewati kredit stake', id.toString()); continue; }
    let ok = false;
    try { ok = await kreditStake(id.toString(), user, usdt, price); } catch (e) { log('gagal kredit stake', id.toString(), e.reason || e.message); }
    if (!ok) S.ulang[id.toString()] = 0;
  }
  S.lastStake = akhir; save();
  if (Date.now() - mulai0 > BUDGET_MS) break;
  }
}

// tenor harian jalur 3 (bps per hari dari modal, selama masa kunci)
async function tenorHarian(today) {
  if (S.lastTenor === today) return;
  if (S.tenorHari !== today) { S.tenorHari = today; S.tenorSisa = Object.keys(S.stakes); S.tenorCoba = 0; }
  const price = await jalur.hargaRef();
  if (price.isZero() || !(await jalur.aktif(3))) return;
  const now = Math.floor(Date.now() / 1000);
  const sisa = []; const items = []; const ids = [];
  for (const id of S.tenorSisa) {
    const st = S.stakes[id]; if (!st) continue;
    if (now > st.lockEnd) continue;                                   // masa kunci habis
    if (!(await aturan.layak(3, st.user))) continue;                    // belum/tidak ikut Jalur 3
    try { const cur = await staking.getStake(id); if (cur.principalPaid || cur.closedEmergency) continue; } catch (e) {}
    const bps = await jalur.param(3, key(st.tenor || 'tenor3'));      // bps per hari dari modal
    if (bps.isZero()) continue;
    const amt = usdtToIndc(b(st.usdt).mul(bps).div(BPS), price);
    items.push({ user: st.user, j: 3, amt, ref: ethers.utils.id('J3T:' + id + ':' + today) }); ids.push(id);
  }
  enqueue(items);
  S.tenorSisa = sisa;
  if (!sisa.length) { S.lastTenor = today; log('tenor harian selesai', today); }
  else if (++S.tenorCoba >= 720) { S.lastTenor = today; log('tenor menyerah', sisa.join(',')); }
}

// ---------- jalur 6: beli di PancakeSwap, tahan 3 hari ----------
async function scanPair(head) {
  if (!S.lastPair) S.lastPair = head - 5;
  const t0 = (await pair.token0()).toLowerCase() === NEW.toLowerCase();
  const mulai0 = Date.now();
  while (S.lastPair < head) {
  const akhir = Math.min(head, S.lastPair + MAX_SPAN);
  const evs = await logsChunked(pair, pair.filters.Swap(), S.lastPair + 1, akhir);
  for (const ev of evs) {
    const a = ev.args;
    const out = t0 ? a.amount0Out : a.amount1Out;             // INDC keluar dari pool = pembelian
    if (out.isZero()) continue;
    const to = a.to;
    if ((await jalur.hak(to)).isZero()) continue;
    if (!(await aturan.layak(6, to))) continue;                     // hanya yang ikut Jalur 6
    const blk = await ev.getBlock();
    S.pending6.push({ user: to, amount: out.toString(), ts: blk.timestamp, ref: ev.transactionHash + ':' + ev.logIndex });
  }
  S.lastPair = akhir; save();
  if (Date.now() - mulai0 > BUDGET_MS) break;
  }
}
async function cairkan6() {
  if (!(await jalur.aktif(6))) return;
  const hari = (await jalur.param(6, key('hari'))).toNumber() || 3;
  const pct = await jalur.param(6, key('persen'));
  const now = Math.floor(Date.now() / 1000);
  const sisa = [];
  for (const p of S.pending6) {
    if (now < p.ts + hari * 86400) { sisa.push(p); continue; }
    const saldo = await indc.balanceOf(p.user);
    const layak = saldo.lt(p.amount) ? saldo : b(p.amount);      // yang masih ditahan
    const bonus = layak.mul(pct).div(BPS);
    if (bonus.gt(0)) {
      enqueue([{ user: p.user, j: 6, amt: bonus, ref: ethers.utils.id('J6:' + p.ref) }]);
      log('J6 antre', p.user, ethers.utils.formatUnits(bonus, 18));
    }
  }
  S.pending6 = sisa;
}

// ---------- jalur tukar 5 / 10 / 11 (harian 00:00 WIB) ----------
async function scanAntre(head) {
  if (!S.lastAntre) S.lastAntre = head - 5;
  const mulai0 = Date.now();
  while (S.lastAntre < head) {
  const akhir = Math.min(head, S.lastAntre + MAX_SPAN);
  const evs = await logsChunked(jalur, jalur.filters.Antre(), S.lastAntre + 1, akhir);
  for (const ev of evs) {
    const j = ev.args.jalur; const u = ev.args.user;
    S.antre[j] = S.antre[j] || {};
    if (!S.antre[j][u]) S.antre[j][u] = ev.blockNumber * 1000 + ev.logIndex;   // urutan antre pertama
  }
  S.lastAntre = akhir; save();
  if (Date.now() - mulai0 > BUDGET_MS) break;
  }
}

// ---------- batas Jalur 11 setara rupiah ----------
const BATAS_RP_DEF = { 5: Number(process.env.BATAS_RP_J5 || 50000), 10: Number(process.env.BATAS_RP_J10 || 35000), 11: Number(process.env.BATAS_RP_J11 || 20000) };   // maks nilai tukar per akun (rupiah)
const KURS_CADANGAN = Number(process.env.KURS_CADANGAN || 17500); // rupiah per 1 USDT bila Indodax tak terbaca
const PROXY_INDODAX = process.env.INDODAX_PROXY || 'http://127.0.0.1:3010';
async function kursUsdtIdr() {
  try {
    const ctl = new AbortController(); const tm = setTimeout(() => ctl.abort(), 8000);
    const r = await fetch(PROXY_INDODAX + '/indodax/api/summaries', { signal: ctl.signal }); clearTimeout(tm);
    const j = await r.json();
    const t = (j.tickers && (j.tickers.usdt_idr || j.tickers.usdtidr)) || null;
    const k = t ? Number(t.last) : 0;
    if (k > 10000 && k < 30000) return { kurs: k, sumber: 'indodax' };      // pagar kewajaran
  } catch (e) {}
  return { kurs: KURS_CADANGAN, sumber: 'cadangan' };
}

async function prosesTukar(j, price, poolUsdt) {
  if (!(await jalur.aktif(j))) return;
  const jangkar = await jalur.param(j, key('jangkar'));            // nilai token lama (USD, 1e18). Mis. 0,02 = 2e16
  const defJangkar = { 5: b('33333333333333333'), 10: b('33333333333333333'), 11: E18 };
  const nilaiLama = jangkar.isZero() ? defJangkar[j] : jangkar;
  let rasio = j === 11 ? b(1e9) : price.mul(1e9).div(nilaiLama);   // token lama (1e9) per 1 INDC baru
  const tetap = await jalur.rasioTetap(j); if (tetap.gt(0)) rasio = tetap;
  const min = await jalur.rasioMin(j); if (min.gt(0) && rasio.lt(min)) rasio = min;

  const jeda = (await jalur.jedaHari(j)).toNumber() * 86400;
  const slot = (await jalur.maxSlot(j)).toNumber();
  let cap = await jalur.maxPerOrang(j);
  if (BATAS_RP_DEF[j] > 0 && !price.isZero()) {
    // batas = Rp20.000 -> USDT -> INDC (pakai harga acuan kontrak); tidak boleh melebihi batas kontrak
    const { kurs, sumber } = await kursUsdtIdr();
    let batasRp = BATAS_RP_DEF[j];                                    // bisa diatur di Panel Dev (param 'batasRp' per jalur)
    try { const pr = (await jalur.param(j, key('batasRp'))).toNumber(); if (pr > 0) batasRp = pr; } catch (e) {}
    const usdt = ethers.utils.parseUnits((batasRp / kurs).toFixed(6), 18);
    const dinamis = usdtToIndc(usdt, price);
    if (cap.isZero() || dinamis.lt(cap)) cap = dinamis;
    log('batas jalur', j + ':', ethers.utils.formatUnits(cap, 18), 'INDC per akun (Rp' + batasRp + ', kurs', kurs, sumber + ')');
  }
  const now = Math.floor(Date.now() / 1000);

  // kandidat: sudah antre, masih punya saldo antre, lewat jeda
  const kand = [];
  const urut = Object.entries(S.antre[j] || {}).sort((x, y) => x[1] - y[1]);
  for (const [u] of urut) {
    const a = await jalur.antri(j, u); if (a.isZero()) continue;
    const last = (await jalur.terakhirTukar(j, u)).toNumber();
    if (jeda && last && now < last + jeda) continue;
    let minta = a.mul(E18).div(rasio);                              // INDC baru yang diminta
    if (cap.gt(0) && minta.gt(cap)) minta = cap;
    kand.push({ u, minta });
    if (slot && kand.length >= slot) break;
  }
  if (!kand.length) return;

  // kuota harian: jalur 5 = persenPool % dari USDT di pool (dalam INDC); jalur lain = tanpa kuota total
  let kuota = null;
  if (j === 5) { const pp = await jalur.param(5, key('persenPool')); kuota = usdtToIndc(poolUsdt.mul(pp).div(BPS), price); await send(jalur.setMaxHarian(5, kuota)); }

  // bagi rata dengan batas permintaan (water-filling)
  let sisaKuota = kuota; let sisaKand = kand.slice();
  kand.forEach((k) => (k.dapat = b(0)));
  if (kuota) {
    while (sisaKand.length && sisaKuota.gt(0)) {
      const share = sisaKuota.div(sisaKand.length);
      if (share.isZero()) break;
      let terpakai = b(0); const lanjut = [];
      for (const k of sisaKand) {
        const butuh = k.minta.sub(k.dapat);
        const ambil = butuh.lt(share) ? butuh : share;
        k.dapat = k.dapat.add(ambil); terpakai = terpakai.add(ambil);
        if (k.dapat.lt(k.minta)) lanjut.push(k);
      }
      sisaKuota = sisaKuota.sub(terpakai); sisaKand = lanjut;
      if (terpakai.isZero()) break;
    }
  } else kand.forEach((k) => (k.dapat = k.minta));

  const users = []; const pakai = [];
  for (const k of kand) {
    if (k.dapat.isZero()) continue;
    users.push(k.u); pakai.push(k.dapat.mul(rasio).div(E18));
  }
  if (!users.length) return;
  try { await send(jalur.proses(j, users, pakai, rasio)); log('proses jalur', j, users.length, 'akun, rasio', rasio.toString()); }
  catch (e) { log('proses gagal', j, e.reason || e.message); }
}

// ---------- harian ----------
async function harian(today) {
  if (S.lastDaily === today) return;
  try { await pushHarga(); } catch (e) { log('setHarga gagal:', detail(e)); throw e; }
  const { price, usdtSide } = await spot();
  const p = (await jalur.hargaRef()); const pp = p.isZero() ? price : p;
  for (const j of [5, 10, 11]) await prosesTukar(j, pp, usdtSide);
  S.lastDaily = today;
  log('harian selesai', today);
}

// satu langkah siklus: bila gagal/lama, dicatat dan siklus tetap lanjut (proses harian tidak boleh ikut macet)
async function langkah(nama, fn) {
  try { await Promise.race([fn(), new Promise((_, rej) => setTimeout(() => rej(new Error('batas waktu langkah terlampaui')), STEP_MS))]); save(); } catch (e) { log('langkah gagal', nama + ':', detail(e)); }
}

// ---------- gas: bila BNB keeper habis, berhenti mencoba (tidak menghitung gagal); lanjut otomatis setelah diisi ----------
const GAS_MIN = ethers.utils.parseEther(process.env.GAS_MIN || '0.0015');
let gasHabis = false;
async function gasCukup() {
  try {
    const bal = await provider.getBalance(wallet.address); const ok = bal.gte(GAS_MIN);
    if (!ok && !gasHabis) log('GAS HABIS: keeper menunggu BNB diisi', ethers.utils.formatEther(bal));
    if (ok && gasHabis) { log('GAS TERISI: kerja dilanjutkan', ethers.utils.formatEther(bal)); S.kreditFlush = 0; }
    gasHabis = !ok; return ok;
  } catch (e) { return true; }
}
async function siklus() {
  const head = await provider.getBlockNumber();
  await langkah('IKUT', () => aturan.segarkan());
  await langkah('harga', () => sampleHarga());
  await langkah('scanStakes', () => scanStakes(head));
  await langkah('scanPair', () => scanPair(head));
  await langkah('scanAntre', () => scanAntre(head));
  await langkah('cairkan6', () => cairkan6());
  const gas = await gasCukup();
  if (gas) {
  await langkah('ulangKredit', () => ulangKredit());
  await langkah('kirimKredit', () => kirimAntrean());
  }
  if (Date.now() - (S.bnbCek || 0) > 3600e3) {
    S.bnbCek = Date.now();
    try { const bal = await provider.getBalance(wallet.address); if (bal.lt(ethers.utils.parseEther('0.005'))) log('PERINGATAN: BNB keeper rendah', ethers.utils.formatEther(bal)); } catch (e) {}
  }
  const nowS = Math.floor(Date.now() / 1000);
  const today = wibDay(nowS);
  // jalankan setelah 00:02 WIB
  const detikHariIni = (nowS + 7 * 3600) % 86400;
  if (detikHariIni >= 120 && gas) {
    await langkah('harian', () => harian(today));
    // tenor: susul hari yang terlewat (maks 3 hari ke belakang); ref per hari mencegah kredit ganda
    await langkah('tenor', async () => {
      for (let d = Math.max((S.lastTenor || 0) + 1, today - 3); d <= today; d++) {
        if (d < today) log('tenor menyusul hari', d);
        await tenorHarian(d);
        if (S.lastTenor < d) break;
      }
    });
  }
  save();
}

(async () => {
  load();
  log('keeper jalan sebagai', wallet.address);
  for (;;) {
    try { await siklus(); } catch (e) { log('siklus error:', detail(e)); }
    await new Promise((r) => setTimeout(r, LOOP_MS));
  }
})();
