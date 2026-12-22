import { ADV_AA, ADV_CRC_INIT, BLE_CRC, PRIMARY_ADVERTISING_RF, airTimePs, channelToRf, checkCrc, decodeAdv, rfToChannel, u32, u24 } from './ble.js';
import big, { bisAa } from '../ext/builtin/big.js';
import { buildModel } from './model.js';

const BOM = '﻿';
const CSV_HEADER = /^﻿?"Depth","Time","Name","Data"/;
const XML_HEADER = /^﻿?<\?xml[^>]*>\s*<Document>/;
const TXT_ROW = /^﻿?\d+\.\d+;[^;\n]*;[\s0-9A-Fa-f]*;/;
const OPENSNOUT_TXT_NAME = /^aa=([0-9a-f]{8}) rf=(\d+) phy=(\d)$/;

const WHITENING_POLYNOMIAL_TAPS = 0x44;
const WHITENING_SEED_BIT = 0x40;
const ACCESS_ADDRESS_SIZE = 4;
const PDU_HEADER_SIZE = 2;
const PDU_HEADER_AND_CRC_SIZE = 5;
const RF_CHANNEL_COUNT = 40;
const PLACEHOLDER_RF = 1;
const ADVERTISING_EVENT_WINDOW_PS = 10e9;
const PDU_TYPE_CONNECT_IND = 5;
const CONNECT_IND_PAYLOAD_LENGTH = 34;
const LL_DATA_OFFSET = 18;
const AD_TYPE_BIGINFO = 0x2c;
const UNKNOWN_ACCESS_ADDRESS = 0;
const MAX_LINK_LEARNING_ROUNDS = 4;
const MIN_LEARNED_CRC_BITS = 16;
const MIN_LEARNED_MATCHES = 2;

export function isExport(u8) {
  const head = new TextDecoder().decode(u8.subarray(0, 4000));
  return CSV_HEADER.test(head) || XML_HEADER.test(head) || TXT_ROW.test(head);
}

export const whiten = (u8, ch, n = u8.length) => whitenWithSeed(u8, WHITENING_SEED_BIT | ch, n);

export function whitenWithSeed(u8, seed, n = u8.length) {
  const out = Uint8Array.from(u8.subarray(0, n));
  let lfsr = seed;
  for (let i = 0; i < n; i++) {
    let mask = 0;
    for (let k = 0; k < 8; k++) {
      const bit = lfsr & 1;
      mask |= bit << k;
      lfsr >>= 1;
      if (bit) lfsr ^= WHITENING_POLYNOMIAL_TAPS;
    }
    out[i] ^= mask;
  }
  return out;
}

const parsePicoseconds = s => {
  const [whole, fraction = ''] = s.trim().split('.');
  return Number(whole) * 1e12 + Number((fraction + '000000000000').slice(0, 12));
};

function rows(text) {
  const out = [];
  const body = text.startsWith(BOM) ? text.slice(1) : text;
  if (body.startsWith('<')) {
    for (const m of text.matchAll(/<Item time="([^"]+)" name="([^"]*)" data="([^"]*)"/g)) {
      out.push({ t: parsePicoseconds(m[1]), name: m[2], pdu: Uint8Array.from(atob(m[3]), c => c.charCodeAt(0)) });
    }
  } else if (body.startsWith('"Depth"')) {
    for (const m of text.matchAll(/^"0","([^"]+)","((?:[^"]|"")*)","([0-9A-Fa-f ]+)"/gm)) {
      out.push({ t: parsePicoseconds(m[1]), name: m[2], pdu: Uint8Array.from(m[3].trim().split(' '), x => parseInt(x, 16)) });
    }
  } else {
    for (const line of text.split('\n')) {
      const columns = line.split(';');
      if (columns.length < 4 || !/^\s*\d/.test(columns[0])) continue;
      const hexText = columns[columns.length - 2].trim();
      if (!hexText) continue;
      out.push({ t: parsePicoseconds(columns[0]), name: columns.slice(1, -2).join(';').trim(), pdu: Uint8Array.from(hexText.split(/\s+/), x => parseInt(x, 16)), whitened: true });
    }
  }
  return out.sort((a, b) => a.t - b.t);
}

