import { readFileSync, existsSync } from 'node:fs';
import assert from 'node:assert/strict';
import { openBtt } from '../app/lib/btt.js';
import { openExport, isExport, whiten } from '../app/lib/export.js';
import { bisAa } from '../app/ext/builtin/big.js';
import { buildModel } from '../app/lib/model.js';
import { audioStreams, resolveCodec, streamFrames } from '../app/lib/audio.js';
import { loadLc3 } from '../app/lib/lc3.js';

const x = Uint8Array.from({ length: 40 }, (_, i) => i * 7);
assert.deepEqual(whiten(whiten(x, 11), 11), x, 'whitening is its own inverse');
assert.equal(bisAa(0xb1988eea, 1), 0x4c9e8eea, 'BIS 1 access address (from BIS.btt)');
assert.equal(bisAa(0xb1988eea, 2), 0xb0a88eea, 'BIS 2 access address (from BIS.btt)');

const dir = process.argv[2] || `${process.env.HOME}/Downloads`;
if (!existsSync(`${dir}/BIS.btt`)) { console.log('ok (no BIS.btt sample, trace comparison skipped)'); process.exit(0); }
const lc3 = await loadLc3(readFileSync(new URL('../app/wasm/lc3.wasm', import.meta.url)));
const summary = packets => {
  const m = buildModel(packets);
  const sdus = m.items.filter(it => it.big && it.title === 'ISOC SDU');
  const streams = audioStreams(m).map(s => {
    const { frames } = streamFrames(s);
    return `${s.label}: ${frames.filter(Boolean).length} frames, ${lc3.decode(resolveCodec(s, 'auto'), frames).bad} concealed`;
  });
  return { bigs: m.bigs.length, bis: m.bigs.flatMap(b => [...b.bis].map(([aa, n]) => `${n}:${aa.toString(16)}`)).sort(), ok: sdus.filter(i => i.status === 'OK').length, streams };
};
const ref = summary(openBtt(readFileSync(`${dir}/BIS.btt`)).packets);
console.log('btt', JSON.stringify(ref));
for (const ext of ['csv', 'xml', 'txt']) {
  const f = `${dir}/BIS.${ext}`;
  if (!existsSync(f)) continue;
  const buf = readFileSync(f);
  assert.ok(isExport(buf), `${ext} detected`);
  const got = summary(openExport(buf).packets);
  console.log(ext, JSON.stringify(got));
  assert.deepEqual(got.bis, ref.bis, `${ext}: same BIS`);
  assert.ok(got.ok >= ref.ok * 0.99, `${ext}: SDUs`);
}
console.log('ok');
