/**
 * ppob-listener.js
 * ═══════════════════════════════════════════════════════════════
 *  INDOCOIN PPOB — Backend Listener
 * ═══════════════════════════════════════════════════════════════
 *  Proses utama yang menjembatani smart contract PPOBGateway dengan
 *  API Digiflazz. Tugasnya:
 *
 *  1. Dengarkan event OrderCreated dari kontrak
 *  2. Cari nomor tujuan (customerNo) dari database lokal
 *  3. Eksekusi pembelian produk ke Digiflazz
 *  4. Lapor hasil (sukses/gagal) balik ke kontrak
 *
 *  Dijalankan terpisah dari server.js (proses API untuk frontend) —
 *  disarankan jalan sebagai service tersendiri via PM2:
 *      pm2 start ppob-listener.js --name ppob-listener
 *      pm2 start server.js --name ppob-api
 * ═══════════════════════════════════════════════════════════════
 */

require('dotenv').config();
const db = require('./db');
const digiflazz = require('./digiflazz');
const blockchain = require('./blockchain');
const settle = require('./settle');

const LAST_BLOCK_FILE = './.last-processed-block';
const fs = require('fs');

function getLastProcessedBlock() {
  try {
    return parseInt(fs.readFileSync(LAST_BLOCK_FILE, 'utf8'), 10);
  } catch {
    return null;
  }
}

function saveLastProcessedBlock(blockNumber) {
  // Hanya boleh maju (catch-up dan polling sama-sama menulis).
  const lama = getLastProcessedBlock();
  if (lama && lama >= blockNumber) return;
  fs.writeFileSync(LAST_BLOCK_FILE, String(blockNumber));
}

// Kunci dalam-memori: satu order tidak boleh diproses dua kali bersamaan.
const _sedangDiproses = new Set();

/**
 * Proses 1 order: cari nomor tujuan, eksekusi ke Digiflazz, lapor hasil.
 */
async function handleOrder(order) {
  if (_sedangDiproses.has(order.orderId)) return;
  _sedangDiproses.add(order.orderId);
  try { return await _handleOrder(order); }
  finally { _sedangDiproses.delete(order.orderId); }
}

async function _handleOrder(order) {
  console.log(`\n[ppob-listener] Order baru terdeteksi: ${order.orderId}`);
  console.log(`  Produk       : ${order.productCode}`);
  console.log(`  Metode bayar : ${order.method}${order.versi === 2 ? ' (kontrak V2)' : ''}`);
  console.log(`  Tx hash      : ${order.txHash}`);

  // Cek apakah kontrak sedang di-pause (jaga-jaga; seharusnya event
  // OrderCreated tidak akan muncul kalau paused, tapi tetap divalidasi)
  // Kontrak LAMA: pause dianggap menunda pemrosesan (perilaku asli).
  // Kontrak V2: jeda hanya menutup order BARU; order yang sudah tercatat
  // tetap harus diproses & dilaporkan, jadi tidak dilewati.
  if (order.versi !== 2) {
    const paused = await blockchain.isPausedFor(1);
    if (paused) {
      console.warn(`[ppob-listener] Kontrak lama sedang paused, order ${order.orderId} dilewati untuk sementara.`);
      return;
    }
  }

  // Ambil nomor tujuan dari database — WAJIB sudah didaftarkan frontend
  // lewat POST /api/orders/register sebelum transaksi on-chain dikirim.
  const meta = db.getOrderMeta(order.orderId);
  if (!meta) {
    console.error(`[ppob-listener] TIDAK ADA data nomor tujuan untuk order ${order.orderId}!`);
    console.error(`  Kemungkinan frontend gagal memanggil /api/orders/register sebelum transaksi.`);
    console.error(`  Order ini akan menunggu auto-refund timeout (24 jam) sebagai jaring pengaman.`);
    return;
  }

  if (meta.digiflazz_status !== 'PENDING' || meta.onchain_status !== 'CREATED') {
    console.log(`[ppob-listener] Order ${order.orderId} sudah pernah diproses sebelumnya (status: ${meta.digiflazz_status}), dilewati.`);
    return;
  }

  try {
    db.incrementRetry(order.orderId);

    // Order pascabayar (sudah melalui "cek tagihan" lewat /api/pasca/inquiry)
    // WAJIB pakai payPasca() dengan ref_id YANG SAMA seperti saat inquiry —
    // BUKAN topup(), karena mekanisme Digiflazz-nya beda total. Kalau
    // tidak ada catatan inquiry, ini order Prabayar biasa (tidak berubah).
    const inquiry = db.getInquiry(order.orderId);
    const result = inquiry
      ? await digiflazz.payPasca(order.productCode, meta.customer_no, digiflazz.toDigiflazzRefId(order.orderId))
      : await digiflazz.topup(order.productCode, meta.customer_no, order.orderId);

    console.log(`[ppob-listener] Respons Digiflazz untuk order ${order.orderId}: status=${result.status}, rc=${result.rc}`);

    await settle.processDigiflazzResult(order.orderId, result);
  } catch (err) {
    // Tangkap isi respons ASLI dari Digiflazz kalau ada (bukan cuma
    // "Request failed with status code 400") — ini pesan yang beneran
    // menjelaskan KENAPA ditolak, sebelumnya dibuang begitu saja.
    const detailAsli = err.response?.data
      ? JSON.stringify(err.response.data)
      : err.message;
    console.error(`[ppob-listener] Error saat eksekusi order ${order.orderId}:`, detailAsli);

    // Tandai GAGAL_KIRIM (beda dari PENDING biasa) — supaya halaman
    // riwayat tahu order ini gagal SEBELUM sempat diproses Digiflazz,
    // beda dari order yang sudah diterima Digiflazz dan masih diproses
    // normal. Tetap boleh di-retry otomatis seperti biasa (lihat
    // retryPendingOrders) — status ini akan tertimpa otomatis kalau
    // percobaan berikutnya berhasil dapat respons asli dari Digiflazz.
    db.markGagalKirim(order.orderId, detailAsli);

    // Tidak langsung report gagal ke kontrak di sini — error jaringan/API
    // sementara BUKAN berarti transaksi benar-benar gagal. Biarkan retry
    // berikutnya (lihat retryPendingOrders) atau auto-refund timeout yang
    // menangani kalau memang tidak bisa diproses sama sekali.
  }
}