function setAccessAddress(air, aa) {
  for (let k = 0; k < ACCESS_ADDRESS_SIZE; k++) air[k] = (aa >>> (8 * k)) & 0xff;
}

const ownWhitening = c => c.whitening !== undefined && c.whitening !== 'channel';

function matchCandidate(air, pdu, candidates) {
  air.set(pdu, ACCESS_ADDRESS_SIZE);
  for (const c of candidates.values()) {
    if (ownWhitening(c)) continue;
    setAccessAddress(air, c.aa);
    if (checkCrc(air, c.init, c.crc) === 'ok') return c;
  }
  return null;
}

function matchOwnWhitening(pdu, candidates, onAir) {
  const air = new Uint8Array(ACCESS_ADDRESS_SIZE + pdu.length);
  for (const c of candidates.values()) {
    if (!ownWhitening(c)) continue;
    setAccessAddress(air, c.aa);
    for (let ch = 0; ch < (onAir ? 1 : RF_CHANNEL_COUNT); ch++) {
      air.set(whitenWithSeed(onAir ? pdu : whiten(pdu, ch), c.whitening === 'none' ? 0 : c.whitening), ACCESS_ADDRESS_SIZE);
      if (checkCrc(air, c.init, c.crc) === 'ok') return { hit: c, ch };
    }
  }
  return null;
}

function learnAccessAddresses(air, rf, hit, pduLength, addCandidate) {
  if (hit?.kind === 'adv') {
    const d = decodeAdv(air, rf);
    if (d.syncInfo) addCandidate({ aa: d.syncInfo.aa >>> 0, init: d.syncInfo.crcInit, kind: 'sync', phy: 0 });
    const isConnectInd = (air[4] & 0x0f) === PDU_TYPE_CONNECT_IND && pduLength >= 2 + CONNECT_IND_PAYLOAD_LENGTH;
    if (isConnectInd) addCandidate({ aa: u32(air, LL_DATA_OFFSET), init: u24(air, LL_DATA_OFFSET + 4), kind: 'conn', phy: 0 });
  } else if (hit?.kind === 'sync') {
    let bigInfo = null;
    decodeAdv(air, rf, true, x => { const r = big.ad(x); if (r && x.type === AD_TYPE_BIGINFO) bigInfo = r.info; return r; });
    if (bigInfo) {
      for (let k = 0; k <= bigInfo.numBis; k++) addCandidate({ aa: bisAa(bigInfo.seedAa, k), init: (bigInfo.baseCrcInit << 8) | k, kind: 'bis', phy: bigInfo.phy });
    }
  }
}

