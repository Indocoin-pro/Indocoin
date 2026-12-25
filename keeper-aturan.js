// keeper-aturan.js — aturan IKUT Jalur Pembuka, dipakai bersama oleh keeper fase 1 dan fase 2.
// Letakkan di /root/keeper/ (sebelah keeper-jalur.js). Tidak perlu kontrak baru.
//
// Aturan (jalur IKUT yang sudah berjalan: 1, 2, 3, 6):
//  1. Masa ikut 7 hari sejak klik IKUT. Lewat itu tidak dihitung lagi.
//  2. Jeda 24 jam setelah masa ikut berakhir sebelum IKUT berikutnya mulai dihitung.
//  3. Saldo vesting (hak) di bawah 500 INDC: tidak dihitung selama saldo belum cukup.
//  4. Antrean (mis. slot Jalur 2) diurutkan menurut waktu mulai periode ikut yang sekarang.
//
// Cara kerja: RPC publik menolak getLogs, jadi waktu IKUT dicatat sejak keeper hidup:
//  - event Ikut/Keluar baru dibaca lewat `provider` (Alchemy, 10 blok per panggilan);
//  - tiap 5 menit daftar peserta di kontrak IKUT dicocokkan (menangkap yang terlewat).
// Peserta yang sudah ikut sebelum keeper mulai mencatat dihitung mulai saat pertama terlihat.
// Hanya satu proses yang menulis file catatan (keeper fase 1). Fase 2 memakai { bacaSaja: true }.
const fs = require('fs');
const { ethers } = require('ethers');

const IKUT = '0x9Cb26260B418D61bE68aa21a61721EB8c61093bD';
const MASA = Number(process.env.IKUT_MASA_HARI || 7) * 86400;
const JEDA = Number(process.env.IKUT_JEDA_JAM || 24) * 3600;
const MIN = ethers.utils.parseUnits(String(process.env.IKUT_MIN_SALDO || 500), 18);
const JALUR_IKUT = (process.env.IKUT_JALUR || '1,2,3,6').split(',').map(Number);
const CHUNK = 10;                 // batas getLogs paket gratis Alchemy
const MAKS_MUNDUR = 3000;         // paling jauh membaca event mundur (blok); sisanya ditutup pencocokan daftar
const SELANG_COCOK = 300;         // detik antar pencocokan daftar

const ABI = [
  'event Ikut(address indexed user, uint8 indexed jalur, uint256 urutan)',
  'event Keluar(address indexed user, uint8 indexed jalur)',
  'function ikut(uint8,address) view returns (bool)',
  'function jumlah(uint8) view returns (uint256)',
  'function daftar(uint8,uint256) view returns (address)'
];
const iface = new ethers.utils.Interface(ABI);
const T_IKUT = iface.getEventTopic('Ikut');
const T_KELUAR = iface.getEventTopic('Keluar');