// ── Aturan refund cepat (keputusan Dev, 13 Des 2026) ─────────────────
// Reputasi lebih penting daripada menunggu 24 jam:
//  • Digiflazz MENOLAK order (respons error asli dari Digiflazz) → refund
//    setelah DITOLAK_REFUND_MENIT menit.
//  • Order masih Pending / tidak terkonfirmasi → refund setelah
//    PENDING_REFUND_MENIT menit (setelah cek status terakhir ke Digiflazz).
// Risiko diketahui: kalau Digiflazz ternyata sukses SETELAH refund, produk
// terkirim dan member juga dapat refund (rugi dua kali, jarang terjadi).
const DITOLAK_REFUND_MENIT = 10;
const PENDING_REFUND_MENIT = 60;

async function refundCepat(meta, alasan) {
  try {
    const txHash = await blockchain.reportFailed(meta.order_id);
    db.updateOnchainStatus(meta.order_id, 'REFUNDED');
    console.warn(`[ppob-listener] REFUND CEPAT order ${meta.order_id} (${meta.product_code}, ${meta.customer_no}): ${alasan}. Tx: ${txHash}`);
    return true;
  } catch (err) {
    console.error(`[ppob-listener] Refund cepat GAGAL untuk order ${meta.order_id}: ${err.message}`);
    return false;
  }
}

/**
 * Cek ulang order yang masih menggantung (dipanggil berkala) — jaga-jaga
 * kalau ada order yang gagal diproses saat handleOrder() pertama kali
 * (misal listener sempat restart, atau Digiflazz timeout).
 */
