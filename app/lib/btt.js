import { ADV_AA } from './ble.js';

const MAGIC = 'Ellisys Trace File';
const FILE_HEADER_SIZE = 0x400;

const BLOCK_SIZE_OFFSET = 0;
const BLOCK_ID_OFFSET = 4;
const BLOCK_PREVIOUS_ID_OFFSET = 8;
const BLOCK_HEADER_SIZE = 12;
const BLOCK_TRAILER_SIZE = 16;
const MIN_BLOCK_SIZE = BLOCK_HEADER_SIZE + BLOCK_TRAILER_SIZE;

const STREAM_HEADER_SIZE = 26;
const STREAM_GUID_OFFSET = 2;
const STREAM_LENGTH_OFFSET = 18;

const RECORD_KIND_OFFSET = 0;
const RECORD_LENGTH_OFFSET = 1;
const RECORD_TIME_PS_OFFSET = 5;
const RECORD_HEADER_SIZE = 13;
const MAX_RECORD_KIND = 15;

const AIR_PACKET_FIXED_SIZE = 21;
const AIR = {
  durationPs: 0,
  rfChannel: 8,
  flags: 9,
  signalA: 10,
  signalB: 11,
  accessAddress: 12,
  frequencyOffset: 18,
  phy: 19,
  pdu: AIR_PACKET_FIXED_SIZE,
};
const ACCESS_ADDRESS_SIZE = 4;

const JSON_OPENING_BRACE = 0x7b;

const SECURITY_SETTINGS_GUID_PREFIX = 'f089674b';
const MAX_SECURITY_STREAM_SIZE = 200000;
const MAX_DEFLATE_START = 200;

export function isBtt(u8) {
  return String.fromCharCode(...u8.subarray(0, MAGIC.length)) === MAGIC;
}

function guidString(u8, o) {
  const bytes = (a, b) => Array.from(u8.subarray(o + a, o + b), x => x.toString(16).padStart(2, '0'));
  const littleEndian = (a, b) => bytes(a, b).reverse().join('');
  return `${littleEndian(0, 4)}-${littleEndian(4, 6)}-${littleEndian(6, 8)}-${bytes(8, 10).join('')}-${bytes(10, 16).join('')}`;
}

function readBlocks(u8, dv) {
  const blocks = new Map();
  const nextId = new Map();
  for (let off = FILE_HEADER_SIZE; off + BLOCK_HEADER_SIZE <= u8.length;) {
    const size = dv.getUint16(off + BLOCK_SIZE_OFFSET, true);
    if (size < MIN_BLOCK_SIZE || off + size > u8.length) break;
    const id = dv.getInt32(off + BLOCK_ID_OFFSET, true), prev = dv.getInt32(off + BLOCK_PREVIOUS_ID_OFFSET, true);
    blocks.set(id, { off, size, prev });
    if (prev >= 0) nextId.set(prev, id);
    off += size;
  }
  return { blocks, nextId };
}

function concat(parts) {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}

function readStreams(buf) {
  const u8 = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  if (!isBtt(u8)) throw new Error('Not a .btt trace file (header missing)');
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  const { blocks, nextId } = readBlocks(u8, dv);
  const streams = [];
  for (const [firstId, first] of blocks) {
    if (first.prev >= 0) continue;
    const parts = [], seen = new Set();
    for (let id = firstId; id !== undefined && !seen.has(id); id = nextId.get(id)) {
      seen.add(id);
      const block = blocks.get(id);
      if (!block) break;
      parts.push(u8.subarray(block.off + BLOCK_HEADER_SIZE, block.off + block.size - BLOCK_TRAILER_SIZE));
    }
    const bytes = concat(parts);
    if (bytes.length < STREAM_HEADER_SIZE) continue;
    const declaredLength = Number(new DataView(bytes.buffer).getBigUint64(STREAM_LENGTH_OFFSET, true));
    streams.push({ guid: guidString(bytes, STREAM_GUID_OFFSET), bytes: declaredLength <= bytes.length ? bytes.subarray(0, declaredLength) : bytes });
  }
  return streams;
}

function firstRecordOffset(bytes, dv) {
  const streamHeaderLength = dv.getUint16(0, true);
  if (streamHeaderLength + 2 > bytes.length) return -1;
  return streamHeaderLength + 2 + dv.getUint16(streamHeaderLength, true);
}

function recordEnd(bytes, dv, p, airKind) {
  const kind = bytes[p + RECORD_KIND_OFFSET];
  const end = p + RECORD_HEADER_SIZE + dv.getUint32(p + RECORD_LENGTH_OFFSET, true) + (kind === airKind ? AIR_PACKET_FIXED_SIZE : 0);
  return kind > MAX_RECORD_KIND || end > bytes.length ? -1 : end;
}

