/**
 * pricing.js
 * Perhitungan harga jual + fungsi tanda tangan harga (Price Signer).
 *
 * Model harga (disederhanakan sesuai keputusan terakhir):
 *   - Default: harga_jual = harga_modal (apa adanya dari Digiflazz, TANPA
 *     markup otomatis). Modal masuk lebih dulu, Dev isi margin manual
 *     pelan-pelan lewat admin panel kapan pun siap — produk tetap tampil
 *     & bisa dibeli selama masa itu, bukan disembunyikan.
 *   - Kalau harga_jual_manual sudah diisi Dev → PAKAI angka itu, apa pun
 *     nilainya (bisa di atas atau di bawah harga_modal, terserah Dev).
 *   - Pascabayar: harga_jual = harga_modal + biaya_admin_tambahan (kalau
 *     diisi Dev). TIDAK PERNAH menerima harga_jual_manual (override total
 *     harga) — komisi/tagihan tetap apa adanya dari Digiflazz, Dev cuma
 *     bisa nambah biaya admin di atasnya, bukan ganti angka totalnya.
 */

const { ethers } = require('ethers');
require('dotenv').config();

// Koneksi baca-saja ke BSC — dipakai khusus untuk ambil harga INDC
// real-time dari kontrak INDC Market (bukan untuk kirim transaksi apapun).
const readProvider = new ethers.JsonRpcProvider(process.env.RPC_URL);
const INDC_MARKET_ADDRESS = '0xAA488c83Dbf3bDd93543559150a0180AB56BB42E';
const indcMarketContract = new ethers.Contract(
  INDC_MARKET_ADDRESS,
  ['function currentPrice() view returns (uint256)'],
  readProvider
);

/**
 * Ambil harga INDC saat ini dalam USDT (18 desimal), LANGSUNG dari
 * kontrak INDC Market — bukan angka yang diisi manual siapapun. Dipakai
 * untuk "menyegel" harga INDC ke dalam signature pembayaran INDC, supaya
 * kontrak bisa memverifikasi jumlah INDC yang dikirim user itu wajar.
 */
async function ambilHargaIndcLive() {
  return indcMarketContract.currentPrice();
}

/**
 * @param {number} hargaModal        Harga modal dari katalog (Rupiah)
 * @param {number|null} hargaJualManual  Harga override dari Dev, atau null
 * @param {boolean} isPascabayar     True kalau kategori Pascabayar
 * @param {number|null} biayaAdminTambahan  Khusus pascabayar — biaya admin
 *   tambahan yang Dev tentukan (di atas biaya admin asli dari Digiflazz)
 * @returns {{ hargaJual: number, fee: number }}
 */
function hitungHargaJual(hargaModal, hargaJualManual, isPascabayar, biayaAdminTambahan) {
  if (isPascabayar) {
    const tambahan = biayaAdminTambahan || 0;
    return { hargaJual: hargaModal + tambahan, fee: tambahan };
  }
  if (hargaJualManual != null) {
    return { hargaJual: hargaJualManual, fee: hargaJualManual - hargaModal };
  }
  return { hargaJual: hargaModal, fee: 0 };
}

const priceSignerWallet = new ethers.Wallet(process.env.PRICE_SIGNER_PRIVATE_KEY);

/**
 * Tanda tangani quote harga — HARUS identik dengan skema verifikasi
 * di kontrak (_verifyPriceSignature):
 *
 *   messageHash = keccak256(orderId, productCode, modalUsdt, profitUsdt, expiry, contractAddress)
 *   signature   = personal_sign(messageHash)
 *
 * @param {string} orderId       bytes32 hex string
 * @param {string} productCode  bytes32 hex string (hasil encodeProductCode)
 * @param {bigint} modalUsdt    dalam satuan terkecil USDT (18 desimal)
 * @param {bigint} profitUsdt   dalam satuan terkecil USDT (18 desimal)
 * @param {number} expiry        unix timestamp (detik)
 * @param {string} contractAddress alamat PPOBGateway
 */
async function signQuote(orderId, productCode, modalUsdt, profitUsdt, expiry, contractAddress) {
  const messageHash = ethers.solidityPackedKeccak256(
    ['bytes32', 'bytes32', 'uint256', 'uint256', 'uint256', 'address'],
    [orderId, productCode, modalUsdt, profitUsdt, expiry, contractAddress]
  );

  // ethers otomatis membungkus dengan prefix "\x19Ethereum Signed Message:\n32"
  // saat menandatangani 32 byte — cocok dengan skema ecrecover di kontrak.
  const signature = await priceSignerWallet.signMessage(ethers.getBytes(messageHash));
  return signature;
}

/**
 * Versi khusus untuk pembayaran INDC — signature-nya JUGA "menyegel"
 * harga INDC saat itu (indcPriceUsdt), urutan field HARUS PERSIS sama
 * dengan _verifyPriceSignatureWithIndcPrice di kontrak, kalau tidak
 * signature bakal selalu dianggap tidak valid.
 *
 * @param {bigint} indcPriceUsdt harga 1 INDC dalam USDT (18 desimal),
 *   didapat dari ambilHargaIndcLive() — BUKAN angka manual
 */
async function signQuoteWithIndcPrice(orderId, productCode, modalUsdt, profitUsdt, indcPriceUsdt, expiry, contractAddress) {
  const messageHash = ethers.solidityPackedKeccak256(
    ['bytes32', 'bytes32', 'uint256', 'uint256', 'uint256', 'uint256', 'address'],
    [orderId, productCode, modalUsdt, profitUsdt, indcPriceUsdt, expiry, contractAddress]
  );
  const signature = await priceSignerWallet.signMessage(ethers.getBytes(messageHash));
  return signature;
}