async function retryPendingOrders() {
  const pending = db.getPendingOrders();
  if (pending.length === 0) return;

  console.log(`\n[ppob-listener] Retry check: ${pending.length} order masih menggantung`);

  for (const meta of pending) {
    // Jangan retry order yang baru saja dicoba (< 2 menit lalu) — sesuai
    // anjuran Digiflazz, hindari pemanggilan ref_id yang sama terlalu rapat.
    const secondsSinceUpdate = (Date.now() - meta.updated_at) / 1000;
    if (secondsSinceUpdate < 120) continue;

    // ═══════════════════════════════════════════════════════════════
    // KASUS PALING KRITIS: Digiflazz SUDAH resolve (Sukses/Gagal) —
    // produk KEMUNGKINAN SUDAH DIKIRIM ke user (kalau Sukses) — tapi
    // laporan ke on-chain GAGAL (misal Backend Operator kehabisan gas
    // BNB). Order ini TIDAK BOLEH dibiarkan sampai auto-refund timeout
    // (24 jam) — itu akan menyebabkan kerugian ganda: Digiflazz sudah
    // dibayar/diproses, TAPI user juga dapat refund penuh. Makanya
    // kasus ini di-retry TANPA BATAS jumlah percobaan (beda dari kasus
    // Digiflazz masih PENDING di bawah, yang tetap dibatasi 5x).
    // ═══════════════════════════════════════════════════════════════
    if (meta.digiflazz_status === 'Sukses' || meta.digiflazz_status === 'Gagal') {
      try {
        db.incrementRetry(meta.order_id);

        if (meta.digiflazz_status === 'Sukses') {
          const txHash = await blockchain.reportSuccess(meta.order_id);
          db.updateOnchainStatus(meta.order_id, 'SUCCESS');
          console.log(`[ppob-listener] Retry BERHASIL lapor SUKSES on-chain untuk order ${meta.order_id}. Tx: ${txHash}`);

          const order = await blockchain.getOnchainOrder(meta.order_id);
          if (order.method === 'PLATFORM_INDC') {
            const modalUsdtNumber = Number(require('ethers').formatUnits(order.modalUsdt, 18));
            db.incrementStat('redemption_used_usdt', modalUsdtNumber);
          }
        } else {
          const txHash = await blockchain.reportFailed(meta.order_id);
          db.updateOnchainStatus(meta.order_id, 'REFUNDED');
          console.log(`[ppob-listener] Retry BERHASIL lapor GAGAL on-chain untuk order ${meta.order_id}. Tx: ${txHash}`);
        }
      } catch (err) {
        // Order tidak ada di kontrak gateway yang sekarang (misal sisa uji
        // coba gateway lama) — tidak akan pernah berhasil dilapor. Tandai
        // ditinggalkan supaya berhenti dicoba. Data TIDAK dihapus.
        if (String(err.message).includes('Order tidak ditemukan')) {
          db.updateOnchainStatus(meta.order_id, 'ABANDONED');
          console.warn(`[ppob-listener] Order ${meta.order_id} tidak ada di kontrak gateway ini — ditandai ABANDONED, tidak dicoba lagi.`);
          continue;
        }
        console.error(`[ppob-listener] Retry lapor on-chain GAGAL LAGI untuk order ${meta.order_id} (percobaan ke-${meta.retry_count + 1}): ${err.message}`);
        // Peringatan makin mencolok tiap 10x gagal berturut-turut — biar
        // kelihatan jelas di log kalau ini bukan sekadar hiccup sesaat,
        // dan Dev perlu cek manual (kemungkinan besar: Backend Operator
        // kehabisan BNB lagi).
        if ((meta.retry_count + 1) % 10 === 0) {
          console.error(`[ppob-listener] ⚠️⚠️⚠️  PERINGATAN: order ${meta.order_id} sudah GAGAL lapor on-chain ${meta.retry_count + 1}x berturut-turut. Kemungkinan besar Backend Operator (${process.env.BACKEND_OPERATOR_ADDRESS || 'lihat .env'}) kehabisan BNB — CEK & ISI ULANG SEGERA.`);
        }
      }
      continue; // Order jenis ini SELESAI diproses giliran ini — lanjut ke order berikutnya
    }

    // ═══════════════════════════════════════════════════════════════
    // Kasus Digiflazz masih PENDING — perilaku ASLI, tidak diubah:
    // cek ulang status via checkStatus(), dibatasi 5x percobaan,
    // setelah itu diserahkan ke auto-refund timeout (ini tetap benar
    // untuk kasus PENDING, karena kalau memang tidak pernah selesai
    // di sisi Digiflazz, refund adalah hasil yang tepat).
    // ═══════════════════════════════════════════════════════════════
    // ── Order Pending: JANGAN ditinggal. Aturan aman:
    //   • 5 cek pertama: cepat (tiap siklus, jeda min 2 menit)
    //   • setelahnya: cek tiap 10 menit, sampai 23 jam (setelah itu
    //     auto-refund timeout 24 jam kontrak yang mengambil alih)
    //   • Refund HANYA terjadi kalau Digiflazz menjawab Gagal (lihat
    //     settle.js). Status Pending TIDAK PERNAH memicu refund.
    const umurMenit = (Date.now() - meta.created_at) / 60000;
    if (meta.retry_count >= 5 && secondsSinceUpdate < 600) continue;
    if (umurMenit > 23 * 60) continue;

    // Pastikan order MASIH ada & MASIH CREATED di kontrak gateway ini.
    // Mencegah memanggil Digiflazz untuk order lama/hantu (ref_id tak
    // dikenal bisa dianggap transaksi BARU oleh Digiflazz).
    try {
      const onchain = await blockchain.getOnchainOrder(meta.order_id);
      if (!onchain || !onchain.user || /^0x0+$/.test(onchain.user)) {
        db.updateOnchainStatus(meta.order_id, 'ABANDONED');
        console.warn(`[ppob-listener] Order ${meta.order_id} tidak ada di kontrak ini — ditandai ABANDONED.`);
        continue;
      }
      if (onchain.status !== 'CREATED') {
        db.updateOnchainStatus(meta.order_id, onchain.status);
        console.log(`[ppob-listener] Order ${meta.order_id} sudah ${onchain.status} di kontrak — disinkronkan, tidak dicek lagi.`);
        continue;
      }
    } catch (err) {
      if (String(err.message).includes('Order tidak ditemukan')) {
        db.updateOnchainStatus(meta.order_id, 'ABANDONED');
        console.warn(`[ppob-listener] Order ${meta.order_id} tidak ditemukan di kontrak ini — ditandai ABANDONED.`);
      } else {
        console.error(`[ppob-listener] Gagal cek status on-chain order ${meta.order_id}: ${err.message}`);
      }
      continue;
    }

    // Ditolak jelas oleh Digiflazz (ada respons error asli berbentuk JSON)
    // dan sudah lewat DITOLAK_REFUND_MENIT menit → refund sekarang.
    const ditolakDigiflazz = meta.digiflazz_status === 'GAGAL_KIRIM'
      && String(meta.last_error || '').trim().startsWith('{');
    if (ditolakDigiflazz && umurMenit >= DITOLAK_REFUND_MENIT) {
      await refundCepat(meta, 'ditolak Digiflazz: ' + String(meta.last_error).slice(0, 150));
      continue;
    }

    try {
      db.incrementRetry(meta.order_id);
      const isPascabayar = !!db.getInquiry(meta.order_id);
      // Pascabayar WAJIB pakai ref_id pendek yang SAMA dengan saat cek
      // tagihan & bayar (handleOrder). Prabayar tetap pakai orderId penuh.
      const refId = isPascabayar
        ? digiflazz.toDigiflazzRefId(meta.order_id)
        : meta.order_id;
      const result = await digiflazz.checkStatus(meta.product_code, meta.customer_no, refId, isPascabayar);
      await settle.processDigiflazzResult(meta.order_id, result);
      if (result.status === 'Pending' && umurMenit >= PENDING_REFUND_MENIT) {
        await refundCepat(meta, `masih Pending ${Math.round(umurMenit)} menit di Digiflazz`);
      }
    } catch (err) {
      const detailAsli = err.response?.data
        ? JSON.stringify(err.response.data)
        : err.message;
      console.error(`[ppob-listener] Error retry order ${meta.order_id}:`, detailAsli);
      db.markGagalKirim(meta.order_id, detailAsli);
      if (umurMenit >= PENDING_REFUND_MENIT) {
        await refundCepat(meta, `status tidak bisa dipastikan setelah ${Math.round(umurMenit)} menit`);
      }
    }
  }
}

