/**
 * blockchain.js
 * Interaksi ke smart contract PPOBGateway — dengarkan event OrderCreated,
 * dan lapor balik status (reportOrderSuccess/reportOrderFailed) memakai
 * wallet Backend Operator.
 */

const { ethers } = require('ethers');
require('dotenv').config();

const PPOB_GATEWAY_ABI = [
  'event OrderCreated(bytes32 indexed orderId, address indexed user, bytes32 indexed productCode, uint8 method, uint256 amountPaid, uint256 modalUsdt, uint256 profitUsdt)',
  'event OrderSucceeded(bytes32 indexed orderId)',
  'event OrderRefunded(bytes32 indexed orderId, bool byTimeout)',
  'event BuybackExecuted(uint256 usdtSpent, uint256 indcReceived)',
  'function reportOrderSuccess(bytes32 orderId) external',
  'function reportOrderFailed(bytes32 orderId) external',
  'function getOrder(bytes32 orderId) external view returns (tuple(address user, bytes32 productCode, uint8 method, uint256 amountPaid, uint256 modalUsdt, uint256 profitUsdt, uint8 status, uint256 createdAt))',
  'function paused() external view returns (bool)',
  'function getRedemptionVaultStatus() external view returns (uint256 available, uint256 reserved)',
  'function getPoolStatus() external view returns (uint256 buybackPending, uint256 burnPending, uint256 nextBuybackThreshold, uint256 nextBurnThreshold)',
];

const PAYMENT_METHOD = { 0: 'USDT', 1: 'PLATFORM_INDC', 2: 'EXTERNAL_INDC' };
const ORDER_STATUS = { 0: 'CREATED', 1: 'SUCCESS', 2: 'REFUNDED' };

// ── Kontrak PPOBGatewayV2 (baru) ─────────────────────────────────
const PPOB_V2_ADDRESS = process.env.PPOB_GATEWAY_V2_ADDRESS || '0xBFa2aCF21D6565EC50D351064892F038B505aC4F';
const PPOB_V2_ABI = [
  'event OrderCreated(bytes32 indexed orderId, address indexed user, bytes32 indexed productCode, uint8 method, uint256 amountPaid, uint256 modalUsdt, uint256 profitUsdt)',
  'event OrderToken(bytes32 indexed orderId, address token)',
  'event OrderSucceeded(bytes32 indexed orderId)',
  'event OrderRefunded(bytes32 indexed orderId, bool byTimeout)',
  'event SwapHeld(bytes32 indexed orderId)',
  'event BuybackExecuted(uint256 usdtSpent, uint256 indcReceived)',
  'function reportOrderSuccess(bytes32 orderId) external',
  'function reportOrderFailed(bytes32 orderId) external',
  'function getOrder(bytes32 orderId) external view returns (tuple(address user, bytes32 productCode, uint8 method, uint256 amountPaid, uint256 modalUsdt, uint256 profitUsdt, uint8 status, uint256 createdAt, address token, bool held))',
  'function paused() external view returns (bool)',
  'function getStatus() external view returns (tuple(uint256 modalClaimable, uint256 marginPending, uint256 cadangan, uint256 cadanganReserved, uint256 cadanganFree, uint256 usdtBalance, uint256 buybackBps, uint256 minFlush, uint256 flushCooldown, uint256 lastFlush, uint256 totalBuybackIndc, uint256 fiatDailyCap, uint256 fiatDrawnToday, uint256 maxIndcOrderUsd, bool paused, bool fiatEnabled))',
];
// Metode di kontrak V2: 0 USDT, 1 tukar BNB/BTC ke USDT, 2 INDC, 3 Rupiah
const PAYMENT_METHOD_V2 = { 0: 'USDT', 1: 'SWAP', 2: 'INDC_V2', 3: 'FIAT' };

