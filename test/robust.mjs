import assert from 'node:assert/strict';
import { openBtt } from '../app/lib/btt.js';
import { streamFrames } from '../app/lib/audio.js';
import { buildModel } from '../app/lib/model.js';
import { readSnout } from '../app/lib/snout.js';

function bttWithBlockCycle() {
  const blockSize = 40;
  const u8 = new Uint8Array(0x400 + 3 * blockSize), dv = new DataView(u8.buffer);
  u8.set(new TextEncoder().encode('Ellisys Trace File'));
  [[1, -1], [2, 1], [2, 2]].forEach(([id, prev], k) => {
    const o = 0x400 + k * blockSize;
    dv.setUint16(o, blockSize, true);
    dv.setInt32(o + 4, id, true);
    dv.setInt32(o + 8, prev, true);
  });
  return u8;
}
assert.throws(() => openBtt(bttWithBlockCycle()));

assert.deepEqual(streamFrames({ isoIntervalUs: 0, items: [{ t: 0 }] }).frames, []);
const far = streamFrames({ isoIntervalUs: 10000, items: [{ t: 0, status: 'OK', payload: Uint8Array.of(1) }, { t: 2 ** 60, status: 'OK', payload: Uint8Array.of(2) }] });
assert.equal(far.frames.length, 1);

const AA = 0x12345678;
const failing = {
  name: 'Failing',
  discover(model, api) { api.link({ aa: AA, crcInit: 0x555555 }); },
  packet() { throw new Error('boom'); },
  lanes() { throw new Error('no lanes'); },
};
const air = Uint8Array.of(0x78, 0x56, 0x34, 0x12, 0x02, 0x01, 0x00, 0, 0, 0);
const model = buildModel([{ index: 0, t: 0, dur: 80e6, rf: 2404, aa: AA, phy: 0, air }], { builtins: [failing] });
assert.equal(model.items[0].title, 'Could not decode');
assert.deepEqual(model.warnings.map(w => w.message), ['packet() failed: boom', 'lanes() failed: no lanes']);

const gzip = async text => new Uint8Array(await new Response(new Blob([text]).stream().pipeThrough(new CompressionStream('gzip'))).arrayBuffer());
const hostile = await readSnout(await gzip(JSON.stringify({
  format: 'opensnout', version: 1,
  packets: { t: [0], dur: [0], rf: [0], flags: [0], sigA: [0], sigB: [0], aa: ['<img src=x onerror=alert(1)>'], fo: [0], phy: ['<b>'], rssi: [0], airLen: [0], air: '' },
})));
assert.equal(hostile.packets[0].aa, 0);
assert.equal(hostile.packets[0].phy, 0);

console.log('ok');
