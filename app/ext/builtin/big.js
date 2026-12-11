import { ADV_AA, F, PHY, checkCrc, decodeBis, hex, hex2, locationText, mostCommon, parseCodecConfig, rfToChannel, u16, u24, u32 } from '../../lib/ble.js';
import { whiten } from '../../lib/export.js';
import { aesKey, ccmDecrypt, cmac, ivForAccessAddress, linkNonce } from '../../lib/crypto.js';
import { communication } from './advertising.js';
import { copiesNode, linkLayerPacketNode, node, noOffsets, pduNode } from '../../lib/format.js';

const AD_TYPE_SERVICE_DATA = 0x16;
const AD_TYPE_BIGINFO = 0x2c;
const UUID_BASIC_AUDIO_ANNOUNCEMENT = 0x1851;
const MIC_LENGTH = 4;
const BIS_HEADER_AAD_MASK = 0xc3;
const BIS_DIRECTION_BIT_SET = true;
const BIS_EVENT_OFFSETS_TRIED = [0, -1, 1, -2, 2];
const MAX_UNMATCHED_BIS_PDUS = 200;
const MIN_PACKETS_TO_DETECT_BIS = 4;
const PACKETS_TRIED_TO_DETECT_BIS = 40;
const GOOD_CRCS_TO_DETECT_BIS = 2;
const BROADCAST_CODE_LENGTH = 16;
const MAX_EARLY_SYNC_BITS = 24;

const aaHex = aa => aa.toString(16).toUpperCase().padStart(8, '0');
const bisCrcInit = (big, n) => (big.info.baseCrcInit << 8) | n;

export function parseBroadcastCode(text) {
  const trimmed = text.trim();
  const hexDigits = trimmed.replace(/^0x/i, '').replace(/[\s:-]/g, '');
  if (new RegExp(`^[0-9a-f]{${2 * BROADCAST_CODE_LENGTH}}$`, 'i').test(hexDigits)) return Uint8Array.from(hexDigits.match(/../g), x => parseInt(x, 16));
  const utf8 = new TextEncoder().encode(trimmed);
  if (!utf8.length || utf8.length > BROADCAST_CODE_LENGTH) return null;
  const code = new Uint8Array(BROADCAST_CODE_LENGTH);
  code.set(utf8);
  return code;
}

export function bisAa(seed, n) {
  const d = (35 * n + 42) & 0x7f;
  const hi = (d & 1 ? 0xfc : 0) | (d & 0x02) | ((d >> 6) & 1);
  const lo = ((d & 0x02) << 6) | (d & 0x30) | ((d & 0x0c) >> 1);
  return (seed ^ ((hi << 24) | (lo << 16))) >>> 0;
}

function parseBigInfo(u8, o, e) {
  const w0 = u32(u8, o), w1 = u32(u8, o + 4), w2 = u32(u8, o + 8), w4 = u32(u8, o + 17);
  const bi = {
    bigOffset: w0 & 0x3fff,
    bigOffsetUnits: (w0 >> 14) & 1 ? 300 : 30,
    isoIntervalUs: ((w0 >>> 15) & 0xfff) * 1250,
    numBis: w0 >>> 27,
    nse: w1 & 0x1f,
    bn: (w1 >> 5) & 7,
    subIntervalUs: (w1 >>> 8) & 0xfffff,
    pto: w1 >>> 28,
    bisSpacingUs: w2 & 0xfffff,
    irc: (w2 >>> 20) & 0xf,
    maxPdu: w2 >>> 24,
    seedAa: u32(u8, o + 13),
    sduIntervalUs: w4 & 0xfffff,
    maxSdu: (w4 >>> 20) & 0xfff,
    baseCrcInit: u16(u8, o + 21),
    phy: (u8[o + 27] >> 5) & 7,
    framed: (u8[o + 32] >> 7) & 1,
    encrypted: e - o >= 57,
    payloadCount: (u8[o + 32] & 0x7f) * 2 ** 32 + u32(u8, o + 28),
  };
  if (bi.encrypted) { bi.giv = u8.slice(o + 33, o + 41); bi.gskd = u8.slice(o + 41, o + 57); }
  bi.fields = [
    F('BIG Offset', `${bi.bigOffset} × ${bi.bigOffsetUnits} µs`, o, 2),
    F('ISO Interval', `${bi.isoIntervalUs / 1000} ms`, o + 1, 3),
    F('Num BIS', bi.numBis, o + 3, 1),
    F('NSE', bi.nse, o + 4, 1),
    F('BN', bi.bn, o + 4, 1),
    F('Sub Interval', `${bi.subIntervalUs} µs`, o + 5, 3),
    F('PTO', bi.pto, o + 7, 1),
    F('BIS Spacing', `${bi.bisSpacingUs} µs`, o + 8, 3),
    F('IRC', bi.irc, o + 10, 1),
    F('Max PDU', bi.maxPdu, o + 11, 1),
    F('Seed Access Address', `0x${bi.seedAa.toString(16).toUpperCase().padStart(8, '0')}`, o + 13, 4),
    F('SDU Interval', `${bi.sduIntervalUs} µs`, o + 17, 3),
    F('Max SDU', bi.maxSdu, o + 19, 2),
    F('Base CRC Init', `0x${bi.baseCrcInit.toString(16).toUpperCase().padStart(4, '0')}`, o + 21, 2),
    F('Channel Map', hex(u8, o + 23, o + 28), o + 23, 5),
    F('PHY', PHY[bi.phy] || bi.phy, o + 27, 1),
    F('Framing', bi.framed ? 'Framed' : 'Unframed', o + 32, 1),
    F('BIS Payload Count', bi.payloadCount, o + 28, 5),
    F('Encrypted', bi.encrypted ? 'Yes' : 'No', o, e - o),
    ...(bi.encrypted ? [F('GIV', hex(u8, o + 33, o + 41), o + 33, 8), F('GSKD', hex(u8, o + 41, o + 57), o + 41, 16)] : []),
  ];
  return bi;
}