// staticNetwork: BSC Mainnet (chainId 56) — dipatri langsung supaya ethers
// tidak mengirim request tambahan (eth_chainId + net_version) tiap kali
// provider dibuat, mengurangi risiko kena rate limit RPC publik.
const provider = new ethers.JsonRpcProvider(process.env.RPC_URL, {
  chainId: 56,
  name: 'bnb',
}, { staticNetwork: true });
const backendWallet = new ethers.Wallet(process.env.BACKEND_OPERATOR_PRIVATE_KEY, provider);

// Kontrak LAMA — tetap dipantau selama masa peralihan supaya order yang
// masih berjalan di sana tetap diselesaikan.
const contractOld = new ethers.Contract(
  process.env.PPOB_GATEWAY_ADDRESS,
  PPOB_GATEWAY_ABI,
  backendWallet
);
// Kontrak BARU
const contractV2 = new ethers.Contract(PPOB_V2_ADDRESS, PPOB_V2_ABI, backendWallet);

// Kompatibilitas: kode lain yang memakai "contract" tetap dapat kontrak lama.
const contract = contractOld;

/** Ubah string kode produk (misal "TSEL5") jadi bytes32 untuk on-chain */
function encodeProductCode(str) {
  return ethers.encodeBytes32String(str);
}

/** Kebalikannya — baca bytes32 dari event jadi string biasa */
function decodeProductCode(bytes32Value) {
  try {
    return ethers.decodeBytes32String(bytes32Value);
  } catch {
    return null; // kalau kosong/tidak valid
  }
}

function _mapEventOrder(args, txHash, versi) {
  const map = versi === 2 ? PAYMENT_METHOD_V2 : PAYMENT_METHOD;
  return {
    orderId: args.orderId,
    user: args.user,
    productCode: decodeProductCode(args.productCode),
    method: map[Number(args.method)] || 'UNKNOWN',
    amountPaid: args.amountPaid,
    modalUsdt: args.modalUsdt,
    profitUsdt: args.profitUsdt,
    txHash,
    versi,
  };
}

/**
 * Dengarkan event OrderCreated secara real-time dari KEDUA kontrak
 * (lama dan baru).
 * @param {Function} onOrderCreated  callback(orderData)
 */
function listenForOrders(onOrderCreated, opts = {}) {
  // Polling eth_getLogs (BUKAN filter eth_newFilter) supaya jalan di semua RPC
  // (Ankr dll menonaktifkan filter) dan tidak kena "filter not found".
  _mulaiPolling('order', {
    fromBlock: opts.fromBlock,
    onProgress: opts.onProgress,
    scan: async (from, to) => {
      const [evOld, evV2] = await Promise.all([
        contractOld.queryFilter('OrderCreated', from, to),
        contractV2.queryFilter('OrderCreated', from, to),
      ]);
      const semua = [
        ...evOld.map((e) => ({ blk: e.blockNumber, idx: e.index, o: _mapEventOrder(e.args, e.transactionHash, 1) })),
        ...evV2.map((e) => ({ blk: e.blockNumber, idx: e.index, o: _mapEventOrder(e.args, e.transactionHash, 2) })),
      ].sort((x, y) => (x.blk - y.blk) || (x.idx - y.idx));
      for (const it of semua) await onOrderCreated(it.o);
    },
  });
  console.log('[blockchain.js] Mendengarkan event OrderCreated (polling) dari', process.env.PPOB_GATEWAY_ADDRESS, '(lama) dan', PPOB_V2_ADDRESS, '(V2)');
}

