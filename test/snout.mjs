import { readFileSync, existsSync } from 'node:fs';
import assert from 'node:assert/strict';
import { openBtt } from '../app/lib/btt.js';
import { writeSnout, readSnout, isSnout } from '../app/lib/snout.js';
import { toPcap } from '../app/lib/pcap.js';

const packets = [
  { index: 0, t: 1_000_000, dur: 376e6, rf: 0, flags: 4, sigA: 1, sigB: 2, aa: 0x8e89bed6, fo: -2, phy: 0, air: Uint8Array.of(0xd6, 0xbe, 0x89, 0x8e, 0x02, 0x01, 0xaa, 1, 2, 3) },
  { index: 1, t: 2_500_000_000, dur: 80e6, rf: 13, flags: 0, sigA: 0, sigB: 0, aa: 0x4c9e8eea, fo: 3, phy: 1, rssi: -61, air: Uint8Array.of(0xea, 0x8e, 0x9e, 0x4c, 0x00, 0x00, 9, 9, 9), live: true },
];
const extension = "export default { name: 'Mine' };";
const bytes = await writeSnout({ packets, extensions: [extension], presets: [{ name: 'p' }], keys: [{ kind: 'ltk', key: Uint8Array.of(0, 1, 255), note: 'n' }] });
assert.ok(isSnout(bytes));
const back = await readSnout(bytes);
for (const [i, p] of packets.entries()) {
  for (const k of ['t', 'dur', 'rf', 'flags', 'sigA', 'sigB', 'aa', 'fo', 'phy']) assert.equal(back.packets[i][k], p[k], k);
  assert.deepEqual([...back.packets[i].air], [...p.air]);
}
assert.equal(back.packets[1].rssi, -61);
assert.deepEqual(back.extensions, [extension]);
assert.deepEqual(back.presets, [{ name: 'p' }]);
assert.deepEqual([...back.keys[0].key], [0, 1, 255]);
await assert.rejects(readSnout(Uint8Array.of(0x1f, 0x8b, 0, 0)), /not an OpenSnout trace/);

const pcap = new DataView(toPcap(packets).buffer);
assert.equal(pcap.getUint32(0, true), 0xa1b23c4d, 'nanosecond pcap');
assert.equal(pcap.getUint32(20, true), 256, 'LINKTYPE_BLUETOOTH_LE_LL_WITH_PHDR');
assert.equal(pcap.getUint32(24 + 8, true), 10 + 4 + 2 + 1 + 3, 'phdr + AA + header + payload + CRC');
assert.equal(pcap.getUint8(24 + 16), 0, 'RF channel');
assert.equal(pcap.getUint32(24 + 16 + 4, true), 0x8e89bed6, 'reference access address');

const f = process.argv[2] || `${process.env.HOME}/Downloads/BIS.btt`;
if (existsSync(f)) {
  const trace = openBtt(readFileSync(f)).packets;
  const again = (await readSnout(await writeSnout({ packets: trace }))).packets;
  assert.equal(again.length, trace.length);
  assert.ok(trace.every((p, i) => p.t === again[i].t && p.aa === again[i].aa && p.air.length === again[i].air.length));
  console.log(`${trace.length} packets of ${f.split('/').pop()} survive a .snout round trip`);
}
console.log('ok');