let catchUpDone = false;   // true setelah scan riwayat sukses sampai blok terbaru
let catchUpRunning = false;

const CATCHUP_CHUNK = 1000;        // blok per permintaan (RPC publik batasi getLogs)
const CATCHUP_MAX_LOOKBACK = 200000; // ~1 hari; order lebih tua sudah auto-refund 24 jam

async function catchUpMissedOrders() {
  if (catchUpRunning) return;
  catchUpRunning = true;
  try {
    const lastBlock = getLastProcessedBlock();
    const currentBlock = await blockchain.provider.getBlockNumber();

    // Mulai dari blok terakhir yang BERHASIL diproses, tapi tidak lebih tua dari
    // ~1 hari. Kalau belum pernah jalan: 200 blok terakhir saja.
    let fromBlock = lastBlock ? lastBlock + 1 : currentBlock - 200;
    fromBlock = Math.max(fromBlock, currentBlock - CATCHUP_MAX_LOOKBACK);

    if (fromBlock > currentBlock) { catchUpDone = true; return; }

    console.log(`[ppob-listener] Memeriksa order yang terlewat dari blok ${fromBlock} sampai ${currentBlock} (per ${CATCHUP_CHUNK} blok)...`);

    // Scan per potongan kecil. Progres disimpan SETIAP potongan sukses,
    // jadi kalau gagal di tengah, restart berikutnya lanjut dari situ
    // (handleOrder aman dipanggil ulang: order yang sudah diproses dilewati).
    for (let start = fromBlock; start <= currentBlock; start += CATCHUP_CHUNK) {
      const end = Math.min(start + CATCHUP_CHUNK - 1, currentBlock);
      const missedOrders = await blockchain.getPastOrders(start, end);
      for (const order of missedOrders) {
        await handleOrder(order);
      }
      saveLastProcessedBlock(end);
    }
    catchUpDone = true;
    console.log('[ppob-listener] Pemeriksaan order terlewat selesai.');
  } catch (err) {
    // Gagal cek riwayat TIDAK BOLEH menghentikan listener (dengar order BARU
    // real-time harus tetap jalan). Progres terakhir sudah tersimpan; coba
    // lagi otomatis 60 detik lagi.
    console.warn(`[ppob-listener] Gagal memeriksa order lama (${err.code || err.message}). Polling akan melanjutkan dari penanda terakhir.`);
    // Polling di bawah melanjutkan dari penanda terakhir, tidak perlu mengulang.
  } finally {
    catchUpRunning = false;
  }
}

