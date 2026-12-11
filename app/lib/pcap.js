import { airTimePs, rfToChannel } from './ble.js';
import { whiten } from './export.js';

const LINKTYPE_BLUETOOTH_LE_LL_WITH_PHDR = 256;
const LINKTYPE_MASK = 0xffff;

const PCAP_US_MAGIC = 0xa1b2c3d4;
const PCAP_NS_MAGIC = 0xa1b23c4d;
const PCAP_HEADER_SIZE = 24;
const PCAP_RECORD_HEADER_SIZE = 16;

const PCAPNG_SECTION_HEADER = 0x0a0d0d0a;
const PCAPNG_BYTE_ORDER_MAGIC = 0x1a2b3c4d;
const PCAPNG_INTERFACE_DESCRIPTION = 1;
const PCAPNG_ENHANCED_PACKET = 6;
const PCAPNG_OPTION_END = 0;
const PCAPNG_OPTION_TSRESOL = 9;
const PCAPNG_DEFAULT_TSRESOL = 6;
const PCAPNG_TSRESOL_BINARY = 0x80;

const PHDR_SIZE = 10;
const PHDR_DEWHITENED = 0x0001, PHDR_SIGNAL_VALID = 0x0002, PHDR_REF_AA_VALID = 0x0010, PHY_SHIFT = 14;
const ACCESS_ADDRESS_SIZE = 4, PDU_HEADER_SIZE = 2, CRC_SIZE = 3;

const PS_PER_S = 10n ** 12n;

export function isPcap(u8) {
  if (u8.length < 4) return false;
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  const le = dv.getUint32(0, true), be = dv.getUint32(0, false);
  return le === PCAPNG_SECTION_HEADER || [PCAP_US_MAGIC, PCAP_NS_MAGIC].some(m => m === le || m === be);
}

function framePacket(frame, ps) {
  if (frame.length < PHDR_SIZE + ACCESS_ADDRESS_SIZE) return null;
  const dv = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
  const rf = frame[0], flags = dv.getUint16(8, true), phy = (flags >> PHY_SHIFT) & 3;
  const air = frame.slice(PHDR_SIZE);
  if (!(flags & PHDR_DEWHITENED)) air.set(whiten(air.subarray(ACCESS_ADDRESS_SIZE), rfToChannel(rf)), ACCESS_ADDRESS_SIZE);
  const packet = {
    t: ps, dur: airTimePs(phy, air.length), rf, flags: 0, sigA: 0, sigB: 0,
    aa: new DataView(air.buffer).getUint32(0, true), fo: 0, phy, air,
  };
  if (flags & PHDR_SIGNAL_VALID) packet.rssi = dv.getInt8(1);
  return packet;
}

function requireLinkType(linkType) {
  if ((linkType & LINKTYPE_MASK) !== LINKTYPE_BLUETOOTH_LE_LL_WITH_PHDR) {
    throw new Error(`link type ${linkType & LINKTYPE_MASK} is not supported; OpenSnout reads Bluetooth LE link-layer captures (link type ${LINKTYPE_BLUETOOTH_LE_LL_WITH_PHDR})`);
  }
}

function readClassic(u8, dv) {
  const magic = dv.getUint32(0, true);
  const le = magic === PCAP_US_MAGIC || magic === PCAP_NS_MAGIC;
  const unitsPerSecond = (le ? magic : dv.getUint32(0, false)) === PCAP_NS_MAGIC ? 1_000_000_000n : 1_000_000n;
  if (u8.length < PCAP_HEADER_SIZE) throw new Error('the pcap header is truncated');
  requireLinkType(dv.getUint32(20, le));
  const records = [];
  for (let o = PCAP_HEADER_SIZE; o + PCAP_RECORD_HEADER_SIZE <= u8.length;) {
    const length = dv.getUint32(o + 8, le), start = o + PCAP_RECORD_HEADER_SIZE;
    if (start + length > u8.length) break;
    const ps = BigInt(dv.getUint32(o, le)) * PS_PER_S + BigInt(dv.getUint32(o + 4, le)) * PS_PER_S / unitsPerSecond;
    records.push({ ps, frame: u8.subarray(start, start + length) });
    o = start + length;
  }
  return records;
}

function tsresolToPs(resolution) {
  if (resolution & PCAPNG_TSRESOL_BINARY) return ticks => (ticks * PS_PER_S) >> BigInt(resolution & ~PCAPNG_TSRESOL_BINARY);
  return ticks => ticks * PS_PER_S / 10n ** BigInt(resolution);
}

