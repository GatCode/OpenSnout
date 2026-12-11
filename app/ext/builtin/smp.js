import { F, hex, hex2 } from '../../lib/ble.js';
import { cmac } from '../../lib/crypto.js';

const CID_SMP = 0x0006;
const SMP_PAIRING_RANDOM = 0x04;
const SMP_PAIRING_PUBLIC_KEY = 0x0c;

const SMP_OPS = { 1: 'Pairing Request', 2: 'Pairing Response', 3: 'Pairing Confirm', 4: 'Pairing Random', 5: 'Pairing Failed', 6: 'Encryption Information',
  7: 'Central Identification', 8: 'Identity Information', 9: 'Identity Address Information', 10: 'Signing Information', 11: 'Security Request',
  12: 'Pairing Public Key', 13: 'Pairing DHKey Check', 14: 'Pairing Keypress Notification' };

const DEBUG_PRIVATE_KEY = '3f49f6d4a3c55f3874c9b3e3d2103f504aff607beb40b7995899b8a6cd3c1abd';
const DEBUG_PUBLIC_KEY_X = '20b003d2f297be2c5e2c83a7e9f9a5b9eff49111acf4fddbcc0301480e359de6';
const DEBUG_PUBLIC_KEY_Y = 'dc809c49652aeb6d63329abf5a52155c766345c28fed3024741c8ed01589d28b';
const F5_SALT = '6c888391aaf5a53860370bdb5a6083be';
const F5_KEY_ID = [0x62, 0x74, 0x6c, 0x65];
const F5_LTK_COUNTER = 1;
const F5_KEY_LENGTH_256_BITS = [1, 0];

const reversedSlice = (b, o, n) => Uint8Array.from(b.subarray(o, o + n)).reverse();
const hexOf = b => [...b].map(hex2).join('').toLowerCase();
const fromHex = h => Uint8Array.from(h.match(/../g), x => parseInt(x, 16));
const base64Url = u => btoa(String.fromCharCode(...u)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const addressWithType = (address, random) => Uint8Array.from([random, ...address.split(':').map(x => parseInt(x, 16))]);

const isDebugKey = publicKeyLsbFirst => publicKeyLsbFirst.length >= 64 && hexOf(reversedSlice(publicKeyLsbFirst, 0, 32)) === DEBUG_PUBLIC_KEY_X;

function smp(data, conn, dir) {
  const code = data[0], name = SMP_OPS[code] || `SMP code 0x${hex2(code)}`;
  (conn.smp ||= {})[dir + code] = data.slice(1);
  const isPublicKey = code === SMP_PAIRING_PUBLIC_KEY;
  const debugKey = isPublicKey && isDebugKey(data.subarray(1));
  const fields = [F('Code', name, -1, 0)];
  if (isPublicKey) fields.push(F('Debug Key', debugKey ? 'Yes: the LTK can be derived from the trace' : 'No', -1, 0));
  fields.push(F('Data', hex(data, 1), -1, 0));
  return { title: `SMP ${name}${debugKey ? ' (debug key)' : ''}`, app: 'SMP', fields };
}

async function debugKeyDhKey(peerPublicKeyLsbFirst) {
  const ecdh = { name: 'ECDH', namedCurve: 'P-256' };
  const jwk = { kty: 'EC', crv: 'P-256', d: base64Url(fromHex(DEBUG_PRIVATE_KEY)), x: base64Url(fromHex(DEBUG_PUBLIC_KEY_X)), y: base64Url(fromHex(DEBUG_PUBLIC_KEY_Y)), ext: true };
  const privateKey = await crypto.subtle.importKey('jwk', jwk, ecdh, false, ['deriveBits']);
  const uncompressedPoint = Uint8Array.from([4, ...reversedSlice(peerPublicKeyLsbFirst, 0, 32), ...reversedSlice(peerPublicKeyLsbFirst, 32, 32)]);
  const publicKey = await crypto.subtle.importKey('raw', uncompressedPoint, ecdh, false, []);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: publicKey }, privateKey, 256));
}

function f5Ltk(dhKey, na, nb, a1, a2) {
  const t = cmac(fromHex(F5_SALT), dhKey);
  const msg = Uint8Array.from([F5_LTK_COUNTER, ...F5_KEY_ID, ...na, ...nb, ...a1, ...a2, ...F5_KEY_LENGTH_256_BITS]);
  return cmac(t, msg);
}

export async function debugLtks(conns) {
  const out = [];
  const publicKeyCode = `${SMP_PAIRING_PUBLIC_KEY}`, randomCode = `${SMP_PAIRING_RANDOM}`;
  for (const c of conns) {
    const m = c.smp || {};
    const centralKey = m[`C${publicKeyCode}`], peripheralKey = m[`P${publicKeyCode}`];
    const centralNonce = m[`C${randomCode}`], peripheralNonce = m[`P${randomCode}`];
    if (!centralKey || !peripheralKey || !centralNonce || !peripheralNonce) continue;
    const peerKey = isDebugKey(centralKey) ? peripheralKey : isDebugKey(peripheralKey) ? centralKey : null;
    if (!peerKey) continue;
    const ltk = f5Ltk(await debugKeyDhKey(peerKey), reversedSlice(centralNonce, 0, 16), reversedSlice(peripheralNonce, 0, 16),
      addressWithType(c.central, c.centralRandom), addressWithType(c.peripheral, c.peripheralRandom));
    out.push({ a: c.central, b: c.peripheral, ltk: ltk.reverse(), debug: true });
  }
  return out;
}

export default {
  name: 'SMP',
  about: 'Security Manager Protocol on L2CAP channel 0x0006. When a pairing used the SMP debug key, the LTK is derived from the trace (debugLtks).',
  deriveKeys: async model => (await debugLtks((model.conns || []).filter(c => !c.key)))
    .map(k => ({ kind: 'ltk', key: k.ltk, note: `${k.a} ↔ ${k.b} · derived: pairing used the SMP debug key` })),
  l2cap({ cid, data, conn, dir }) {
    return cid === CID_SMP && data.length ? smp(data, conn, dir) : null;
  },
};