module.exports = function buatAturan({ provider, logProvider, jalur, stateFile, log, bacaSaja }) {
  const ikutC = new ethers.Contract(IKUT, ABI, provider);
  let S = { last: 0, cocok: 0, rec: {}, daftar: {} };
  let mtime = 0;
  function muat() {
    try {
      const st = fs.statSync(stateFile);
      if (st.mtimeMs === mtime) return;
      mtime = st.mtimeMs;
      S = Object.assign({ last: 0, cocok: 0, rec: {}, daftar: {} }, JSON.parse(fs.readFileSync(stateFile, 'utf8')));
    } catch (e) {}
  }
  muat();
  const simpan = () => { if (bacaSaja) return; fs.writeFileSync(stateFile, JSON.stringify(S)); try { mtime = fs.statSync(stateFile).mtimeMs; } catch (e) {} };
  const kunci = (j, u) => j + ':' + u.toLowerCase();
  const sekarang = () => Math.floor(Date.now() / 1000);

  function masuk(j, u, t) {
    const k = kunci(j, u); const prev = S.rec[k];
    let efektif = t;
    if (prev && prev.akhir) efektif = Math.max(t, prev.akhir + JEDA);
    S.rec[k] = { mulai: efektif, akhir: 0, on: true };
  }
  function keluar(j, u, t) {
    const prev = S.rec[kunci(j, u)];
    if (prev && prev.on) { prev.akhir = Math.min(t, prev.mulai + MASA); prev.on = false; }
  }

  const MC = '0xcA11bde05977b3631167028862bE2a173976CA11';
  const mcI = new ethers.utils.Interface(['function aggregate3(tuple(address target,bool allowFailure,bytes callData)[] calls) payable returns (tuple(bool success,bytes returnData)[] returnData)']);
  async function multiIkut(pairs) {   // ikut(j,u) untuk banyak akun lewat Multicall3, 150 akun per panggilan
    const out = [];
    for (let i = 0; i < pairs.length; i += 150) {
      const part = pairs.slice(i, i + 150);
      const data = mcI.encodeFunctionData('aggregate3', [part.map(([j, u]) => ({ target: IKUT, allowFailure: true, callData: ikutC.interface.encodeFunctionData('ikut', [j, u]) }))]);
      const raw = await provider.call({ to: MC, data });
      const res = mcI.decodeFunctionResult('aggregate3', raw)[0];
      res.forEach((r) => { let v = null; if (r.success) { try { v = !!ikutC.interface.decodeFunctionResult('ikut', r.returnData)[0]; } catch (e) {} } out.push(v); });
    }
    return out;
  }
  // Baca event baru dan cocokkan daftar peserta. Dipanggil tiap siklus oleh keeper fase 1.
  async function segarkan() {
    if (bacaSaja) { muat(); return; }
    log('IKUT: mulai');
    const head = await provider.getBlockNumber();
    log('IKUT: blok ' + head);
    if (!S.last) S.last = head;                       // mulai mencatat dari sekarang
    const from = Math.max(S.last + 1, head - MAKS_MUNDUR);
    let jumlahEvent = 0;
    try {
      const logs = [];
      // paket adaptif: mulai besar (hemat panggilan), turun bila RPC menolak, minimal CHUNK
      let size = Number(process.env.CHUNK_MAX || 2000); let f = from;
      while (f <= head) {
        const to = Math.min(f + size - 1, head);
        try {
          log('IKUT: getLogs ' + f + '-' + to);
          logs.push(...await Promise.race([(logProvider || provider).getLogs({ address: IKUT, fromBlock: f, toBlock: to, topics: [[T_IKUT, T_KELUAR]] }), new Promise((_, rej) => setTimeout(() => rej(new Error('getLogs lewat 20 detik')), 20000))])); f = to + 1;
        }
        catch (e) { log('IKUT: getLogs gagal (' + String(e.reason || e.message).slice(0, 80) + ') ukuran ' + size); if (size > CHUNK) { size = Math.max(CHUNK, Math.floor(size / 2)); continue; } throw e; }
      }
      logs.sort((a, b) => a.blockNumber - b.blockNumber || a.logIndex - b.logIndex);
      for (const l of logs) {
        const ev = iface.parseLog(l);
        const j = Number(ev.args.jalur);
        if (!JALUR_IKUT.includes(j)) continue;
        const t = (await provider.getBlock(l.blockNumber)).timestamp;
        if (ev.name === 'Ikut') masuk(j, ev.args.user, t); else keluar(j, ev.args.user, t);
        jumlahEvent++;
      }
      S.last = head;
    log('IKUT: event selesai');
    } catch (e) { log('IKUT: baca event gagal (' + (e.reason || e.message) + '), dicoba lagi siklus berikut'); }

    // pencocokan daftar peserta dengan kontrak (tiap 5 menit)
    const now = sekarang();
    if (now - S.cocok >= SELANG_COCOK) {
      try {
        const pasang = [];
        for (const j of JALUR_IKUT) {
          const n = (await ikutC.jumlah(j)).toNumber();
          const dft = S.daftar[j] || (S.daftar[j] = []);
          while (dft.length < n) {   // ambil alamat peserta per 150 lewat Multicall3, progres disimpan tiap paket
            const dari = dft.length, sampai = Math.min(n, dari + 150), ids = [];
            for (let i = dari; i < sampai; i++) ids.push(i);
            const raw = await provider.call({ to: MC, data: mcI.encodeFunctionData('aggregate3', [ids.map((i) => ({ target: IKUT, allowFailure: false, callData: ikutC.interface.encodeFunctionData('daftar', [j, i]) }))]) });
            const res = mcI.decodeFunctionResult('aggregate3', raw)[0];
            res.forEach((r) => dft.push(ikutC.interface.decodeFunctionResult('daftar', r.returnData)[0]));
            simpan();
          }
          for (const u of dft) pasang.push([j, u]);
        }
        log('IKUT: daftar siap ' + pasang.length);
        const hasil = await multiIkut(pasang);
        log('IKUT: multiIkut selesai');   // satu panggilan untuk banyak akun (hemat RPC)
        pasang.forEach(([j, u], k) => {
          const on = hasil[k]; if (on === null || on === undefined) return;
          const r = S.rec[kunci(j, u)];
          if (on && !(r && r.on)) masuk(j, u, now);
          else if (!on && r && r.on) keluar(j, u, now);
        });
        S.cocok = now;
      } catch (e) { log('IKUT: pencocokan daftar gagal (' + (e.reason || e.message) + ')'); }
    }
    simpan();
    if (jumlahEvent) log('IKUT: ' + jumlahEvent + ' event baru dicatat');
  }

  // Boleh dihitung sekarang? (on-chain ikut + masa 7 hari + saldo minimal)
  async function layak(j, u) {
    muat();
    if (!(await ikutC.ikut(j, u))) return false;
    const k = kunci(j, u);
    let r = S.rec[k];
    if (!r || !r.on) { masuk(j, u, sekarang()); r = S.rec[k]; simpan(); }   // belum tercatat: hitung dari sekarang
    const now = sekarang();
    if (now < r.mulai || now >= r.mulai + MASA) return false;
    if ((await jalur.hak(u)).lt(MIN)) return false;   // saldo di bawah minimum: tidak dihitung; lanjut sendiri bila saldo cukup lagi
    return true;
  }

  const mulai = (j, u) => { muat(); return (S.rec[kunci(j, u)] || { mulai: sekarang() }).mulai; };
  return { segarkan, layak, mulai, MASA, JEDA, MIN };
};
