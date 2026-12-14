/**
 * txstats.js — pencatat transaksi PPOB V2 (jumlah & volume), dibaca dari event kontrak
 * lalu disimpan di VPS. Tujuannya: kartu "Produk Terjual" & "Volume Transaksi" di ppob.html
 * tampil instan di perangkat mana pun, tanpa HP memindai blockchain lewat RPC publik.
 *
 * Cara kerja: baca event OrderCreated / OrderSucceeded / OrderRefunded sekali dari blok awal,
 * ingat blok terakhir yang sudah dibaca, lalu tiap 30 detik hanya membaca blok baru.
 * Hitungan sama persis dengan yang dulu dihitung di halaman: pesanan SUKSES dan tidak di-refund,
 * volume = modalUsdt + profitUsdt.
 */
const fs = require('fs');
const path = require('path');
const { ethers } = require('ethers');
const blockchain = require('./blockchain');

const FILE = path.join(__dirname, 'txstats-cache.json');
const START_BLOCK = parseInt(process.env.PPOB_V2_START_BLOCK || '138500000', 10);
const INTERVAL_MS = 30 * 1000;
const SAFE_BLOCKS = 3;               // jangan baca blok paling ujung (hindari reorg)
const KONTRAK = blockchain.PPOB_V2_ADDRESS;

const iface = new ethers.Interface([
  'event OrderCreated(bytes32 indexed orderId, address indexed user, bytes32 indexed productCode, uint8 method, uint256 amountPaid, uint256 modalUsdt, uint256 profitUsdt)',
  'event OrderSucceeded(bytes32 indexed orderId)',
  'event OrderRefunded(bytes32 indexed orderId, bool byTimeout)',
]);
const TOPIK = [[
  iface.getEvent('OrderCreated').topicHash,
  iface.getEvent('OrderSucceeded').topicHash,
  iface.getEvent('OrderRefunded').topicHash,
]];

let state = { kontrak: KONTRAK, awal: START_BLOCK, terakhir: null, dibuat: {}, sukses: {}, refund: {} };
try {
  const d = JSON.parse(fs.readFileSync(FILE, 'utf-8'));
  // Pakai simpanan hanya kalau untuk kontrak & blok awal yang sama
  if (d && d.kontrak === KONTRAK && d.awal === START_BLOCK) state = d;
} catch (e) { /* belum ada simpanan: mulai dari awal */ }

let status = { head: 0, updatedAt: null };
// Simpanan di file hanya ditulis setelah satu putaran baca selesai, jadi data yang dimuat dari file sudah lengkap.
let siap = state.terakhir !== null;
let berjalan = false;
let chunk = 10000;
let chunkMax = 50000;
let okBeruntun = 0;
let galatTerakhir = 0;

function simpan() {
  try {
    fs.writeFileSync(FILE + '.tmp', JSON.stringify(state));
    fs.renameSync(FILE + '.tmp', FILE); // tulis aman: file lama tidak rusak kalau berhenti di tengah
  } catch (e) { console.log('[txstats] gagal simpan file:', e.message); }
}

function hitung() {
  let jumlah = 0;
  let total = 0n;
  for (const id of Object.keys(state.sukses)) {
    if (state.refund[id]) continue;
    jumlah++;
    total += BigInt(state.dibuat[id] || '0');
  }
  return { jumlah, totalUsd: parseFloat(ethers.formatUnits(total, 18)) };
}

async function jalan() {
  if (berjalan) return;
  berjalan = true;
  try {
    const head = (await blockchain.provider.getBlockNumber()) - SAFE_BLOCKS;
    let dari = state.terakhir === null ? START_BLOCK : state.terakhir + 1;
    let berubah = false;
    while (dari <= head) {
      const sampai = Math.min(dari + chunk - 1, head);
      let logs;
      try {
        logs = await blockchain.provider.getLogs({ address: KONTRAK, topics: TOPIK, fromBlock: dari, toBlock: sampai });
      } catch (e) {
        okBeruntun = 0;
        if (chunk > 1000) { chunk = Math.max(1000, Math.floor(chunk / 2)); chunkMax = chunk; continue; }
        throw e;
      }
      for (const lg of logs) {
        const ev = iface.parseLog(lg);
        if (!ev) continue;
        const id = ev.args.orderId;
        if (ev.name === 'OrderCreated') state.dibuat[id] = (ev.args.modalUsdt + ev.args.profitUsdt).toString();
        else if (ev.name === 'OrderSucceeded') state.sukses[id] = 1;
        else if (ev.name === 'OrderRefunded') state.refund[id] = 1;
        berubah = true;
      }
      state.terakhir = sampai; // maju hanya setelah rentang ini sukses terbaca
      dari = sampai + 1;
      if (++okBeruntun >= 20 && chunkMax < 50000) { chunkMax = Math.min(50000, chunkMax * 2); okBeruntun = 0; }
      if (chunk < chunkMax) chunk = Math.min(chunkMax, chunk * 2);
      await new Promise(r => setTimeout(r, 100));
    }
    if (berubah || !status.updatedAt) simpan();
    status = { head, updatedAt: new Date().toISOString() };
    siap = true;
  } catch (e) {
    // Gagal baca: angka lama TETAP dipakai (tidak dikosongkan). Log dibatasi supaya tidak membanjiri.
    if (Date.now() - galatTerakhir > 5 * 60 * 1000) {
      galatTerakhir = Date.now();
      console.log('[txstats] gagal baca blockchain, angka lama dipertahankan:', (e && e.message || e).toString().slice(0, 120));
    }
  } finally { berjalan = false; }
}

function ambil() {
  if (!siap) return null; // bacaan awal belum selesai: jangan tampilkan angka setengah jadi
  const h = hitung();
  return { jumlah: h.jumlah, totalUsd: h.totalUsd, blokTerakhir: state.terakhir, head: status.head, diperbarui: status.updatedAt };
}

function mulai() {
  jalan();
  setInterval(jalan, INTERVAL_MS);
}

module.exports = { mulai, ambil };