function parseBase(u8, o, e) {
  const base = { presentationDelayUs: u24(u8, o), subgroups: [], fields: [] };
  base.fields.push(F('Presentation Delay', `${base.presentationDelayUs} µs`, o, 3));
  const nsg = u8[o + 3];
  base.fields.push(F('Num Subgroups', nsg, o + 3, 1));
  let p = o + 4;
  for (let s = 0; s < nsg && p < e; s++) {
    const start = p;
    const sg = { numBis: u8[p], codec: {}, bis: [] };
    const kids = [F('Num BIS', sg.numBis, p, 1)];
    const cid = u8[p + 1];
    sg.codecId = cid;
    sg.codecName = cid === 6 ? 'LC3' : cid === 0xff ? `Vendor (company 0x${u16(u8, p + 2).toString(16)}, codec 0x${u16(u8, p + 4).toString(16)})` : `Codec 0x${hex2(cid)}`;
    kids.push(F('Codec ID', sg.codecName, p + 1, 5));
    p += 6;
    const cl = u8[p];
    kids.push(F('Codec Specific Configuration', `${cl} bytes`, p, cl + 1, parseCodecConfig(u8, p + 1, p + 1 + cl, sg.codec)));
    p += 1 + cl;
    const ml = u8[p];
    kids.push(F('Metadata', ml ? hex(u8, p + 1, p + 1 + ml) : 'none', p, ml + 1));
    p += 1 + ml;
    for (let i = 0; i < sg.numBis && p < e; i++) {
      const b = { index: u8[p], codec: { ...sg.codec } };
      const bl = u8[p + 1];
      const bk = parseCodecConfig(u8, p + 2, p + 2 + bl, b.codec);
      kids.push(F(`BIS ${b.index}`, b.codec.allocation !== undefined ? locationText(b.codec.allocation) : '', p, bl + 2, bk));
      sg.bis.push(b);
      p += 2 + bl;
    }
    base.subgroups.push(sg);
    base.fields.push(F(`Subgroup ${s}`, `${sg.codecName}, ${sg.numBis} BIS`, start, p - start, kids));
  }
  return base;
}

function groupSessionKey(broadcastCode, gskd) {
  const reversed = a => Uint8Array.from(a).reverse(), ascii = s => new TextEncoder().encode(s);
  const salt = new Uint8Array(16); salt.set(ascii('BIG1'), 12);
  const gltk = cmac(cmac(salt, reversed(broadcastCode)), ascii('BIG2'));
  return aesKey(cmac(cmac(reversed(gskd), gltk), ascii('BIG3')));
}