function detectAirKind(bytes) {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const start = firstRecordOffset(bytes, dv);
  if (start < 0) return -1;
  const accessAddressOffset = RECORD_HEADER_SIZE + AIR.accessAddress;
  let best = -1, bestReach = 0, bestAdvertising = 0;
  for (let candidate = 0; candidate <= MAX_RECORD_KIND; candidate++) {
    let p = start, records = 0, advertising = 0;
    while (p + RECORD_HEADER_SIZE <= bytes.length) {
      const end = recordEnd(bytes, dv, p, candidate);
      if (end < 0) break;
      if (bytes[p] === candidate) {
        records++;
        if (p + accessAddressOffset + ACCESS_ADDRESS_SIZE <= bytes.length && dv.getUint32(p + accessAddressOffset, true) === ADV_AA) advertising++;
      }
      p = end;
    }
    if (!records) continue;
    if (p > bestReach || (p === bestReach && advertising > bestAdvertising)) { best = candidate; bestReach = p; bestAdvertising = advertising; }
  }
  return best;
}

function airBytes(bytes, body, pduLength) {
  const out = new Uint8Array(ACCESS_ADDRESS_SIZE + pduLength);
  out.set(bytes.subarray(body + AIR.accessAddress, body + AIR.accessAddress + ACCESS_ADDRESS_SIZE), 0);
  out.set(bytes.subarray(body + AIR.pdu, body + AIR.pdu + pduLength), ACCESS_ADDRESS_SIZE);
  return out;
}

function readRecords(bytes, airKind = detectAirKind(bytes)) {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let p = firstRecordOffset(bytes, dv);
  if (p < 0) return null;
  const packets = [];
  const other = [];
  let descriptor = null;
  while (p + RECORD_HEADER_SIZE <= bytes.length) {
    const end = recordEnd(bytes, dv, p, airKind);
    if (end < 0) break;
    const kind = bytes[p + RECORD_KIND_OFFSET];
    const len = dv.getUint32(p + RECORD_LENGTH_OFFSET, true);
    const t = Number(dv.getBigUint64(p + RECORD_TIME_PS_OFFSET, true));
    const body = p + RECORD_HEADER_SIZE;
    if (kind === airKind) {
      packets.push({
        index: packets.length,
        t,
        dur: Number(dv.getBigUint64(body + AIR.durationPs, true)),
        rf: bytes[body + AIR.rfChannel],
        flags: bytes[body + AIR.flags],
        sigA: bytes[body + AIR.signalA],
        sigB: bytes[body + AIR.signalB],
        aa: dv.getUint32(body + AIR.accessAddress, true) >>> 0,
        fo: dv.getInt8(body + AIR.frequencyOffset),
        phy: bytes[body + AIR.phy],
        air: airBytes(bytes, body, len),
      });
    } else if (len && bytes[body] === JSON_OPENING_BRACE && !descriptor) {
      try { descriptor = JSON.parse(new TextDecoder().decode(bytes.subarray(body, body + len))); } catch { descriptor = null; }
    } else {
      other.push({ kind, t, body: bytes.subarray(body, body + len) });
    }
    p = end;
  }
  return { packets, other, descriptor, complete: p === bytes.length };
}

export function openBtt(buf) {
  let best = null;
  for (const s of readStreams(buf)) {
    let records = null;
    try { records = readRecords(s.bytes); } catch { records = null; }
    if (records && (!best || records.packets.length > best.packets.length)) best = { ...records, guid: s.guid };
  }
  if (!best || !best.packets.length) throw new Error('No air packets found in this trace');
  return best;
}

async function inflateRaw(bytes) {
  const s = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
  return new Uint8Array(await new Response(s).arrayBuffer());
}

async function securitySettingsXml(stream) {
  for (let o = STREAM_HEADER_SIZE; o < Math.min(MAX_DEFLATE_START, stream.bytes.length); o++) {
    let text;
    try { text = new TextDecoder().decode(await inflateRaw(stream.bytes.subarray(o))); } catch { continue; }
    if (text.includes('TraceLeSecurityConfigData')) return text;
    if (text.includes('<?xml')) return null;
  }
  return null;
}

export async function readLtks(buf) {
  const out = [];
  for (const s of readStreams(buf)) {
    if (!s.guid.startsWith(SECURITY_SETTINGS_GUID_PREFIX) || s.bytes.length > MAX_SECURITY_STREAM_SIZE) continue;
    const xml = await securitySettingsXml(s);
    if (!xml) continue;
    const names = (xml.match(/<nm>([^<]*)<\/nm>/)?.[1] || '').split('|');
    const ltkIndex = names.indexOf('Ltk'), irksIndex = names.indexOf('Irks');
    const ltkPart = irksIndex > 0 ? xml.split(`<p n="${irksIndex}"`)[0] : xml;
    for (const item of ltkPart.split('<i ').slice(1)) {
      const key = item.match(new RegExp(`<p n="${ltkIndex}">((?:\\d+ ){15}\\d+)</p>`));
      const addresses = [...item.matchAll(/>([0-9A-F]{2}(?::[0-9A-F]{2}){5})</g)].map(m => m[1]);
      if (key && addresses.length >= 2) out.push({ a: addresses[0], b: addresses[1], ltk: Uint8Array.from(key[1].split(' ').map(Number)) });
    }
  }
  return out;
}
