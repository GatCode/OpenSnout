import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { openBtt } from '../app/lib/btt.js';
import { buildModel } from '../app/lib/model.js';
import { parseBroadcastCode } from '../app/ext/builtin/big.js';
import { audioStreams, resolveCodec, streamFrames } from '../app/lib/audio.js';
import { loadLc3 } from '../app/lib/lc3.js';
import { cmac } from '../app/lib/crypto.js';
import { trace } from './trace.mjs';

const H = h => Uint8Array.from(Buffer.from(h, 'hex'));
assert.equal(Buffer.from(cmac(H('2b7e151628aed2a6abf7158809cf4f3c'), H('6bc1bee22e409f96e93d7e117393172a'))).toString('hex'), '070a16b46b4d4144f79bdd9dd04a287c', 'AES-CMAC, RFC 4493 example 2');

const packets = openBtt(readFileSync(trace('BIS_enc.btt'))).packets;
const lc3 = await loadLc3(readFileSync(new URL('../app/wasm/lc3.wasm', import.meta.url)));
for (const code of ['', 'wrong', 'test']) {
  const model = buildModel(packets, { keys: { broadcastCode: code ? [parseBroadcastCode(code)] : [] } });
  assert.equal(model.bigs.length, 1);
  assert.ok(model.bigs[0].info.encrypted);
  const sdus = model.items.filter(it => it.big && it.title === 'ISOC SDU' && it.status !== 'CRC error');
  const ok = sdus.filter(it => it.status === 'OK').length;
  for (const s of audioStreams(model)) {
    assert.equal(s.encrypted, code !== 'test', `${s.label} encrypted flag with code "${code}"`);
    const { frames } = streamFrames(s);
    const { bad } = lc3.decode(resolveCodec(s, 'auto'), frames);
    if (code === 'test') assert.ok(bad < frames.length * 0.01, 'decrypted audio decodes');
    else assert.equal(frames.filter(Boolean).length, 0, 'encrypted SDUs are not played by default');
  }
  console.log(`code "${code}": ${ok} of ${sdus.length} SDUs decrypted`);
  assert.ok(code === 'test' ? ok > sdus.length * 0.99 : ok === 0);
}
console.log('ok');
