// DIAGNOSA asal angka volume VIP — hanya MEMBACA. Pakai: node diag-vol.js 0xWALLET
const { ethers } = require('ethers');
const p = new ethers.providers.StaticJsonRpcProvider('https://bsc-dataseed1.binance.org', 56);
const W = process.argv[2];
const vip = new ethers.Contract('0xB13A4274D7D3606bEa3782788A47D9c2a0f3c303', ['function getUserProgress(address) view returns (uint256 vol,uint256 pct,bool canClaim,uint8 status,uint256 qdl,uint256 exp,uint256 snap)'], p);
const agg = new ethers.Contract('0xD4109384EB4086E37265ec71f11e443269bf5110', ['function getUserVolume(address) view returns (uint256)'], p);
const gw = new ethers.Contract('0xeC60Dfa11BB42758049E887bB787000648417b4D', ['function getMyDownlineTree(address root) view returns (tuple(address user,uint8 level,uint256 stakedUsdt,uint256 reportedUsdt,uint256 pendingUsdt,bool isSynced)[])'], p);
const rm = new ethers.Contract('0xde257f4C4fe50A650E7D7771ebe43a842CBE35D9', ['function getDirectDownlines(address) view returns (address[])'], p);
const u = (x) => Number(ethers.utils.formatUnits(x, 18)).toFixed(2);
(async () => {
  console.log('== VOLUME', W);
  console.log('Aggregator volume wallet ini =', u(await agg.getUserVolume(W)));
  console.log('VIP getUserProgress.vol wallet ini =', u((await vip.getUserProgress(W)).vol));
  const tr = await gw.callStatic.getMyDownlineTree(W, { gasLimit: 100000000 });
  let sS = ethers.BigNumber.from(0), sR = ethers.BigNumber.from(0);
  tr.forEach((x) => { sS = sS.add(x.stakedUsdt); sR = sR.add(x.reportedUsdt); });
  console.log('Pohon sinkron: total stake', u(sS), '| total dilaporkan', u(sR));
  for (const d of await rm.getDirectDownlines(W)) {
    const a = await agg.getUserVolume(d); const g = await vip.getUserProgress(d);
    console.log('DL', d.slice(0, 10), '| aggregator', u(a), '| vip.vol', u(g.vol));
  }
})().catch((e) => console.log('GAGAL', (e.reason || e.message || '').slice(0, 120)));
