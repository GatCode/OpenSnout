import { readFileSync, writeFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { openBtt } from '../app/lib/btt.js';
import { buildModel } from '../app/lib/model.js';
import { audioStreams, resolveCodec, streamFrames, wav } from '../app/lib/audio.js';
import { loadLc3 } from '../app/lib/lc3.js';
import { trace as traceFile } from './trace.mjs';

const file = traceFile('LC3PLUS.btt');
const t = Date.now();
const trace = openBtt(readFileSync(file));
const model = buildModel(trace.packets);
console.log(`${trace.packets.length} packets, ${model.items.length} items, complete=${trace.complete}, ${Date.now() - t} ms`);
assert.ok(trace.complete, 'record stream parsed to the end');

const cats = {};
for (const it of model.items) cats[it.cat] = (cats[it.cat] || 0) + 1;
console.log('items by category', cats, 'shown (no background):', model.items.length - (cats.bg || 0));

assert.equal(model.bigs.length, 1);
const bi = model.bigs[0].info;
const shownByEllisysInIsocSduDetails = [5000, 274, 3, 1, 0, 3, 2, 822, 20, 5000, 20, 1, 0];
assert.deepEqual(
  [bi.isoIntervalUs, bi.subIntervalUs, bi.nse, bi.bn, bi.pto, bi.irc, bi.numBis, bi.bisSpacingUs, bi.maxPdu, bi.sduIntervalUs, bi.maxSdu, bi.phy, bi.framed],
  shownByEllisysInIsocSduDetails,
);
const dev = model.devices.get('0B:15:32:23:D5:6F');
assert.equal(dev?.name, 'GRPTLK Broadcaster');

const first = model.items.find(it => it.cat === 'iso');
assert.equal(first.bis, 1);
assert.equal(Buffer.from(first.payload).toString('hex').slice(0, 12), 'b97b4e3ccdf3');
assert.equal((first.t / 1e12).toFixed(9), '0.001344250');
assert.equal(first.copies, 3);

const lc3 = await loadLc3(readFileSync(new URL('../app/wasm/lc3.wasm', import.meta.url)));
const streams = audioStreams(model);
assert.equal(streams.length, 2);
const pcm = [];
for (const s of streams) {
  const { frames } = streamFrames(s);
  const missing = frames.filter(f => !f).length;
  const auto = resolveCodec(s, 'auto');
  const a = lc3.decode(auto, frames);
  const declared = resolveCodec(s, 'declared');
  const b = lc3.decode(declared, frames);
  const rms = x => Math.sqrt(x.reduce((m, v) => m + v * v, 0) / x.length);
  console.log(`${s.label} ${s.location}: ${frames.length} frames, ${missing} missing`);
  console.log(`  auto     ${auto.codec} ${auto.frameUs}us ${auto.octets}B (${auto.source}): bad=${a.bad} rms=${rms(a.pcm).toFixed(4)}`);
  console.log(`  declared ${declared.codec} ${declared.frameUs}us ${declared.octets}B: bad=${b.bad} rms=${rms(b.pcm).toFixed(4)}`);
  assert.ok(a.bad <= missing + 5, 'observed settings decode cleanly');
  pcm.push(a.pcm);
}
if (process.argv[3]) writeFileSync(process.argv[3], Buffer.from(wav(pcm, 16000)));
console.log('ok');