async function main() {
  console.log('═══════════════════════════════════════════');
  console.log('  INDOCOIN PPOB Listener — Starting');
  console.log('═══════════════════════════════════════════');
  console.log(`  PPOBGateway  : ${process.env.PPOB_GATEWAY_ADDRESS} (lama)`);
  console.log(`  PPOBGatewayV2: ${blockchain.PPOB_V2_ADDRESS}`);
  console.log(`  RPC          : (disembunyikan)`);

  const pausedLama = await blockchain.isPausedFor(1);
  const pausedV2 = await blockchain.isPausedFor(2);
  console.log(`  Pause lama   : ${pausedLama ? 'PAUSED' : 'AKTIF'}`);
  console.log(`  Pause V2     : ${pausedV2 ? 'PAUSED (order baru diblokir)' : 'AKTIF'}`);
  console.log('═══════════════════════════════════════════\n');

  // 1. Tangkap order yang mungkin terjadi selagi listener offline
  await catchUpMissedOrders();

  // 2. Dengarkan event baru secara real-time
  // Polling getLogs dimulai dari blok terakhir yang tersimpan (atau sekarang
  // kalau belum ada). Progres disimpan setiap potongan blok sukses.
  blockchain.listenForOrders(async (order) => {
    try { await handleOrder(order); }
    catch (e) { console.error('[ppob-listener] Gagal memproses order', order.orderId, e.message); }
  }, { fromBlock: getLastProcessedBlock(), onProgress: saveLastProcessedBlock });

  // 2b. Dengarkan event BuybackExecuted — catat ke "Dana Buyback — Sudah
  // Terpakai" setiap kali kejadian, real-time, tanpa perlu scan ulang
  // riwayat blockchain di kemudian hari.
  blockchain.listenForBuyback((data) => {
    db.incrementStat('buyback_total_indc', data.indcReceived);
    console.log(`[ppob-listener] Buyback tercatat: ${data.indcReceived} INDC (tx: ${data.txHash})`);
  });

  // 3. Jalankan pengecekan retry setiap 3 menit
  setInterval(retryPendingOrders, 3 * 60 * 1000);

  console.log('[ppob-listener] Siap. Menunggu order baru...\n');
}

main().catch((err) => {
  console.error('[ppob-listener] Fatal error saat startup:', err);
  process.exit(1);
});

process.on('SIGINT', () => {
  console.log('\n[ppob-listener] Dihentikan.');
  process.exit(0);
});