function bisPlain(big, p, len) {
  if (!big.keys.length || len <= MIC_LENGTH || (!big.w && big.misses > MAX_UNMATCHED_BIS_PDUS)) return null;
  const bi = big.info, iso = bi.isoIntervalUs * 1e6;
  while (big.ri + 1 < big.refs.length && big.refs[big.ri + 1].t <= p.t + iso / 10) big.ri++;
  const ref = big.refs[big.ri ?? 0];
  const ev = Math.floor((p.t - ref.t + iso / 10) / iso);
  const iv = ivForAccessAddress(bi.giv, p.aa);
  const data = p.air.subarray(6, 6 + len), keys = big.w ? [big.w] : big.keys;
  for (const eventOffset of BIS_EVENT_OFFSETS_TRIED) for (let k = 0; k < Math.max(1, bi.bn); k++) {
    const counter = ref.count + (ev + eventOffset) * bi.bn + k;
    if (counter < 0) continue;
    const nonce = linkNonce(counter, BIS_DIRECTION_BIT_SET, iv);
    for (const w of keys) { const pt = ccmDecrypt(w, nonce, p.air[4] & BIS_HEADER_AAD_MASK, data); if (pt) { big.w = w; return pt; } }
  }
  big.misses = (big.misses || 0) + 1;
  return null;
}

function findBigs(model, api) {
  const bigs = [], lastBase = new Map();
  const own = model.ads.filter(a => a.ext === big && model.syncs.has(a.packet.aa));
  for (let k = 0; k < own.length;) {
    const p = own[k].packet;
    let info = null, base = null;
    for (; k < own.length && own[k].packet === p; k++) {
      if (own[k].type === AD_TYPE_BIGINFO) info = own[k].info;
      else if (own[k].where === 'periodic') base = own[k].info;
    }
    if (base) lastBase.set(p.aa, base);
    if (!info) continue;
    let b = bigs.find(x => x.info.seedAa === info.seedAa);
    if (!b) bigs.push((b = { info, advA: model.syncs.get(p.aa).advA, bis: new Map(), syncAa: p.aa, refs: [] }));
    b.refs.push({ t: p.t + info.bigOffset * info.bigOffsetUnits * 1e6, count: info.payloadCount });
    if (base) b.base = base;
  }
  for (const b of bigs) {
    if (!b.base) b.base = lastBase.get(b.syncAa);
    if (b.info.encrypted) b.keys = api.keys.broadcastCode.flatMap(c => [c, c.slice().reverse()]).map(c => groupSessionKey(c, b.info.gskd));
  }
  return bigs;
}

function detectBis(model, bigs) {
  const byAa = new Map();
  for (const p of model.packets) {
    if (model.links.has(p.aa)) continue;
    let l = byAa.get(p.aa);
    if (!l) byAa.set(p.aa, (l = []));
    l.push(p);
  }
  for (const [aa, list] of byAa) {
    if (list.length < MIN_PACKETS_TO_DETECT_BIS) continue;
    for (const b of bigs) {
      for (let n = 0; n <= b.info.numBis && !b.bis.has(aa); n++) {
        const init = bisCrcInit(b, n);
        let good = 0;
        for (const p of list.slice(0, PACKETS_TRIED_TO_DETECT_BIS)) if (checkCrc(p.air, init) === 'ok') good++;
        if (good >= GOOD_CRCS_TO_DETECT_BIS) b.bis.set(aa, n);
      }
    }
  }
}

