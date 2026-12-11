import { readFileSync, existsSync } from 'node:fs';
import assert from 'node:assert/strict';
import { openBtt } from '../app/lib/btt.js';
import { whiten } from '../app/lib/export.js';
import { rfToChannel } from '../app/lib/ble.js';
import { isPcap, readPcap, toPcap } from '../app/lib/pcap.js';

const adv = Uint8Array.of(0xd6, 0xbe, 0x89, 0x8e, 0x00, 0x06, 0x11, 0x22, 0x33, 0x44, 0x55, 0x66, 0xa1, 0xb2, 0xc3);
const data = Uint8Array.of(0xea, 0x8e, 0x9e, 0x4c, 0x01, 0x00, 0x0d, 0x0e, 0x0f);
const packets = [
  { t: 1_000_000, rf: 0, aa: 0x8e89bed6, phy: 0, rssi: -61, air: adv },
  { t: 2_500_000_000_000, rf: 13, aa: 0x4c9e8eea, phy: 1, air: data },
];

function phdrFrame({ rf, rssi, phy, air }, { dewhitened = true } = {}) {
  const f = new Uint8Array(10 + air.length), v = new DataView(f.buffer);
  f[0] = rf;
  v.setInt8(1, rssi ?? 0);
  v.setUint16(8, (dewhitened ? 1 : 0) | (rssi === undefined ? 0 : 2) | (phy << 14), true);
  f.set(air, 10);
  if (!dewhitened) f.set(whiten(air.subarray(4), rfToChannel(rf)), 14);
  return f;
}

function classic(frames, { le = true, ns = false, linkType = 256 } = {}) {
  const out = new Uint8Array(24 + frames.reduce((n, x) => n + 16 + x.f.length, 0)), v = new DataView(out.buffer);
  v.setUint32(0, ns ? 0xa1b23c4d : 0xa1b2c3d4, le); v.setUint16(4, 2, le); v.setUint16(6, 4, le);
  v.setUint32(16, 0xffff, le); v.setUint32(20, linkType, le);
  let o = 24;
  for (const { sec, frac, f } of frames) {
    v.setUint32(o, sec, le); v.setUint32(o + 4, frac, le); v.setUint32(o + 8, f.length, le); v.setUint32(o + 12, f.length, le);
    out.set(f, o + 16); o += 16 + f.length;
  }
  return out;
}

function ng(frames, { le = true, tsresol, linkType = 256 } = {}) {
  const blocks = [];
  const block = (type, body) => {
    const b = new Uint8Array(12 + Math.ceil(body.length / 4) * 4), v = new DataView(b.buffer);
    v.setUint32(0, type, le); v.setUint32(4, b.length, le); b.set(body, 8); v.setUint32(b.length - 4, b.length, le);
    blocks.push(b);
  };
  const shb = new DataView(new ArrayBuffer(16));
  shb.setUint32(0, 0x1a2b3c4d, le); shb.setUint16(4, 1, le); shb.setBigInt64(8, -1n, le);
  block(0x0a0d0d0a, new Uint8Array(shb.buffer));
  const idb = new DataView(new ArrayBuffer(tsresol === undefined ? 12 : 20));
  idb.setUint16(0, linkType, le); idb.setUint32(4, 0xffff, le);
  if (tsresol !== undefined) { idb.setUint16(8, 9, le); idb.setUint16(10, 1, le); idb.setUint8(12, tsresol); }
  block(1, new Uint8Array(idb.buffer));
  for (const { ticks, f } of frames) {
    const epb = new Uint8Array(20 + f.length), v = new DataView(epb.buffer);
    v.setUint32(4, Number(ticks >> 32n), le); v.setUint32(8, Number(ticks & 0xffffffffn), le);
    v.setUint32(12, f.length, le); v.setUint32(16, f.length, le); epb.set(f, 20);
    block(6, epb);
  }
  return Uint8Array.from(blocks.flatMap(b => [...b]));
}

function same(got, want) {
  assert.equal(got.length, want.length, 'packet count');
  for (const [i, p] of want.entries()) {
    for (const k of ['t', 'rf', 'aa', 'phy', 'rssi']) assert.equal(got[i][k], p[k], `packet ${i} ${k}`);
    assert.deepEqual([...got[i].air], [...p.air], `packet ${i} air`);
    assert.equal(got[i].index, i);
  }
}

const back = readPcap(toPcap(packets)).packets;
same(back, packets);
assert.ok(back.every(p => p.dur > 0 && p.fo === 0 && p.flags === 0));

const usFrames = packets.map(p => ({ sec: Math.floor(p.t / 1e12), frac: (p.t % 1e12) / 1e6, f: phdrFrame(p) }));
same(readPcap(classic(usFrames, { le: false })).packets, packets);

const whitened = packets.map(p => ({ sec: Math.floor(p.t / 1e12), frac: (p.t % 1e12) / 1e6, f: phdrFrame(p, { dewhitened: false }) }));
same(readPcap(classic(whitened)).packets, packets);

const ticksAt = (p, perSecond) => BigInt(p.t) * perSecond / 10n ** 12n;
for (const le of [true, false]) {
  same(readPcap(ng(packets.map(p => ({ ticks: ticksAt(p, 10n ** 6n), f: phdrFrame(p) })), { le })).packets, packets);
  same(readPcap(ng(packets.map(p => ({ ticks: ticksAt(p, 10n ** 9n), f: phdrFrame(p) })), { le, tsresol: 9 })).packets, packets);
}
const binary = readPcap(ng([{ ticks: 3n << 20n, f: phdrFrame(packets[0]) }], { tsresol: 0x80 | 20 })).packets;
assert.equal(binary[0].t, 3e12);

const epoch = readPcap(classic(packets.map((p, i) => ({ sec: 1_765_400_000 + i, frac: 250, f: phdrFrame(p) })))).packets;
assert.deepEqual(epoch.map(p => p.t), [0, 1e12]);

assert.ok(isPcap(toPcap(packets)) && isPcap(ng([])) && !isPcap(Uint8Array.of(0x1f, 0x8b, 0, 0)) && !isPcap(new Uint8Array(2)));
assert.throws(() => readPcap(classic(usFrames, { linkType: 1 })), /link type 1 is not supported/);
assert.throws(() => readPcap(ng([], { linkType: 272 })), /link type 272 is not supported/);
assert.throws(() => readPcap(ng([])), /no packets/);
assert.throws(() => readPcap(new TextEncoder().encode('Time;Packet')), /not a pcap/);
const truncated = classic(usFrames);
same(readPcap(truncated.subarray(0, truncated.length - 3)).packets, packets.slice(0, 1));

const f = process.argv[2] || `${process.env.HOME}/Downloads/LC3PLUS.btt`;
if (existsSync(f)) {
  const trace = openBtt(readFileSync(f)).packets;
  const again = readPcap(toPcap(trace)).packets;
  assert.equal(again.length, trace.length);
  for (const [i, p] of trace.entries()) {
    const q = again[i];
    assert.ok(Math.abs(q.t - p.t) <= 500, `packet ${i} time`);
    assert.equal(q.aa, p.aa); assert.equal(q.rf, p.rf); assert.equal(q.phy, p.phy & 3);
    assert.deepEqual([...q.air], [...p.air.subarray(0, q.air.length)], `packet ${i} air`);
  }
  console.log(`${trace.length} packets of ${f.split('/').pop()} survive a .pcap round trip`);
}
console.log('ok');
