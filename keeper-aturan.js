// keeper-aturan.js — aturan IKUT Jalur Pembuka, dipakai bersama oleh keeper fase 1 dan fase 2.
// Letakkan di /root/keeper/ (sebelah keeper-jalur.js). Tidak perlu kontrak baru.
//
// Aturan (semua jalur IKUT):
//  1. Masa ikut 7 hari sejak klik IKUT. Lewat itu tidak dihitung lagi.
//  2. Jeda 24 jam setelah masa ikut berakhir sebelum IKUT berikutnya mulai dihitung.
//  3. Saldo vesting (hak) di bawah 500 INDC: tidak dihitung selama saldo belum cukup.
//  4. Antrean (mis. slot Jalur 2) diurutkan menurut waktu mulai periode ikut yang sekarang.
// Waktu IKUT dibaca dari event Ikut/Keluar kontrak JalurIkut (0x9Cb26260B418D61bE68aa21a61721EB8c61093bD).
const fs = require('fs');
const { ethers } = require('ethers');

const IKUT = '0x9Cb26260B418D61bE68aa21a61721EB8c61093bD';
const MASA = Number(process.env.IKUT_MASA_HARI || 7) * 86400;
const JEDA = Number(process.env.IKUT_JEDA_JAM || 24) * 3600;
const MIN = ethers.utils.parseUnits(String(process.env.IKUT_MIN_SALDO || 500), 18);
const LOOKBACK = 300000;   // blok yang dibaca mundur saat pertama kali jalan (kontrak IKUT baru dibuat hari ini)
const READ_RPCS = ['https://bsc-rpc.publicnode.com', 'https://bsc-dataseed1.binance.org', 'https://bsc-dataseed.bnbchain.org', 'https://bsc-dataseed1.defibit.io'];

const ABI = [
  'event Ikut(address indexed user, uint8 indexed jalur, uint256 urutan)',
  'event Keluar(address indexed user, uint8 indexed jalur)',
  'function ikut(uint8,address) view returns (bool)'
];
const iface = new ethers.utils.Interface(ABI);
const T_IKUT = iface.getEventTopic('Ikut');
const T_KELUAR = iface.getEventTopic('Keluar');

module.exports = function buatAturan({ provider, jalur, stateFile, log }) {
  const ikutC = new ethers.Contract(IKUT, ABI, provider);
  const reads = READ_RPCS.map((u) => new ethers.providers.StaticJsonRpcProvider(u, 56));
  let S = { last: 0, rec: {} };
  try { S = Object.assign(S, JSON.parse(fs.readFileSync(stateFile, 'utf8'))); } catch (e) {}
  const simpan = () => fs.writeFileSync(stateFile, JSON.stringify(S));
  const kunci = (j, u) => j + ':' + u.toLowerCase();
  const sekarang = () => Math.floor(Date.now() / 1000);
  const tsCache = {};

  async function waktuBlok(n) {
    if (tsCache[n]) return tsCache[n];
    for (const p of reads) { try { const bl = await p.getBlock(n); tsCache[n] = bl.timestamp; return bl.timestamp; } catch (e) {} }
    throw new Error('waktu blok ' + n + ' tidak terbaca');
  }

  async function ambilLog(from, to) {
    const out = [];
    let f = from;
    while (f <= to) {
      let size = 5000, ok = false;
      while (!ok) {
        const t = Math.min(f + size - 1, to);
        for (const p of reads) {
          try { out.push(...await p.getLogs({ address: IKUT, fromBlock: f, toBlock: t, topics: [[T_IKUT, T_KELUAR]] })); f = t + 1; ok = true; break; } catch (e) {}
        }
        if (!ok) { if (size <= 10) throw new Error('getLogs IKUT gagal'); size = Math.max(10, Math.floor(size / 5)); }
      }
    }
    return out;
  }

  // Baca event IKUT/Keluar terbaru, perbarui catatan waktu mulai tiap peserta.
  async function segarkan() {
    let head;
    for (const p of reads) { try { head = await p.getBlockNumber(); break; } catch (e) {} }
    if (!head) head = await provider.getBlockNumber();
    const from = S.last ? S.last + 1 : Math.max(1, head - LOOKBACK);
    if (from > head) return;
    const logs = (await ambilLog(from, head)).sort((a, b) => a.blockNumber - b.blockNumber || a.logIndex - b.logIndex);
    for (const l of logs) {
      const ev = iface.parseLog(l);
      const t = await waktuBlok(l.blockNumber);
      const k = kunci(ev.args.jalur, ev.args.user);
      const prev = S.rec[k];
      if (ev.name === 'Ikut') {
        let efektif = t;
        if (prev && prev.akhir) efektif = Math.max(t, prev.akhir + JEDA);
        S.rec[k] = { mulai: efektif, akhir: 0 };
      } else if (prev) {
        prev.akhir = Math.min(t, prev.mulai + MASA);
      }
    }
    S.last = head;
    simpan();
    if (logs.length) log('IKUT: ' + logs.length + ' event baru dibaca sampai blok ' + head);
  }

  // Boleh dihitung sekarang? (on-chain ikut + masa 7 hari + saldo minimal)
  async function layak(j, u) {
    if (!(await ikutC.ikut(j, u))) return false;
    const k = kunci(j, u);
    let r = S.rec[k];
    if (!r) { r = { mulai: sekarang(), akhir: 0 }; S.rec[k] = r; simpan(); }   // ikut sebelum jangkauan baca: hitung dari sekarang
    const now = sekarang();
    if (now < r.mulai || now >= r.mulai + MASA) return false;
    if ((await jalur.hak(u)).lt(MIN)) return false;   // saldo di bawah minimum: tidak dihitung; lanjut sendiri bila saldo cukup lagi
    return true;
  }

  const mulai = (j, u) => (S.rec[kunci(j, u)] || { mulai: sekarang() }).mulai;
  return { segarkan, layak, mulai, MASA, JEDA, MIN };
};
