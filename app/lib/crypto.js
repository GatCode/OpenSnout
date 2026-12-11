const AES_BLOCK_SIZE = 16;
const AES_ROUNDS = 10;
const EXPANDED_KEY_SIZE = AES_BLOCK_SIZE * (AES_ROUNDS + 1);
const AES_REDUCTION_POLYNOMIAL = 0x1b;
const CMAC_REDUCTION_POLYNOMIAL = 0x87;

const CCM_MIC_LENGTH = 4;
const CCM_NONCE_LENGTH = 13;
const CCM_COUNTER_FLAGS = 0x01;
const CCM_B0_FLAGS = 0x49;
const LINK_LAYER_AAD_LENGTH = 1;
const PACKET_COUNTER_BYTES = 5;
const DIRECTION_BIT = 0x80;

const xtime = b => ((b << 1) ^ (b & 0x80 ? AES_REDUCTION_POLYNOMIAL : 0)) & 0xff;

function buildSbox() {
  const sbox = new Uint8Array(256);
  let p = 1, q = 1;
  do {
    p = p ^ ((p << 1) & 0xff) ^ (p & 0x80 ? AES_REDUCTION_POLYNOMIAL : 0);
    q ^= q << 1; q ^= q << 2; q ^= q << 4; q &= 0xff;
    if (q & 0x80) q ^= 0x09;
    const inverseAffine = q ^ ((q << 1) | (q >> 7)) ^ ((q << 2) | (q >> 6)) ^ ((q << 3) | (q >> 5)) ^ ((q << 4) | (q >> 4));
    sbox[p] = (inverseAffine ^ 0x63) & 0xff;
  } while (p !== 1);
  sbox[0] = 0x63;
  return sbox;
}

const SBOX = buildSbox();

export function aesKey(key) {
  const w = new Uint8Array(EXPANDED_KEY_SIZE);
  w.set(key);
  for (let i = AES_BLOCK_SIZE, rcon = 1; i < EXPANDED_KEY_SIZE; i += 4) {
    let a = w[i - 4], b = w[i - 3], c = w[i - 2], d = w[i - 1];
    if (i % AES_BLOCK_SIZE === 0) {
      [a, b, c, d] = [SBOX[b] ^ rcon, SBOX[c], SBOX[d], SBOX[a]];
      rcon = xtime(rcon);
    }
    w[i] = w[i - 16] ^ a; w[i + 1] = w[i - 15] ^ b; w[i + 2] = w[i - 14] ^ c; w[i + 3] = w[i - 13] ^ d;
  }
  return w;
}

function shiftRows(s) {
  let t = s[1]; s[1] = s[5]; s[5] = s[9]; s[9] = s[13]; s[13] = t;
  t = s[2]; s[2] = s[10]; s[10] = t; t = s[6]; s[6] = s[14]; s[14] = t;
  t = s[15]; s[15] = s[11]; s[11] = s[7]; s[7] = s[3]; s[3] = t;
}

function mixColumns(s) {
  for (let c = 0; c < AES_BLOCK_SIZE; c += 4) {
    const a0 = s[c], a1 = s[c + 1], a2 = s[c + 2], a3 = s[c + 3], all = a0 ^ a1 ^ a2 ^ a3;
    s[c] ^= all ^ xtime(a0 ^ a1); s[c + 1] ^= all ^ xtime(a1 ^ a2); s[c + 2] ^= all ^ xtime(a2 ^ a3); s[c + 3] ^= all ^ xtime(a3 ^ a0);
  }
}

function addRoundKey(s, w, round) {
  for (let i = 0; i < AES_BLOCK_SIZE; i++) s[i] ^= w[AES_BLOCK_SIZE * round + i];
}

export function aesBlock(w, s) {
  addRoundKey(s, w, 0);
  for (let round = 1; round <= AES_ROUNDS; round++) {
    for (let i = 0; i < AES_BLOCK_SIZE; i++) s[i] = SBOX[s[i]];
    shiftRows(s);
    if (round < AES_ROUNDS) mixColumns(s);
    addRoundKey(s, w, round);
  }
  return s;
}

export function btE(keyLsbFirst, plaintextLsbFirst) {
  const ciphertext = aesBlock(aesKey(Uint8Array.from(keyLsbFirst).reverse()), Uint8Array.from(plaintextLsbFirst).reverse());
  return ciphertext.reverse();
}