function buildPackets(list, candidates) {
  const addCandidate = c => { if (!candidates.has(c.aa)) candidates.set(c.aa, c); };
  const packets = [];
  let lastPrimary = null;
  for (const r of list) {
    const n = r.pdu.length;
    const ownCapture = r.whitened && OPENSNOUT_TXT_NAME.exec(r.name);
    if (n < (ownCapture ? PDU_HEADER_SIZE : PDU_HEADER_AND_CRC_SIZE)) continue;
    const air = new Uint8Array(ACCESS_ADDRESS_SIZE + n);
    let hit = null, rf = PLACEHOLDER_RF, known = false;
    if (ownCapture) {
      rf = +ownCapture[2];
      known = true;
      air.set(whiten(r.pdu, rfToChannel(rf)), ACCESS_ADDRESS_SIZE);
      const aa = parseInt(ownCapture[1], 16);
      hit = { aa, kind: aa === ADV_AA ? 'adv' : 'own', phy: +ownCapture[3] };
      setAccessAddress(air, hit.aa);
    } else if (r.whitened) {
      let firstPlausibleChannel = -1;
      for (let ch = 0; ch < RF_CHANNEL_COUNT && !hit; ch++) {
        const lengthMatchesRow = whiten(r.pdu, ch, 2)[1] === n - PDU_HEADER_AND_CRC_SIZE;
        if (!lengthMatchesRow) continue;
        if (firstPlausibleChannel < 0) firstPlausibleChannel = ch;
        hit = matchCandidate(air, whiten(r.pdu, ch), candidates);
        if (hit) { rf = channelToRf(ch); known = true; }
      }
      const own = !hit && matchOwnWhitening(r.pdu, candidates, true);
      if (own) {
        hit = own.hit;
        air.set(whiten(r.pdu, rfToChannel(rf)), ACCESS_ADDRESS_SIZE);
        setAccessAddress(air, hit.aa);
      } else if (!hit) {
        air.set(firstPlausibleChannel >= 0 ? whiten(r.pdu, firstPlausibleChannel) : r.pdu, ACCESS_ADDRESS_SIZE);
        if (firstPlausibleChannel >= 0) { rf = channelToRf(firstPlausibleChannel); known = true; }
      }
    } else {
      hit = matchCandidate(air, r.pdu, candidates);
      const own = !hit && matchOwnWhitening(r.pdu, candidates, false);
      if (own) {
        hit = own.hit;
        rf = channelToRf(own.ch);
        known = true;
        setAccessAddress(air, hit.aa);
      }
      if (!hit) air.set(r.pdu, ACCESS_ADDRESS_SIZE);
      if (hit?.kind === 'adv' && !/AUX_/i.test(r.name)) {
        const repeatsLastPrimary = lastPrimary && r.t - lastPrimary.t < ADVERTISING_EVENT_WINDOW_PS
          && lastPrimary.pdu.length === n && lastPrimary.pdu.every((x, i) => x === r.pdu[i]);
        const cycleIndex = repeatsLastPrimary ? (lastPrimary.cycleIndex + 1) % PRIMARY_ADVERTISING_RF.length : 0;
        rf = PRIMARY_ADVERTISING_RF[cycleIndex];
        lastPrimary = { t: r.t, pdu: r.pdu, cycleIndex };
      }
    }
    if (!hit) setAccessAddress(air, UNKNOWN_ACCESS_ADDRESS);
    const phy = hit?.phy ?? 0;
    packets.push({ index: packets.length, t: r.t, dur: airTimePs(phy, air.length), rf, flags: 0, sigA: 0, sigB: 0, aa: hit ? hit.aa : UNKNOWN_ACCESS_ADDRESS, fo: 0, phy, air, noChannel: !known });
    learnAccessAddresses(air, rf, hit, n, addCandidate);
  }
  return packets;
}

const candidateSpec = c => c && `${c.aa}:${c.init}:${c.crc?.poly ?? BLE_CRC.poly}:${c.crc?.bits ?? BLE_CRC.bits}:${c.whitening ?? 'channel'}`;

export function openExport(buf, { extensions = [] } = {}) {
  const list = rows(new TextDecoder().decode(buf));
  if (!list.length) throw new Error('No packets found in this export');
  let candidates = new Map([[ADV_AA, { aa: ADV_AA, init: ADV_CRC_INIT, kind: 'adv', phy: 0 }]]);
  buildPackets(list, candidates);
  let packets = buildPackets(list, candidates);
  const rejected = new Set();
  for (let round = 0; round < MAX_LINK_LEARNING_ROUNDS; round++) {
    const learned = [...buildModel(packets, { extensions }).links.values()].map(l => ({ aa: l.aa, init: l.crcInit, crc: l.crc, whitening: l.whitening }))
      .filter(c => c.aa !== UNKNOWN_ACCESS_ADDRESS && c.crc.bits >= MIN_LEARNED_CRC_BITS && candidateSpec(c) !== candidateSpec(candidates.get(c.aa)) && !rejected.has(candidateSpec(c)));
    if (!learned.length) break;
    const trial = new Map(candidates);
    for (const c of learned) trial.set(c.aa, { kind: 'link', phy: 0, ...candidates.get(c.aa), ...c });
    const tried = buildPackets(list, trial);
    const weak = learned.filter(c => tried.filter(p => p.aa === c.aa).length < MIN_LEARNED_MATCHES);
    for (const c of weak) rejected.add(candidateSpec(c));
    if (weak.length === learned.length) break;
    if (!weak.length) { candidates = trial; packets = tried; continue; }
    for (const c of learned) if (!weak.includes(c)) candidates.set(c.aa, trial.get(c.aa));
    packets = buildPackets(list, candidates);
  }
  return { packets, other: [], descriptor: null, complete: true };
}