// Polling umum: tiap POLL_MS ambil log dari blok setelah kursor sampai head.
// Kursor hanya maju kalau scan sukses, jadi gagal RPC tidak melewati blok.
const POLL_MS = Number(process.env.LISTENER_POLL_MS) || 10000;
const POLL_CHUNK = 900;
function _mulaiPolling(nama, { fromBlock, onProgress, scan }) {
  let cursor = null; // blok terakhir yang sudah diproses
  if (Number.isFinite(fromBlock) && fromBlock > 0) cursor = fromBlock;
  let gagalBeruntun = 0;
  async function putaran() {
    try {
      const head = await provider.getBlockNumber();
      if (cursor === null) cursor = head; // pertama kali: mulai dari sekarang
      while (cursor < head) {
        const from = cursor + 1;
        const to = Math.min(head, cursor + POLL_CHUNK);
        await scan(from, to);
        cursor = to;
        if (onProgress) { try { onProgress(cursor); } catch (_) {} }
      }
      gagalBeruntun = 0;
    } catch (err) {
      gagalBeruntun++;
      if (gagalBeruntun === 1 || gagalBeruntun % 10 === 0) {
        console.warn(`[blockchain.js] Polling ${nama} gagal (${err.code || err.message}), diulang otomatis (${gagalBeruntun}x).`);
      }
    } finally {
      setTimeout(putaran, POLL_MS);
    }
  }
  putaran();
}

/**
 * Ambil ulang riwayat event dari rentang blok tertentu — dipakai saat
 * listener baru start/restart, supaya order yang terjadi selagi backend
 * offline tetap tertangkap. Memindai kontrak lama DAN baru.
 */
async function getPastOrders(fromBlock, toBlock) {
  const endBlock = toBlock !== undefined ? toBlock : await provider.getBlockNumber();
  const [evOld, evV2] = await Promise.all([
    contractOld.queryFilter('OrderCreated', fromBlock, endBlock),
    contractV2.queryFilter('OrderCreated', fromBlock, endBlock),
  ]);
  return [
    ...evOld.map((e) => _mapEventOrder(e.args, e.transactionHash, 1)),
    ...evV2.map((e) => _mapEventOrder(e.args, e.transactionHash, 2)),
  ];
}

const ZERO_ADDR = /^0x0+$/;
// Ingat order ini ada di kontrak mana (hindari panggilan RPC berulang)
const _versiOrder = new Map();

/**
 * Cari order di kontrak baru dulu, lalu kontrak lama. Mengembalikan
 * { versi, contract, order(raw) }. Kalau tidak ada di keduanya, getOrder
 * kontrak lama melempar "Order tidak ditemukan" (perilaku lama dipertahankan).
 */
async function _cariOrder(orderId) {
  const cached = _versiOrder.get(orderId);
  if (cached === 2) return { versi: 2, contract: contractV2, order: await contractV2.getOrder(orderId) };
  if (cached === 1) return { versi: 1, contract: contractOld, order: await contractOld.getOrder(orderId) };

  const o2 = await contractV2.getOrder(orderId);
  if (o2.user && !ZERO_ADDR.test(o2.user)) {
    _versiOrder.set(orderId, 2);
    return { versi: 2, contract: contractV2, order: o2 };
  }
  const o1 = await contractOld.getOrder(orderId); // melempar kalau tidak ada
  _versiOrder.set(orderId, 1);
  return { versi: 1, contract: contractOld, order: o1 };
}

async function getOnchainOrder(orderId) {
  const { versi, order } = await _cariOrder(orderId);
  const map = versi === 2 ? PAYMENT_METHOD_V2 : PAYMENT_METHOD;
  return {
    versi,
    user: order.user,
    productCode: decodeProductCode(order.productCode),
    method: map[Number(order.method)],
    amountPaid: order.amountPaid,
    modalUsdt: order.modalUsdt,
    profitUsdt: order.profitUsdt,
    status: ORDER_STATUS[Number(order.status)],
    createdAt: Number(order.createdAt),
    token: versi === 2 ? order.token : null,
  };
}

/**
 * Lapor sukses ke kontrak yang tepat (lama/baru). Dana didistribusikan
 * OTOMATIS oleh kontrak setelah ini dipanggil.
 */