// ═══════════════════════════════════════════════════════════════
//  KONTRAK PPOBGatewayV2 — quote multi-token (USDT, BNB, BTC, INDC)
// ═══════════════════════════════════════════════════════════════
// Alamat tetap (BSC mainnet), sama persis dengan yang ditanam di kontrak V2.
const V2_TOKEN = {
  usdt: '0x55d398326f99059fF775485246999027B3197955',
  bnb:  '0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c', // WBNB (kontrak membungkus BNB otomatis)
  btc:  '0x7130d2A12B9BCbFAe4f2634d864A1Ee1Ce3Ead9c', // BTCB
  indc: '0xd87DA6BaF2C127f93b7215Ae527D5785292DdD41',
};
const PANCAKE_V2_ROUTER = '0x10ED43C718714eb63d5aA57B78B54704E256024E';
const routerContract = new ethers.Contract(
  PANCAKE_V2_ROUTER,
  ['function getAmountsOut(uint256 amountIn, address[] path) view returns (uint256[] amounts)'],
  readProvider
);
const erc20DecimalsAbi = ['function decimals() view returns (uint8)'];

// Cadangan untuk BNB/BTC: jumlah yang diminta dari member dilebihkan sedikit
// supaya setelah ditukar ke USDT (biaya pool + slippage) nilainya tetap cukup.
// Default 1.5% (150 bps). Bisa diubah lewat .env: QUOTE_SWAP_BUFFER_BPS
const SWAP_BUFFER_BPS = BigInt(process.env.QUOTE_SWAP_BUFFER_BPS || '150');

const _decCache = {};
async function desimalToken(addr) {
  const k = addr.toLowerCase();
  if (_decCache[k] != null) return _decCache[k];
  const d = Number(await new ethers.Contract(addr, erc20DecimalsAbi, readProvider).decimals());
  _decCache[k] = d;
  return d;
}

// Cache harga 10 detik — supaya banyak orang minta quote bersamaan tidak
// membanjiri RPC. Quote sendiri berlaku QUOTE_VALIDITY_SECONDS.
const _priceCache = {};
/**
 * Harga 1 token dalam USDT (18 desimal), dari pool PancakeSwap V2 saat ini.
 * Dipakai untuk BNB, BTC, dan INDC.
 */
async function hargaTokenUsdt(addr) {
  const k = addr.toLowerCase();
  const c = _priceCache[k];
  if (c && Date.now() - c.t < 10000) return c.v;
  const dec = await desimalToken(addr);
  const one = 10n ** BigInt(dec);
  const out = await routerContract.getAmountsOut(one, [addr, V2_TOKEN.usdt]);
  const v = out[1];
  if (v <= 0n) throw new Error('harga token 0 dari pool');
  _priceCache[k] = { v, t: Date.now() };
  return v;
}

/**
 * Hitung jumlah token yang harus dibayar member untuk nilai usdValue (USD,
 * 18 desimal = modal + profit).
 *  - USDT : persis usdValue
 *  - BNB/BTC : harga pool + cadangan SWAP_BUFFER_BPS
 *  - INDC : harga pool saat ini (INDC ditampung, tidak dijual, tanpa cadangan)
 * @returns {{token:string, amountIn:bigint, decimals:number, priceUsdt:bigint|null}}
 */
async function hitungJumlahBayarV2(metode, usdValue) {
  const token = V2_TOKEN[metode];
  if (!token) throw new Error('metode bayar tidak dikenal: ' + metode);
  if (metode === 'usdt') {
    return { token, amountIn: usdValue, decimals: 18, priceUsdt: null };
  }
  const dec = await desimalToken(token);
  const price = await hargaTokenUsdt(token);
  let amountIn = (usdValue * (10n ** BigInt(dec))) / price;
  if (metode === 'bnb' || metode === 'btc') {
    amountIn = (amountIn * (10000n + SWAP_BUFFER_BPS)) / 10000n;
  }
  // pembulatan ke atas 1 satuan terkecil supaya tidak kurang
  amountIn += 1n;
  return { token, amountIn, decimals: dec, priceUsdt: price };
}

/**
 * Tanda tangan quote untuk PPOBGatewayV2 — HARUS identik dengan _checkQuote
 * di kontrak:
 *   keccak256(abi.encodePacked(orderId, productCode, msg.sender, token,
 *     amountIn, modalUsdt, profitUsdt, expiry, address(this), block.chainid))
 * lalu personal_sign. "wallet" = alamat member yang akan mengirim transaksi
 * (msg.sender) — quote hanya sah untuk wallet itu.
 */
async function signQuoteV2(orderId, productCode, wallet, token, amountIn, modalUsdt, profitUsdt, expiry, contractAddress) {
  const messageHash = ethers.solidityPackedKeccak256(
    ['bytes32', 'bytes32', 'address', 'address', 'uint256', 'uint256', 'uint256', 'uint256', 'address', 'uint256'],
    [orderId, productCode, wallet, token, amountIn, modalUsdt, profitUsdt, expiry, contractAddress, 56]
  );
  return priceSignerWallet.signMessage(ethers.getBytes(messageHash));
}

module.exports = {
  hitungHargaJual,
  signQuote,
  signQuoteWithIndcPrice,
  ambilHargaIndcLive,
  V2_TOKEN,
  hargaTokenUsdt,
  hitungJumlahBayarV2,
  signQuoteV2,
  priceSignerAddress: priceSignerWallet.address,
};
