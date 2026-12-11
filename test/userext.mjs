import { readFileSync, existsSync } from 'node:fs';
import assert from 'node:assert/strict';
import { loadExtension, TEMPLATE } from '../app/lib/userext.js';
import { openBtt } from '../app/lib/btt.js';
import { buildModel } from '../app/lib/model.js';
import { audioStreams, frameReport, lc3File, resolveCodec, streamFrames } from '../app/lib/audio.js';
import { CONCEALED, MUTED, RECEIVED, frameStatus, loadLc3 } from '../app/lib/lc3.js';

const x = await loadExtension(TEMPLATE);
assert.equal(x.name, 'My extension');
await assert.rejects(loadExtension('export default {'), 'syntax error is reported');
await assert.rejects(loadExtension('export default { match: () => true }'), 'missing name is reported');
const bad = await loadExtension("export default { name: 'Bad', match: s => s.nope.x }");
assert.equal(bad.match({}), false, 'a throwing match() counts as no match');
assert.match(bad.errors[0], /^match\(\)/, 'and the error is recorded');

const codec = await loadExtension(`const wasm = await WebAssembly.instantiate(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]));
export default {
  name: 'Toy codec', match: () => true,
  codec: () => ({ codec: 'PCM8', sampleRate: 8000, frameUs: 10000, octets: 2, reason: 'test' }),
  frame: sdu => sdu.subarray(1),
  decode: frames => ({ pcm: Float32Array.from(frames.flatMap(f => f ? [...f].map(b => (b - 128) / 128) : [0, 0])), bad: frames.filter(f => !f).length }),
};`);
const stream = { ext: codec, observed: { sduBytes: 3, sduIntervalUs: 10000 } };
const toyCfg = resolveCodec(stream, 'auto');
assert.equal(toyCfg.codec, 'PCM8');
const lc3ForToy = await loadLc3(readFileSync(new URL('../app/wasm/lc3.wasm', import.meta.url)));
const toy = lc3ForToy.decode(toyCfg, [Uint8Array.of(9, 128, 255), null]);
assert.deepEqual([...toy.pcm], [0, 127 / 128, 0, 0], 'an extension decodes its own codec');
assert.equal(toy.bad, 1);
const longGap = lc3ForToy.decode({ sampleRate: 16000, frameUs: 2500 }, [...Array(3).fill(new Uint8Array(20)), ...Array(600).fill(null)]);
assert.ok(longGap.pcm.every(v => Math.abs(v) < 1e-3), 'LC3plus concealment over a 1.5 s gap gives silence, not NaN or full-scale noise');
const st = frameStatus([1, null, null, ...Array(45).fill(null), 1].map(x => x && new Uint8Array(20)), 2500);
assert.deepEqual([st[0], st[1], st[40], st[41], st[47], st[48]], [RECEIVED, CONCEALED, CONCEALED, MUTED, MUTED, RECEIVED], 'missing frames are concealed for 100 ms, then muted');
assert.deepEqual(longGap.status.slice(0, 4), Uint8Array.of(RECEIVED, RECEIVED, RECEIVED, CONCEALED), 'decode reports per-frame status');
const f20 = Uint8Array.from({ length: 20 }, (_, i) => i);
const file = lc3File([f20, null, f20], { sampleRate: 16000, frameUs: 2500, octets: 20 }, 40);
const hdr = new DataView(file.buffer);
assert.deepEqual([0, 2, 4, 6, 8, 10].map(o => hdr.getUint16(o, true)), [0xcc1c, 18, 160, 640, 1, 250], '.lc3 header: id, size, 16 kHz, 64 kbps, mono, 2.5 ms');
assert.equal(hdr.getUint32(14, true), 120, '.lc3 header counts samples of every frame slot');
assert.equal(file.length, 18 + 3 * 2 + 40, 'a lost frame is a zero-length record');
assert.equal(hdr.getUint16(18 + 22, true), 0);
const csv = frameReport([{ stream: { label: 'BIS 1', isoIntervalUs: 2500 }, t0: 1e12, status: Uint8Array.of(RECEIVED, CONCEALED), frameList: [f20, null] }]);
assert.equal(csv, 'stream,frame,time_s,status,bytes\n"BIS 1",0,1.000000,received,20\n"BIS 1",1,1.002500,concealed,0\n');
assert.throws(() => lc3ForToy.decode({ ...toyCfg, decode: () => ({}) }, [Uint8Array.of(1, 2, 3)]), /must return/);

const f = process.argv[2] || `${process.env.HOME}/Downloads/GRPTLK_5ms.btt`;
if (existsSync(f)) {
  const streams = audioStreams(buildModel(openBtt(readFileSync(f)).packets), [x]);
  const lc3 = await loadLc3(readFileSync(new URL('../app/wasm/lc3.wasm', import.meta.url)));
  for (const s of streams) {
    assert.equal(s.ext, x);
    const cfg = resolveCodec(s, 'auto');
    assert.equal(cfg.source, 'My extension');
    assert.equal(lc3.decode(cfg, streamFrames(s).frames).bad, 0);
  }
  console.log(`${streams.length} GRPTLK streams decoded by the template`);
}
console.log('ok');