async function reportSuccess(orderId) {
  const { contract: c } = await _cariOrder(orderId);
  const tx = await c.reportOrderSuccess(orderId);
  const receipt = await tx.wait();
  return receipt.hash;
}

/** Lapor gagal — kontrak otomatis refund penuh ke user (token yang sama). */
async function reportFailed(orderId) {
  const { contract: c } = await _cariOrder(orderId);
  const tx = await c.reportOrderFailed(orderId);
  const receipt = await tx.wait();
  return receipt.hash;
}

/**
 * Status pause. Listener hanya memproses order saat kontrak TIDAK dijeda;
 * kontrak lama dan baru dicek masing-masing sesuai versi order (lihat
 * isPausedFor). Fungsi ini tetap ada untuk kompatibilitas: true hanya kalau
 * KEDUANYA dijeda.
 */
async function isPaused() {
  const [a, b] = await Promise.all([contractOld.paused(), contractV2.paused()]);
  return a && b;
}

async function isPausedFor(versi) {
  return versi === 2 ? contractV2.paused() : contractOld.paused();
}

/**
 * Statistik untuk /api/pool-stats. Memakai kontrak BARU:
 *  - available = Cadangan USDT yang masih bebas (pengganti "Dana Likuid")
 *  - buybackPending = margin yang menunggu ditukar/dibagi
 */
async function getRedemptionVaultStatus() {
  const s = await contractV2.getStatus();
  return {
    available: Number(ethers.formatUnits(s.cadanganFree, 18)),
    reserved: Number(ethers.formatUnits(s.cadanganReserved, 18)),
  };
}

async function getPoolStatus() {
  const s = await contractV2.getStatus();
  return {
    buybackPending: Number(ethers.formatUnits(s.marginPending, 18)),
    burnPending: 0,
    nextBuybackThreshold: Number(ethers.formatUnits(s.minFlush, 18)),
    nextBurnThreshold: 0,
  };
}

/**
 * Dengarkan event BuybackExecuted dari kontrak BARU (kontrak lama sudah
 * dicatat sebelumnya). INDC baru: desimal dibaca dari token.
 */
let _indcDec = null;
async function _desimalIndc() {
  if (_indcDec != null) return _indcDec;
  const t = new ethers.Contract('0xd87DA6BaF2C127f93b7215Ae527D5785292DdD41', ['function decimals() view returns (uint8)'], provider);
  _indcDec = Number(await t.decimals());
  return _indcDec;
}

function listenForBuyback(onBuybackExecuted) {
  _mulaiPolling('buyback', {
    scan: async (from, to) => {
      const [evOld, evV2] = await Promise.all([
        contractOld.queryFilter('BuybackExecuted', from, to),
        contractV2.queryFilter('BuybackExecuted', from, to),
      ]);
      for (const e of evOld) {
        onBuybackExecuted({
          usdtSpent: Number(ethers.formatUnits(e.args[0], 18)),
          indcReceived: Number(ethers.formatUnits(e.args[1], 9)), // INDC lama = 9 desimal
          txHash: e.transactionHash,
        });
      }
      if (evV2.length) {
        const dec = await _desimalIndc();
        for (const e of evV2) {
          onBuybackExecuted({
            usdtSpent: Number(ethers.formatUnits(e.args[0], 18)),
            indcReceived: Number(ethers.formatUnits(e.args[1], dec)),
            txHash: e.transactionHash,
          });
        }
      }
    },
  });
  console.log('[blockchain.js] Mendengarkan event BuybackExecuted (polling, lama + V2)');
}

module.exports = {
  contract,
  contractOld,
  contractV2,
  PPOB_V2_ADDRESS,
  provider,
  listenForOrders,
  getPastOrders,
  getOnchainOrder,
  reportSuccess,
  reportFailed,
  isPaused,
  isPausedFor,
  encodeProductCode,
  decodeProductCode,
  getRedemptionVaultStatus,
  getPoolStatus,
  listenForBuyback,
};
