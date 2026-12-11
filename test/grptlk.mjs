import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { openBtt } from '../app/lib/btt.js';
import { buildModel } from '../app/lib/model.js';
import { audioStreams, resolveCodec, streamFrames } from '../app/lib/audio.js';
import { loadLc3 } from '../app/lib/lc3.js';
import { F } from '../app/lib/ble.js';
import { trace } from './trace.mjs';

const model = buildModel(openBtt(readFileSync(trace('GRPTLK_5ms.btt'))).packets);
const lc3 = await loadLc3(readFileSync(new URL('../app/wasm/lc3.wasm', import.meta.url)));
const streams = audioStreams(model);
assert.equal(streams.length, 2);
for (const s of streams) {
  assert.equal(s.ext?.name, 'GRPTLK extension', `${s.label} is claimed by the extension`);
  const cfg = resolveCodec(s, 'auto');
  assert.deepEqual([cfg.codec, cfg.sampleRate, cfg.frameUs, cfg.octets, cfg.source], ['LC3plus', 16000, 5000, 20, 'GRPTLK extension']);
  const { frames } = streamFrames(s);
  const { pcm, bad } = lc3.decode(cfg, frames);
  let peak = 0;
  for (const v of pcm) peak = Math.max(peak, Math.abs(v));
  assert.equal(bad, 0);
  assert.ok(peak > 0.05, 'decodes to sound, not silence');
  const f = s.ext.fields(frames.find(Boolean), s, F);
  assert.equal(f[0].kids[1].off, 20, 'trailer field offset within the SDU');
  const wholeSduWithoutExtension = lc3.decode(resolveCodec(s, 'observed'), frames).pcm;
  assert.ok(wholeSduWithoutExtension.every(v => Math.abs(v) < 1e-4), 'the whole SDU decodes to silence');
  const cut = lc3.decode(resolveCodec(s, 'manual', { sampleRate: 16000, frameUs: 5000, hr: false, off: 0, len: 10 }), frames);
  assert.equal(cut.bad, frames.filter(Boolean).length, 'every cut frame is rejected');
  assert.ok(cut.pcm.every(v => v === 0), 'rejected frames are silent');
  console.log(`${s.label}: ${frames.length} frames, peak ${peak.toFixed(2)}`);
}
console.log('ok');
