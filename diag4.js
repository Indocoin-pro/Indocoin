// Diagnosa READ-ONLY kenapa kredit jalur 1 gagal "cannot estimate gas". Tidak mengirim transaksi.
const fs = require('fs');
try { fs.readFileSync('/root/keeper/.env', 'utf8').split('\n').forEach((l) => { const m = l.match(/^\s*([A-Z_0-9]+)\s*=\s*(.*)\s*$/); if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^["']|["']$/g, ''); }); } catch (e) {}
const { ethers } = require('/root/keeper/node_modules/ethers');
const J = '0x293ae0d56583D2acd7dca4a62c0DF84923c259d6';
const ABI = ['function kredit(address,uint8,uint256,bytes32)', 'function hak(address) view returns (uint256)', 'function aktif(uint256) view returns (bool)',
  'function pengisi(address) view returns (bool)', 'function maxHarian(uint256) view returns (uint256)', 'function owner() view returns (address)', 'function darurat() view returns (bool)'];
(async () => {
  const p = new ethers.providers.StaticJsonRpcProvider(process.env.RPC_URL, 56);
  const w = new ethers.Wallet(process.env.KEEPER_PK, p);
  const c = new ethers.Contract(J, ABI, p);
  console.log('keeper', w.address, 'BNB', ethers.utils.formatEther(await p.getBalance(w.address)));
  for (const [n, f] of [['aktif(1)', () => c.aktif(1)], ['pengisi(keeper)', () => c.pengisi(w.address)], ['maxHarian(1)', () => c.maxHarian(1)], ['darurat', () => c.darurat()]]) {
    try { console.log(n, String(await f())); } catch (e) { console.log(n, 'ERROR', e.reason || e.code); }
  }
  const users = ['0x36358EdD90d9a60fE6511482075124920320B2A3', '0xC3732Aac39009100e6d4B14B0EcAE1A51455D119', '0xE56082FE3e20b3CbC55981a4d3C46E3956dCcE1C', '0xa16E9579E19eB19e6E24B211121BdCD7996809Cc'];
  const iface = new ethers.utils.Interface(ABI);
  for (const u of users) {
    let hak = '?'; try { hak = ethers.utils.formatUnits(await c.hak(u), 18); } catch (e) {}
    const data = iface.encodeFunctionData('kredit', [u, 1, ethers.utils.parseEther('1'), ethers.utils.id('DIAG:' + Date.now() + u)]);
    let hasil;
    try { await p.call({ from: w.address, to: J, data }); hasil = 'OK (tidak revert)'; }
    catch (e) {
      const d = (e.error && e.error.data) || e.data || (e.body && (JSON.parse(e.body).error || {}).data);
      let alasan = e.reason || '';
      try { if (typeof d === 'string' && d.startsWith('0x08c379a0')) alasan = ethers.utils.defaultAbiCoder.decode(['string'], '0x' + d.slice(10))[0]; } catch (x) {}
      hasil = 'REVERT: ' + (alasan || (d || e.message || '').toString().slice(0, 120));
    }
    console.log(u, 'hak', hak, '->', hasil);
  }
})().catch((e) => console.log('diag error', e.message));
