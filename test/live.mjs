import { readFileSync, existsSync } from 'node:fs';
import assert from 'node:assert/strict';
import { openBtt } from '../app/lib/btt.js';
import { openExport } from '../app/lib/export.js';
import { buildModel } from '../app/lib/model.js';
import { ADV_AA, hex } from '../app/lib/ble.js';
import { livePacket, watchList, toTxt } from '../app/lib/live.js';

const f = process.argv[2] || `${process.env.HOME}/Downloads/BIS.btt`;
if (!existsSync(f)) { console.log(`skipped: ${f} not found`); process.exit(0); }
const orig = buildModel(openBtt(readFileSync(f)).packets);
const receivedWithGoodCrc = orig.packets.filter(p => orig.crc[p.index] === 'ok');
const airWithoutTrailingBytes = p => p.air.subarray(0, 9 + p.air[5]);
const reported = receivedWithGoodCrc.map(p => [p.t, p.rf, p.aa, p.phy, -40, 0, hex(airWithoutTrailingBytes(p)).replace(/ /g, ''), 0]);
const live = reported.map(livePacket);
const m = buildModel(live);
assert.equal(m.bigs.length, orig.bigs.length, 'BIGs found again');
assert.equal(m.items.filter(i => i.cat === 'iso').length, orig.items.filter(i => i.cat === 'iso').length, 'same ISO items');

// The receivers also report packets with a bad CRC, and packets cut short.
const all = buildModel(orig.packets.map(p => livePacket([p.t, p.rf, p.aa, p.phy, -40, 0, hex(airWithoutTrailingBytes(p)).replace(/ /g, ''), 0], p.index)));
assert.ok(all.crc.includes('bad') && all.crc.includes('short'), 'the trace has both kinds');
assert.deepEqual(all.crc, orig.crc, 'every packet keeps its CRC state');
assert.equal(all.bigs.length, orig.bigs.length, 'CRC errors do not hide or add BIGs');

const watch = new Map(watchList(m).map(w => [w.aa, w]));
for (const b of m.bigs) for (const aa of b.bis.keys()) assert.ok(watch.has(aa >>> 0), `BIS AA ${aa.toString(16)} is listened for`);
for (const aa of m.syncs.keys()) assert.ok(watch.has(aa >>> 0), 'periodic advertising is listened for');

const back = openExport(new TextEncoder().encode(toTxt(live)));
assert.equal(back.packets.length, live.length, 'TXT keeps every packet');
assert.deepEqual(back.packets.map(p => [p.aa, p.rf, p.phy]), [...live].sort((a, b) => a.t - b.t).map(p => [p.aa, p.rf, p.phy]), 'with access address, channel and PHY');
assert.equal(buildModel(back.packets).items.filter(i => i.cat === 'iso').length, m.items.filter(i => i.cat === 'iso').length, 'TXT reopens with the same ISO items');
const cut = livePacket([0, 0, ADV_AA, 0, -40, 0, 'd6be898e4025', 0], 0);
assert.deepEqual(openExport(new TextEncoder().encode(toTxt([live[0], { ...cut, t: live[0].t + 1e9 }]))).packets[1]?.air, cut.air, 'TXT keeps a packet cut after its header');
console.log(`${live.length} packets, ${watch.size} access addresses listened for`);
console.log('ok');