function interfaceResolution(dv, start, end, le) {
  for (let o = start; o + 4 <= end;) {
    const code = dv.getUint16(o, le), length = dv.getUint16(o + 2, le);
    if (code === PCAPNG_OPTION_END) break;
    if (code === PCAPNG_OPTION_TSRESOL && length >= 1) return dv.getUint8(o + 4);
    o += 4 + Math.ceil(length / 4) * 4;
  }
  return PCAPNG_DEFAULT_TSRESOL;
}

function readNg(u8, dv) {
  const records = [];
  let le = true, interfaces = [];
  for (let o = 0; o + 12 <= u8.length;) {
    const type = dv.getUint32(o, le);
    if (type === PCAPNG_SECTION_HEADER) {
      le = dv.getUint32(o + 8, true) === PCAPNG_BYTE_ORDER_MAGIC;
      if (!le && dv.getUint32(o + 8, false) !== PCAPNG_BYTE_ORDER_MAGIC) throw new Error('the pcapng section header is damaged');
      interfaces = [];
    }
    const length = dv.getUint32(o + 4, le);
    if (length < 12 || length % 4 || o + length > u8.length) break;
    if (type === PCAPNG_INTERFACE_DESCRIPTION) {
      requireLinkType(dv.getUint16(o + 8, le));
      interfaces.push(tsresolToPs(interfaceResolution(dv, o + 16, o + length - 4, le)));
    } else if (type === PCAPNG_ENHANCED_PACKET) {
      const toPs = interfaces[dv.getUint32(o + 8, le)];
      if (!toPs) throw new Error('a pcapng packet refers to an unknown interface');
      const ticks = (BigInt(dv.getUint32(o + 12, le)) << 32n) | BigInt(dv.getUint32(o + 16, le));
      const captured = dv.getUint32(o + 20, le);
      if (28 + captured > length - 4) throw new Error('a pcapng packet is longer than its block');
      records.push({ ps: toPs(ticks), frame: u8.subarray(o + 28, o + 28 + captured) });
    }
    o += length;
  }
  return records;
}

export function readPcap(u8) {
  if (!isPcap(u8)) throw new Error('not a pcap or pcapng file');
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  const records = dv.getUint32(0, true) === PCAPNG_SECTION_HEADER ? readNg(u8, dv) : readClassic(u8, dv);
  if (!records.length) throw new Error('the capture holds no packets');
  const first = records.reduce((m, r) => (r.ps < m ? r.ps : m), records[0].ps);
  const origin = first > BigInt(Number.MAX_SAFE_INTEGER) ? first : 0n;
  const packets = [];
  for (const { ps, frame } of records) {
    const packet = framePacket(frame, Number(ps - origin));
    if (packet) packets.push({ index: packets.length, ...packet });
  }
  if (!packets.length) throw new Error('the capture holds no Bluetooth LE packets');
  return { packets };
}

export function toPcap(packets) {
  const frames = packets.map(p => {
    const len = Math.min(p.air.length, ACCESS_ADDRESS_SIZE + PDU_HEADER_SIZE + (p.air[5] ?? 0) + CRC_SIZE);
    const f = new Uint8Array(PHDR_SIZE + len), v = new DataView(f.buffer);
    f[0] = p.rf;
    v.setInt8(1, Math.max(-128, Math.min(127, Math.round(p.rssi ?? 0))));
    v.setUint32(4, p.aa >>> 0, true);
    v.setUint16(8, PHDR_DEWHITENED | PHDR_REF_AA_VALID | (p.rssi ? PHDR_SIGNAL_VALID : 0) | ((p.phy & 3) << PHY_SHIFT), true);
    f.set(p.air.subarray(0, len), PHDR_SIZE);
    return { t: p.t, f };
  });
  const out = new Uint8Array(PCAP_HEADER_SIZE + frames.reduce((n, x) => n + PCAP_RECORD_HEADER_SIZE + x.f.length, 0)), v = new DataView(out.buffer);
  v.setUint32(0, PCAP_NS_MAGIC, true); v.setUint16(4, 2, true); v.setUint16(6, 4, true);
  v.setUint32(16, 0xffff, true); v.setUint32(20, LINKTYPE_BLUETOOTH_LE_LL_WITH_PHDR, true);
  let o = PCAP_HEADER_SIZE;
  for (const { t, f } of frames) {
    const ns = Math.round(t / 1000);
    v.setUint32(o, Math.floor(ns / 1e9), true); v.setUint32(o + 4, ns % 1e9, true);
    v.setUint32(o + 8, f.length, true); v.setUint32(o + 12, f.length, true);
    out.set(f, o + PCAP_RECORD_HEADER_SIZE); o += PCAP_RECORD_HEADER_SIZE + f.length;
  }
  return out;
}
