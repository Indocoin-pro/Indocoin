// DIAGNOSA Jalur 11 — hanya MEMBACA & simulasi (callStatic), tidak mengirim transaksi apa pun
const fs = require('fs');
const { ethers } = require('ethers');
const p = new ethers.providers.StaticJsonRpcProvider('https://bsc-dataseed1.binance.org', 56);
const JALUR = '0x293ae0d56583D2acd7dca4a62c0DF84923c259d6';
const NEW = '0xd87DA6BaF2C127f93b7215Ae527D5785292DdD41';
const KEEPER = '0x7246Fd8020260f129b56F7A932C63850c5274C0E';
const J = Number(process.argv[2] || 11);
const abi = [
  'function proses(uint8 jalur,address[] users,uint256[] tokenLama,uint256 tokenLamaPerBaru)',
  'function aktif(uint256) view returns (bool)',
  'function param(uint8,bytes32) view returns (uint256)',
  'function antri(uint8,address) view returns (uint256)',
  'function terakhirTukar(uint8,address) view returns (uint256)',
  'function jedaHari(uint256) view returns (uint256)',
  'function maxSlot(uint256) view returns (uint256)',
  'function maxPerOrang(uint256) view returns (uint256)',
  'function rasioMin(uint256) view returns (uint256)',
  'function rasioTetap(uint256) view returns (uint256)',
  'function maxHarian(uint256) view returns (uint256)',
  'function terpakaiHari(uint256) view returns (uint256)'
];
const c = new ethers.Contract(JALUR, abi, p);
const E18 = ethers.BigNumber.from(10).pow(18);
const f = (x) => ethers.utils.formatUnits(x, 18);
const sebab = (e) => (e.reason || (e.error && e.error.message) || e.message || String(e)).slice(0, 160);
async function coba(nama, fn) { try { const v = await fn(); console.log(nama, '=', v.toString ? v.toString() : v); return v; } catch (e) { console.log(nama, 'ERR', sebab(e)); return null; } }
(async () => {
  console.log('== DIAGNOSA JALUR', J);
  const erc = new ethers.Contract(NEW, ['function balanceOf(address) view returns (uint256)'], p);
  console.log('INDC baru di kontrak Jalur =', f(await erc.balanceOf(JALUR)));
  await coba('aktif', () => c.aktif(J));
  const tetap = await coba('rasioTetap', () => c.rasioTetap(J));
  const min = await coba('rasioMin', () => c.rasioMin(J));
  await coba('jedaHari', () => c.jedaHari(J));
  await coba('maxSlot', () => c.maxSlot(J));
  const cap = await coba('maxPerOrang', () => c.maxPerOrang(J));
  await coba('maxHarian', () => c.maxHarian(J));
  await coba('terpakaiHari', () => c.terpakaiHari(J));
  await coba('param jangkar', () => c.param(J, ethers.utils.formatBytes32String('jangkar')));
  let rasio = ethers.BigNumber.from(J === 11 ? 1e9 : 0);
  if (tetap && tetap.gt(0)) rasio = tetap;
  if (min && min.gt(0) && rasio.lt(min)) rasio = min;
  console.log('rasio dipakai =', rasio.toString());
  let st = {}; try { st = JSON.parse(fs.readFileSync('./keeper-state.json', 'utf8')); } catch (e) {}
  const all = Object.keys((st.antre || {})[J] || {});
  const jedaDt = (await c.jedaHari(J)).toNumber() * 86400;
  const now = Math.floor(Date.now() / 1000);
  console.log('akun antre di state =', all.length, '| jeda', jedaDt / 86400, 'hari');
  let lolos = 0, jedaSkip = 0, kosong = 0; const tolak = {}; let contoh = 0;
  for (const u of all) {
    const a = await c.antri(J, u); if (a.isZero()) { kosong++; continue; }
    const last = (await c.terakhirTukar(J, u)).toNumber();
    if (jedaDt && last && now < last + jedaDt) { jedaSkip++; continue; }
    let pakai = a;
    if (cap && cap.gt(0)) { const mx = cap.mul(rasio).div(E18); if (pakai.gt(mx)) pakai = mx; }
    try { await c.callStatic.proses(J, [u], [pakai], rasio, { from: KEEPER }); lolos++; }
    catch (e) { const r = sebab(e); tolak[r] = (tolak[r] || 0) + 1; if (contoh < 8) { contoh++; console.log('DITOLAK', u, 'antri', a.toString(), 'pakai', pakai.toString(), '|', r); } }
  }
  console.log('RINGKAS: antri kosong', kosong, '| kena jeda (dilewati keeper)', jedaSkip, '| simulasi OK', lolos);
  console.log('RINGKAS ditolak:', JSON.stringify(tolak));
})().catch((e) => console.log('GAGAL', sebab(e)));