const bit = (u8, i) => (u8[i >> 3] >> (i & 7)) & 1;
// A sniffer can lock onto a long preamble and record a packet `shift` bits early. Its access address then holds preamble bits and the
// first 32 - shift bits of the real one, and it dewhitened from the wrong bit. Whiten again, shift, dewhiten; keep the packet only if its CRC passes.
function reframe(p, shift, aa, init) {
  const ch = rfToChannel(p.rf), raw = Uint8Array.from(p.air);
  raw.set(whiten(p.air.subarray(4), ch), 4);
  for (let i = 0; i < 32; i++) if (bit(raw, shift + i) !== ((aa >>> i) & 1)) return null;
  const pdu = new Uint8Array((raw.length * 8 - shift - 32) >> 3);
  for (let i = 0; i < pdu.length * 8; i++) pdu[i >> 3] |= bit(raw, shift + 32 + i) << (i & 7);
  const de = whiten(pdu, ch);
  if (de.length < 2) return null;
  const end = 2 + de[1] + 3;
  if (end > de.length) return null;
  const air = new Uint8Array(4 + end);
  new DataView(air.buffer).setUint32(0, aa, true);
  air.set(de.subarray(0, end), 4);
  return checkCrc(air, init) === 'ok' ? { ...p, aa, air, reframedBits: shift } : null;
}
function reframeBis(model, bigs) {
  const targets = bigs.flatMap(b => Array.from({ length: b.info.numBis + 1 }, (_, n) => ({ aa: bisAa(b.info.seedAa, n), init: bisCrcInit(b, n) })));
  const known = new Set(targets.map(t => t.aa)), candidates = new Map();
  for (const p of model.packets) {
    if (p.aa === ADV_AA || known.has(p.aa) || model.links.has(p.aa) || p.air.length < 9) continue;
    let list = candidates.get(p.aa);
    if (!list) {
      list = [];
      for (let s = 1; s <= MAX_EARLY_SYNC_BITS; s++) for (const t of targets) if (p.aa >>> s === (t.aa & (2 ** (32 - s) - 1))) list.push({ s, t });
      candidates.set(p.aa, list);
    }
    for (const { s, t } of list) {
      const fixed = reframe(p, s, t.aa, t.init);
      if (fixed) { model.packets[p.index] = fixed; break; }
    }
  }
}
function bisPacket(p, link, api) {
  const { model, openSdu } = api.state, { big: b, n } = link, i = p.index, { crc, decoded } = model;
  crc[i] = checkCrc(p.air, bisCrcInit(b, n));
  let d = null, cipher = null;
  if (crc[i] === 'ok' && b.info.encrypted && p.air[5]) {
    const pt = bisPlain(b, p, p.air[5]);
    if (pt) { const decrypted = Uint8Array.from(p.air); decrypted.set(pt, 6); decrypted[5] = pt.length; api.plain(p, decrypted); d = decodeBis(decrypted, n); }
    else { d = decodeBis(p.air, n); cipher = p.air.subarray(6, 6 + p.air[5] - MIC_LENGTH); }
    d.fields?.push(F('Encryption', pt ? 'Decrypted (MIC OK)' : b.keys.length ? 'Encrypted: no broadcast code matches' : 'Encrypted: no broadcast code (add it with Keys…)', 6 + p.air[5] - MIC_LENGTH, MIC_LENGTH));
  } else if (crc[i] === 'ok') d = decodeBis(p.air, n);
  decoded[i] = d;
  let it = openSdu.get(p.aa);
  if (!it || p.t - it.t > (b.info.isoIntervalUs * 1e6) / 2) {
    it = api.item(p, { cat: n === 0 ? 'ctrl' : 'iso', title: n === 0 ? 'BIG Control' : 'ISOC SDU', big: b, bis: n, advA: b.advA, app: n === 0 ? 'BIG' : 'ISOC', comm: communication(model, api, b.advA), status: 'CRC error', copies: 0, good: 0 });
    openSdu.set(p.aa, it);
  } else api.add(it, p);
  it.copies++;
  if (crc[i] !== 'ok') return;
  it.good++;
  if (it.payload) return;
  it.status = 'OK';
  it.primary = p;
  it.payload = cipher ? null : d.len ? (model.plain.get(i) || p.air).subarray(6, 6 + d.len) : null;
  if (cipher) { it.cipher = cipher; it.status = 'Encrypted'; }
  it.pdu = d;
  it.title = n !== 0 ? (d.len || cipher ? 'ISOC SDU' : 'BIS Null PDU') : d.title;
}

function declaredCodec(b, n) {
  const sg = b.base?.subgroups?.[0];
  const bisCfg = b.base?.subgroups?.flatMap(s => s.bis.map(x => ({ ...s, x }))).find(s => s.x.index === n);
  return bisCfg ? { ...bisCfg.x.codec, codecName: bisCfg.codecName } : sg ? { ...sg.codec, codecName: sg.codecName } : {};
}

