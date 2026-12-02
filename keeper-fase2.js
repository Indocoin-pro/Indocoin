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
//      ke maksimal `slot` (default 100) peserta pertama yang masih punya sisa vesting.
//    - kalau hari itu tidak naik: tidak ada pembukaan.
//    - jumlah dibayar dalam INDC sesuai harga acuan, dibatasi sisa vesting tiap member (oleh kontrak).
// ═══════════════════════════════════════════════════════════════
const fs = require('fs');
try { require('dotenv').config({ path: (process.env.KEEPER_DIR || process.cwd()) + '/.env' }); } catch (e) {}
const { ethers } = require('ethers');

const RPCS = [process.env.RPC_URL, 'https://bsc-dataseed1.binance.org', 'https://bsc-dataseed.bnbchain.org', 'https://bsc-dataseed1.defibit.io', 'https://bsc-rpc.publicnode.com'].filter(Boolean);
const JALUR = '0x293ae0d56583D2acd7dca4a62c0DF84923c259d6';
const PAIR = '0x4dC1211BD4b2C72adE9328Fc3E2459C7be0784b1';
const NEW = '0xd87DA6BaF2C127f93b7215Ae527D5785292DdD41';
const STATE_FILE = process.env.STATE_FILE2 || './keeper2-state.json';
const CHUNK = 10;                 // batas getLogs paket gratis Alchemy
const LOOP_MS = 60 * 1000;
const JAM_HITUNG = 10 * 60;       // jalan setelah 00:10 WIB (keeper fase 1 jalan 00:02, supaya nonce tidak tabrakan)

const ABI_JALUR = [
  'function kredit(address user,uint8 jalur,uint256 jumlah,bytes32 ref)',
  'function hak(address) view returns (uint256)',
  'function hargaRef() view returns (uint256)',
  'function aktif(uint256) view returns (bool)',
  'function param(uint8,bytes32) view returns (uint256)',
  'event Setor(address indexed user,uint256 tokenLama,uint256 hakBaru)'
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
const jalur = new ethers.Contract(JALUR, ABI_JALUR, wallet);
const pair = new ethers.Contract(PAIR, ABI_PAIR, provider);

// ---------- state ----------
let S = { lastPair: 0, lastSetor: 0, net: {}, peserta: [], lastJ2: 0 };
function load() { try { S = Object.assign(S, JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'))); } catch (e) {} }
function save() { fs.writeFileSync(STATE_FILE, JSON.stringify(S)); }
function tambahPeserta(a) { if (!S.peserta.some((x) => x.toLowerCase() === a.toLowerCase())) S.peserta.push(a); }

async function logsChunked(contract, filter, from, to) {
  const out = [];
  for (let f = from; f <= to; f += CHUNK) out.push(...await contract.queryFilter(filter, f, Math.min(f + CHUNK - 1, to)));
  return out;
}
async function send(tx) { const r = await tx; await r.wait(); return r; }

// ---------- catat selisih USDT bersih per hari WIB dari event Swap ----------
const cacheBlok = {};
async function waktuBlok(n) { if (!cacheBlok[n]) { cacheBlok[n] = (await provider.getBlock(n)).timestamp; const k = Object.keys(cacheBlok); if (k.length > 200) delete cacheBlok[k[0]]; } return cacheBlok[n]; }
async function scanSwap(head) {
  if (!S.lastPair) S.lastPair = head - 5;
  if (S.lastPair >= head) return;
  const t0 = (await pair.token0()).toLowerCase() === NEW.toLowerCase();   // true: INDC token0, USDT token1
  const evs = await logsChunked(pair, pair.filters.Swap(), S.lastPair + 1, head);
  for (const ev of evs) {
    const a = ev.args;
    const usdtIn = t0 ? a.amount1In : a.amount0In;
    const usdtOut = t0 ? a.amount1Out : a.amount0Out;
    const d = String(wibDay(await waktuBlok(ev.blockNumber)));
    S.net[d] = b(S.net[d] || 0).add(usdtIn).sub(usdtOut).toString();
  }
  S.lastPair = head;
  // rapikan hari lama
  const hariIni = wibDay(Math.floor(Date.now() / 1000));
  Object.keys(S.net).forEach((d) => { if (Number(d) < hariIni - 10) delete S.net[d]; });
}

// ---------- urutan peserta = urutan setor pertama ----------
async function scanSetor(head) {
  if (!S.lastSetor) S.lastSetor = head - 5;
  if (S.lastSetor >= head) return;
  const evs = await logsChunked(jalur, jalur.filters.Setor(), S.lastSetor + 1, head);
  for (const ev of evs) tambahPeserta(ev.args.user);
  S.lastSetor = head;
}

// ---------- Jalur 2: dihitung sekali per hari ----------
async function hitungJ2(today) {
  if (S.lastJ2 === today) return;
  const day = today - 1;
  if (!(await jalur.aktif(2))) { log('J2 mati, dilewati'); S.lastJ2 = today; return; }
  const net = b(S.net[String(day)] || 0);
  const persen = await jalur.param(2, key('persen'));
  const slot = (await jalur.param(2, key('slot'))).toNumber() || 100;
  const price = await jalur.hargaRef();
  if (price.isZero()) { log('J2: hargaRef kosong, ditunda'); return; }
  if (net.lte(0)) { log('J2 hari', day, 'tidak naik (net USDT', ethers.utils.formatUnits(net, 18) + '), tidak ada pembukaan'); S.lastJ2 = today; return; }

  // peserta: urutan setor pertama, hanya yang masih punya sisa vesting
  const layak = [];
  for (const u of S.peserta) {
    if (layak.length >= slot) break;
    if ((await jalur.hak(u)).gt(0)) layak.push(u);
  }
  if (!layak.length) { log('J2: belum ada peserta'); S.lastJ2 = today; return; }

  const totalUsdt = net.mul(persen).div(BPS);
  const totalIndc = totalUsdt.mul(E18).div(price);
  const each = totalIndc.div(layak.length);
  log('J2 hari', day, 'net USDT', ethers.utils.formatUnits(net, 18), '| dibuka', ethers.utils.formatUnits(totalIndc, 18), 'INDC | peserta', layak.length);
  for (const u of layak) {
    try { await send(jalur.kredit(u, 2, each, ethers.utils.id('J2:' + day + ':' + u))); log('J2', u, ethers.utils.formatUnits(each, 18)); }
    catch (e) { log('J2 gagal', u, e.reason || e.message); }
  }
  S.lastJ2 = today;
}

async function siklus() {
  const head = await provider.getBlockNumber();
  await scanSwap(head);
  await scanSetor(head);
  const nowS = Math.floor(Date.now() / 1000);
  const detik = (nowS + 7 * 3600) % 86400;
  if (detik >= JAM_HITUNG) await hitungJ2(wibDay(nowS));
  save();
}

(async () => {
  load();
  // peserta awal (yang sudah setor sebelum keeper ini jalan), urut dari yang paling awal: PESERTA_AWAL=0xaaa,0xbbb
  (process.env.PESERTA_AWAL || '').split(',').map((x) => x.trim()).filter((x) => ethers.utils.isAddress(x)).forEach(tambahPeserta);
  log('keeper fase 2 jalan sebagai', wallet.address, '| peserta tercatat', S.peserta.length);
  for (;;) {
    try { await siklus(); } catch (e) { log('siklus error:', e.reason || e.message); }
    await new Promise((r) => setTimeout(r, LOOP_MS));
  }
})();
