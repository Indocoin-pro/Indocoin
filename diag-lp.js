// DIAGNOSA Jalur 7 (Likuiditas) + status aktif semua jalur — hanya MEMBACA
const { ethers } = require('ethers');
const p = new ethers.providers.StaticJsonRpcProvider('https://bsc-dataseed1.binance.org', 56);
const JALUR = '0x293ae0d56583D2acd7dca4a62c0DF84923c259d6';
const NEW = '0xd87DA6BaF2C127f93b7215Ae527D5785292DdD41';
const abi = [
  'function aktif(uint256) view returns (bool)',
  'function lpBonusBps() view returns (uint256)',
  'function lpKunci() view returns (uint256)',
  'function jumlahPosLP() view returns (uint256)',
  'function pendingLP(uint256) view returns (uint256)',
  'function posLP(uint256) view returns (address pemilik,uint256 lp,uint256 mulai,uint256 kunci,uint256 bonusTotal,uint256 bonusDibayar,bool ditarik)'
];
const c = new ethers.Contract(JALUR, abi, p);
const f = (x) => Number(ethers.utils.formatUnits(x, 18)).toFixed(4);
const sebab = (e) => (e.reason || e.message || String(e)).slice(0, 100);
(async () => {
  const st = [];
  for (let j = 1; j <= 11; j++) { try { st.push(j + ':' + ((await c.aktif(j)) ? 'AKTIF' : 'mati')); } catch (e) { st.push(j + ':ERR'); } }
  console.log('STATUS', st.join(' '));
  try { console.log('LP bonus bps =', (await c.lpBonusBps()).toString(), '| masa kunci hari =', (await c.lpKunci()).toNumber() / 86400); } catch (e) { console.log('LP param ERR', sebab(e)); }
  const erc = new ethers.Contract(NEW, ['function balanceOf(address) view returns (uint256)'], p);
  console.log('INDC baru di kontrak =', f(await erc.balanceOf(JALUR)));
  const n = (await c.jumlahPosLP()).toNumber(); console.log('POSISI LP total =', n);
  const now = Math.floor(Date.now() / 1000); let aktifN = 0, pendTot = ethers.BigNumber.from(0);
  for (let i = 0; i < Math.min(n, 40); i++) {
    try {
      const x = await c.posLP(i); const pend = await c.pendingLP(i);
      if (!x.ditarik) { aktifN++; pendTot = pendTot.add(pend); }
      console.log('POS', i, x.pemilik.slice(0, 8), 'LP', f(x.lp), 'bonusTotal', f(x.bonusTotal), 'dibayar', f(x.bonusDibayar), 'siapDiambil', f(pend), x.ditarik ? '(ditarik)' : '', 'mulai', Math.round((now - x.mulai.toNumber()) / 86400) + ' hari lalu');
    } catch (e) { console.log('POS', i, 'ERR', sebab(e)); }
  }
  console.log('RINGKAS LP: posisi aktif', aktifN, '| total siap diambil', f(pendTot));
})().catch((e) => console.log('GAGAL', sebab(e)));