const big = {
  name: 'BIG',
  about: 'Broadcast Isochronous Groups: BIGInfo in the ACAD of periodic advertising, BASE in its data, the BIS and BIG control PDUs (decrypted with a broadcast code), BIS audio streams and timing lanes.',
  keys: [{
    kind: 'broadcastCode', label: 'Broadcast codes', placeholder: 'e.g. test', parse: parseBroadcastCode,
    status: model => {
      const encrypted = (model.bigs || []).filter(b => b.info.encrypted);
      return encrypted.length ? `${encrypted.filter(b => b.w).length} of ${encrypted.length} encrypted BIG${encrypted.length === 1 ? '' : 's'} decrypted` : null;
    },
    about: 'Broadcast_Code of an encrypted BIG, one per line: the text as set on the broadcaster (up to 16 bytes, e.g. test), or 32 hex digits. Both byte orders are tried.',
  }],
  ad({ type, data }) {
    if (type === AD_TYPE_BIGINFO) {
      const info = parseBigInfo(data, 0, data.length);
      return { title: 'BIGInfo', value: `BIG, ${info.numBis} BIS, ISO interval ${info.isoIntervalUs / 1000} ms`, fields: info.fields, info, tag: 'BIGInfo' };
    }
    if (type === AD_TYPE_SERVICE_DATA && data.length >= 2 && u16(data, 0) === UUID_BASIC_AUDIO_ANNOUNCEMENT) {
      const info = parseBase(data, 2, data.length);
      return { title: 'Service Data (16-bit UUID)', value: 'Basic Audio Announcement', fields: [F('UUID', '0x1851', 0, 2), ...info.fields], info, tag: 'BASE' };
    }
    return null;
  },
  discover(model, api) {
    const bigs = (model.bigs = findBigs(model, api));
    Object.assign(api.state, { model, openSdu: new Map() });
    reframeBis(model, bigs);
    detectBis(model, bigs);
    const scheduled = b => Array.from({ length: b.info.numBis + 1 }, (_, n) => bisAa(b.info.seedAa, n));
    for (const b of bigs) for (const [aa, n] of b.bis) api.link({ aa, crcInit: bisCrcInit(b, n), big: b, n, watch: scheduled(b).includes(aa) });
    for (const b of bigs) scheduled(b).forEach((aa, n) => api.link({ aa, crcInit: bisCrcInit(b, n), big: b, n }));
  },
  packet(p, link, api) {
    if (!link.big.bis.has(p.aa)) return null;
    bisPacket(p, link, api);
  },
  finish(model) {
    for (const it of model.items) {
      if (!it.big || it.cat !== 'iso') continue;
      it.sub = `${(it.payload || it.cipher)?.length || 0} bytes, BIS Number=${it.bis}`;
      if (it.status === 'OK' && it.copies > 1) it.retries = it.copies - 1;
    }
  },
  details(it, p, api) {
    const { model } = api.state;
    if (it.cat !== 'iso' && it.cat !== 'ctrl') return null;
    if (p) return model.decoded[p.index] ? null : [pduNode(p, decodeBis(p.air, it.bis), model.crc[p.index])];
    const nodes = [copiesNode(model, it)];
    const packetNode = linkLayerPacketNode(model, it);
    if (packetNode) nodes.push(packetNode);
    if (it.cat === 'iso') nodes.push({ ...node('ISOC SDU', `BIS ${it.bis}`, -1, 0, [node('Information', '', -1, 0, [node('BIS Number', it.bis), ...noOffsets(it.big.info.fields)])]), audio: true });
    return nodes;
  },
  streams(model) {
    const out = [];
    for (const b of model.bigs) {
      for (const n of [...new Set(b.bis.values())].filter(n => n > 0).sort((x, y) => x - y)) {
        const items = model.items.filter(it => it.cat === 'iso' && it.big === b && it.bis === n);
        if (!items.length) continue;
        const codec = declaredCodec(b, n), subgroup = b.base?.subgroups?.find(g => g.bis?.some(x => x.index === n)) || b.base?.subgroups?.[0];
        const sizes = items.filter(it => it.payload).map(it => it.payload.length);
        const aa = [...b.bis].find(([, k]) => k === n)[0];
        out.push({
          key: `${b.info.seedAa}:${n}`, big: b, n, items,
          label: `${aaHex(aa)} BIS ${n}`,
          source: `${model.devices.get(b.advA)?.label || 'Unknown broadcaster'} → BIS receivers`,
          allocation: codec.allocation, declared: codec,
          declaredFrom: 'BASE',
          codecLabel: subgroup?.codecName || 'no BASE',
          codecId: subgroup?.codecId ?? 0,
          observed: { sduBytes: mostCommon(sizes) || b.info.maxSdu, sduIntervalUs: b.info.sduIntervalUs },
          isoIntervalUs: b.info.isoIntervalUs,
          encryptedNote: 'This BIS is encrypted. Add its broadcast code with Keys… to decode the audio.',
        });
      }
    }
    return out;
  },
  lanes(model) {
    const lanes = [];
    const deviceLabel = a => model.devices.get(a)?.label || a || 'Unknown broadcaster';
    for (const advA of new Set(model.bigs.map(b => b.advA))) {
      lanes.push({ label: deviceLabel(advA), sub: 'Advertising, periodic', test: it => (it.cat === 'adv' || it.cat === 'periodic') && it.advA === advA });
      for (const b of model.bigs.filter(x => x.advA === advA)) {
        for (const [aa, n] of [...b.bis].sort((x, y) => x[1] - y[1])) {
          lanes.push({ label: `${aaHex(aa)} ${n ? `BIS ${n}` : 'BIG Control'}`, sub: `BIG ${aaHex(b.info.seedAa)}`, test: it => it.big === b && it.bis === n });
        }
      }
    }
    return lanes;
  },
};

export default big;
