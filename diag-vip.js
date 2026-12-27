// DIAGNOSA status VIP satu wallet — hanya MEMBACA. Pakai: node diag-vip.js 0xWALLET
const { ethers } = require('ethers');
const p = new ethers.providers.StaticJsonRpcProvider('https://bsc-dataseed1.binance.org', 56);
const W = process.argv[2];
if (!W || !ethers.utils.isAddress(W)) { console.log('Pakai: node diag-vip.js 0xALAMAT'); process.exit(1); }
const VIP = '0xB13A4274D7D3606bEa3782788A47D9c2a0f3c303';
const RM = '0xde257f4C4fe50A650E7D7771ebe43a842CBE35D9';
const AGG = '0xD4109384EB4086E37265ec71f11e443269bf5110';
const INDC = '0xD772c96e1beFd2ea9C9a83182c71f4d32f306571';
const ST = ['NONE', 'PENDING_DL', 'PENDING_SLOT', 'AKTIF', 'CLAIMED', 'REFUNDED', 'EXPIRED'];
const vip = new ethers.Contract(VIP, [
  'function getMember(address) view returns (tuple(address wallet,uint256 entryAmount,uint256 bonusAmount,uint256 joinTime,uint256 activatedTime,uint256 expiredTime,uint256 progressUSD,uint256 volumeSnapshot,uint8 status,uint256 queueNumber,address upline))',
  'function getUserProgress(address) view returns (uint256 vol,uint256 pct,bool canClaim,uint8 status,uint256 qdl,uint256 exp,uint256 snap)',
  'function getStats() view returns (uint256 tot,uint256 act,uint256 pdl,uint256 psl,uint256 clm,uint256 ref,uint256 exp)'
], p);
const rm = new ethers.Contract(RM, [
  'function getDirectDownlines(address) view returns (address[])',
  'function getUserInfo(address) view returns (bool registered,address upline)'
], p);
const wel = new ethers.Contract('0xE96A96fbf0DbF778Ce142aEae47254E94c440903', ['function getPositionCount(address) view returns (uint256)','function getPosition(address,uint256) view returns (uint256 indcStaked,uint256 usdtEquivalent,uint256 startTime,uint256 lastCheckpoint,uint256 reward,bool active,bool checkpointPending,uint256 nextCheckpointTime)'], p);
const agg = new ethers.Contract(AGG, ['function getUserVolume(address) view returns (uint256)'], p);
const indc = new ethers.Contract(INDC, ['function balanceOf(address) view returns (uint256)'], p);
const usd = (x) => '$' + Number(ethers.utils.formatUnits(x, 18)).toFixed(2);
const sebab = (e) => (e.reason || e.message || String(e)).slice(0, 110);
const tgl = (t) => (t > 0 ? new Date(t * 1000).toISOString().slice(0, 16).replace('T', ' ') + 'Z' : '-');
(async () => {
  console.log('== DIAGNOSA VIP', W);
  try { const r = await rm.getUserInfo(W); console.log('Terdaftar di referral:', r.registered, '| upline', r.upline); } catch (e) { console.log('getUserInfo ERR', sebab(e)); }
  console.log('Saldo INDC wallet =', Number(ethers.utils.formatUnits(await indc.balanceOf(W), 9)).toFixed(0));
  try {
    const m = await vip.getMember(W);
    console.log('STATUS member =', ST[m.status], '| entry', Number(ethers.utils.formatUnits(m.entryAmount, 9)).toFixed(0), 'INDC | daftar', tgl(m.joinTime.toNumber()), '| aktif', tgl(m.activatedTime.toNumber()), '| kadaluarsa', tgl(m.expiredTime.toNumber()), '| antrean no', m.queueNumber.toString(), '| upline', m.upline);
    console.log('progress tercatat', usd(m.progressUSD), '| snapshot volume', usd(m.volumeSnapshot));
  } catch (e) { console.log('getMember ERR', sebab(e)); }
  try {
    const g = await vip.getUserProgress(W);
    console.log('PROGRESS vol', usd(g.vol), '| pct', g.pct.toString(), '| bisaKlaim', g.canClaim, '| status', ST[g.status], '| downline qualified', g.qdl.toString() + '/2', '| exp', tgl(g.exp.toNumber()), '| snap', usd(g.snap));
  } catch (e) { console.log('getUserProgress ERR', sebab(e)); }
  try { const s = await vip.getStats(); console.log('POOL: total', s.tot.toString(), '| aktif', s.act.toString() + '/50', '| pendingDL', s.pdl.toString(), '| pendingSlot', s.psl.toString(), '| claimed', s.clm.toString()); } catch (e) { console.log('getStats ERR', sebab(e)); }
  try {
    const dl = await rm.getDirectDownlines(W); console.log('DOWNLINE langsung =', dl.length, '(syarat: 2 yang volumenya >= $20)');
    for (const d of dl.slice(0, 15)) {
      let v = '?'; try { v = usd(await agg.getUserVolume(d)); } catch (e) {}
      let stk = '?'; try { const n = (await wel.getPositionCount(d)).toNumber(); let t = ethers.BigNumber.from(0); for (let i = 0; i < n; i++) t = t.add((await wel.getPosition(d, i)).usdtEquivalent); stk = usd(t); } catch (e) {}
      let st = '-'; try { const q = await vip.getMember(d); st = ST[q.status]; } catch (e) {}
      console.log('  DL', d, 'volumeTercatat', v, '| stakeWelcome', stk, '| VIP:', st);
    }
  } catch (e) { console.log('getDirectDownlines ERR', sebab(e)); }

  // data yang sama dengan halaman Sync Downline (kontrak sinkron): stake sebenarnya vs yang sudah dilaporkan
  try {
    const gw = new ethers.Contract('0xeC60Dfa11BB42758049E887bB787000648417b4D', ['function getMyDownlineTree(address root) view returns (tuple(address user,uint8 level,uint256 stakedUsdt,uint256 reportedUsdt,uint256 pendingUsdt,bool isSynced)[])'], p);
    const tr = await gw.callStatic.getMyDownlineTree(W, { gasLimit: 100000000 });
    const belum = tr.filter((x) => !x.isSynced);
    console.log('SYNC-TREE: total downline', tr.length, '| belum tersinkron', belum.length);
    for (const x of tr.filter((y) => y.level === 1)) console.log('  L1', x.user, 'stake', usd(x.stakedUsdt), '| dilaporkan', usd(x.reportedUsdt), '| tertunda', usd(x.pendingUsdt), x.isSynced ? '| SUDAH' : '| BELUM');
    for (const x of belum.filter((y) => y.level > 1).slice(0, 10)) console.log('  L' + x.level, x.user, 'stake', usd(x.stakedUsdt), '| tertunda', usd(x.pendingUsdt), '| BELUM');
  } catch (e) { console.log('SYNC-TREE ERR', sebab(e)); }
})().catch((e) => console.log('GAGAL', sebab(e)));
