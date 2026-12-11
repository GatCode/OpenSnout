import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { openBtt } from '../app/lib/btt.js';
import { buildModel } from '../app/lib/model.js';
import { audioStreams, resolveCodec, streamFrames } from '../app/lib/audio.js';
import { loadLc3 } from '../app/lib/lc3.js';
import { trace } from './trace.mjs';

// In this trace the sniffer synced 14 bits early on most BIS packets: they carry access addresses 0x53EB2AAA, 0xD3EB2AAA, ...
const file = trace('Opportunistic_v3_5ms_3BIS_Proper_BIS_ACAD.btt');
const { packets } = openBtt(readFileSync(file));
const garbled = packets.filter(p => p.aa === 0x53eb2aaa).length;
const model = buildModel(packets);
assert.equal(packets.filter(p => p.aa === 0x53eb2aaa).length, garbled, 'input packets are not changed');
const fixed = model.packets.filter(p => p.reframedBits);
assert.ok(fixed.length > 20000, `reframed ${fixed.length} packets`);
assert.ok(fixed.every(p => model.crc[p.index] === 'ok'), 'every reframed packet passes its CRC');
// NSE 2 sends each SDU twice: where one copy was reframed and the other was framed right, both must carry the same bytes
const pdu = p => Buffer.from(p.air.subarray(4, 6 + p.air[5])).toString('hex');
let mixed = 0;
for (const it of model.items.filter(it => it.big)) {
  const good = it.packets.filter(p => model.crc[p.index] === 'ok');
  if (!good.some(p => p.reframedBits) || good.every(p => p.reframedBits)) continue;
  mixed++;
  assert.ok(good.every(p => pdu(p) === pdu(good[0])), 'reframed copy matches the directly received copy');
}
assert.ok(mixed > 100, `${mixed} SDUs with a reframed and a direct copy`);

const lc3 = await loadLc3(readFileSync(new URL('../app/wasm/lc3.wasm', import.meta.url)));
const got = {};
for (const s of audioStreams(model)) {
  const { frames } = streamFrames(s);
  got[s.n] = frames.filter(Boolean).length;
  // 26-byte SDU: a 20-byte LC3plus frame (16 kHz, 5 ms) and a vendor trailer that auto leaves out
  const cfg = resolveCodec(s, 'auto');
  assert.equal(cfg.octets, 20, `BIS ${s.n}: auto frame length`);
  const { bad } = lc3.decode(cfg, frames);
  if (s.n > 1) assert.equal(bad, frames.length - got[s.n], `BIS ${s.n}: every received frame decodes`);
}
console.log(`${fixed.length} packets reframed; SDUs per BIS`, got);
assert.ok(got[1] > 6000 && got[2] > 2000 && got[3] > 2500);
console.log('ok');