export function linkNonce(packetCounter, centralToPeripheral, iv) {
  const nonce = new Uint8Array(CCM_NONCE_LENGTH);
  let rest = packetCounter;
  for (let i = 0; i < PACKET_COUNTER_BYTES; i++) { nonce[i] = rest % 256; rest = Math.floor(rest / 256); }
  const last = PACKET_COUNTER_BYTES - 1;
  nonce[last] = (nonce[last] & ~DIRECTION_BIT) | (centralToPeripheral ? DIRECTION_BIT : 0);
  nonce.set(iv, PACKET_COUNTER_BYTES);
  return nonce;
}

export const ivForAccessAddress = (iv, aa) => Uint8Array.from(iv, (x, i) => (i < 4 ? x ^ ((aa >>> (8 * i)) & 0xff) : x));

export function ccmDecrypt(w, nonce, aad, data) {
  const n = data.length - CCM_MIC_LENGTH;
  if (n < 0) return null;
  const counterBlock = new Uint8Array(AES_BLOCK_SIZE), keystream = new Uint8Array(AES_BLOCK_SIZE);
  const keystreamBlock = i => {
    counterBlock[0] = CCM_COUNTER_FLAGS; counterBlock.set(nonce, 1); counterBlock[14] = i >> 8; counterBlock[15] = i & 0xff;
    keystream.set(counterBlock);
    return aesBlock(w, keystream);
  };
  const plaintext = new Uint8Array(n);
  for (let i = 0; i < n; i += AES_BLOCK_SIZE) {
    const k = keystreamBlock(i / AES_BLOCK_SIZE + 1);
    for (let j = 0; j < AES_BLOCK_SIZE && i + j < n; j++) plaintext[i + j] = data[i + j] ^ k[j];
  }
  const mac = new Uint8Array(AES_BLOCK_SIZE);
  mac[0] = CCM_B0_FLAGS; mac.set(nonce, 1); mac[14] = n >> 8; mac[15] = n & 0xff;
  aesBlock(w, mac);
  mac[1] ^= LINK_LAYER_AAD_LENGTH; mac[2] ^= aad;
  aesBlock(w, mac);
  for (let i = 0; i < n; i += AES_BLOCK_SIZE) {
    for (let j = 0; j < AES_BLOCK_SIZE && i + j < n; j++) mac[j] ^= plaintext[i + j];
    aesBlock(w, mac);
  }
  const micKeystream = keystreamBlock(0);
  for (let j = 0; j < CCM_MIC_LENGTH; j++) if ((mac[j] ^ micKeystream[j]) !== data[n + j]) return null;
  return plaintext;
}

function cmacSubkeyDouble(b) {
  const r = new Uint8Array(AES_BLOCK_SIZE);
  for (let i = 0; i < AES_BLOCK_SIZE; i++) r[i] = (b[i] << 1) | (i < AES_BLOCK_SIZE - 1 ? b[i + 1] >> 7 : 0);
  if (b[0] & 0x80) r[AES_BLOCK_SIZE - 1] ^= CMAC_REDUCTION_POLYNOMIAL;
  return r;
}

export function cmac(key, msg) {
  const w = aesKey(key);
  const k1 = cmacSubkeyDouble(aesBlock(w, new Uint8Array(AES_BLOCK_SIZE))), k2 = cmacSubkeyDouble(k1);
  const blockCount = Math.max(1, Math.ceil(msg.length / AES_BLOCK_SIZE));
  const lastBlockComplete = msg.length && msg.length % AES_BLOCK_SIZE === 0;
  let x = new Uint8Array(AES_BLOCK_SIZE);
  for (let i = 0; i < blockCount; i++) {
    const block = new Uint8Array(AES_BLOCK_SIZE);
    block.set(msg.subarray(i * AES_BLOCK_SIZE, (i + 1) * AES_BLOCK_SIZE));
    if (i === blockCount - 1) {
      if (!lastBlockComplete) block[msg.length - i * AES_BLOCK_SIZE] = 0x80;
      const subkey = lastBlockComplete ? k1 : k2;
      for (let j = 0; j < AES_BLOCK_SIZE; j++) block[j] ^= subkey[j];
    }
    for (let j = 0; j < AES_BLOCK_SIZE; j++) block[j] ^= x[j];
    x = aesBlock(w, block);
  }
  return x;
}
