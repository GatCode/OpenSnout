import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { openBtt, readLtks } from '../app/lib/btt.js';
import { buildModel } from '../app/lib/model.js';
import { audioStreams, resolveCodec, streamFrames } from '../app/lib/audio.js';
import { loadLc3 } from '../app/lib/lc3.js';
import { aesKey, aesBlock, ccmDecrypt } from '../app/lib/crypto.js';
import { trace } from './trace.mjs';

function checkAesAndCcmAgainstNodeCrypto() {
  for (let i = 0; i < 50; i++) {
    const key = crypto.randomBytes(16), block = crypto.randomBytes(16), nonce = crypto.randomBytes(13), msg = crypto.randomBytes(i);
    const ecb = crypto.createCipheriv('aes-128-ecb', key, null).setAutoPadding(false);
    assert.deepEqual(Buffer.from(aesBlock(aesKey(key), Uint8Array.from(block))), ecb.update(block));
    const ccm = crypto.createCipheriv('aes-128-ccm', key, nonce, { authTagLength: 4 });
    ccm.setAAD(Buffer.from([0x0e]), { plaintextLength: msg.length });
    const ct = Buffer.concat([ccm.update(msg), ccm.final(), ccm.getAuthTag()]);
    assert.deepEqual(Buffer.from(ccmDecrypt(aesKey(key), nonce, 0x0e, ct)), msg);
  }
}

checkAesAndCcmAgainstNodeCrypto();

const file = trace('nRF5340_audio_CIS_1GW_2HS_link-key.btt');
const buf = readFileSync(file);
const ltks = await readLtks(buf);
assert.ok(ltks.length >= 2, 'LTKs read from the trace security settings');
const model = buildModel(openBtt(buf).packets, { keys: { ltk: ltks.map(k => k.ltk) } });
assert.equal(model.conns.length, 2);
assert.equal(model.cisList.length, 4);
assert.ok(model.cisList.every(c => !c.inferred), 'CIS parameters read from decrypted LL_CIS_REQ / LL_CIS_IND');
const titles = new Set(model.items.map(it => it.title));
for (const t of ['LL_ENC_REQ', 'LL_CIS_REQ', 'LL_CIS_IND', 'SMP Pairing Request', 'ATT Write Command: ASE Control Point: Config Codec']) assert.ok(titles.has(t), t);
assert.equal(model.items.filter(it => it.status === 'Encrypted').length, 0, 'everything decrypts');

const lc3 = await loadLc3(readFileSync(new URL('../app/wasm/lc3.wasm', import.meta.url)));
const streams = audioStreams(model);
assert.deepEqual(streams.map(s => s.location), ['Front Right', 'Front Left', 'Front Left', 'Front Left'], 'allocation per CIS from ASCS at setup time');
for (const s of streams) {
  const cfg = resolveCodec(s, 'auto');
  assert.deepEqual([cfg.codec, cfg.sampleRate, cfg.frameUs, cfg.octets, cfg.source], ['LC3', 48000, 10000, 120, 'ASCS']);
  const { frames } = streamFrames(s);
  const { bad } = lc3.decode(cfg, frames);
  console.log(`${s.label} ${s.location}: ${frames.length} frames, ${bad} concealed`);
  assert.ok(bad < frames.length * 0.05, 'under 5 % concealed (frames the sniffer missed)');
}
console.log('ok');
