export const ADV_AA = 0x8e89bed6;
export const ADV_CRC_INIT = 0x555555;
export const PRIMARY_ADVERTISING_RF = [0, 12, 39];
export const BLE_CRC = { poly: 0x00065b, bits: 24 };
const PHY_2M = 1;

export const hex2 = x => x.toString(16).padStart(2, '0').toUpperCase();
export const hex = (u8, a = 0, b = u8.length) => Array.from(u8.subarray(a, b), hex2).join(' ');
export const addr = (u8, o) => Array.from(u8.subarray(o, o + 6)).reverse().map(hex2).join(':');
export const u16 = (u8, o) => u8[o] | (u8[o + 1] << 8);
export const u24 = (u8, o) => u8[o] | (u8[o + 1] << 8) | (u8[o + 2] << 16);
export const u32 = (u8, o) => (u8[o] | (u8[o + 1] << 8) | (u8[o + 2] << 16) | (u8[o + 3] << 24)) >>> 0;
export const F = (name, value, off, len, kids) => ({ name, value: String(value), off, len, kids });

export function mostCommon(values) {
  const counts = new Map();
  let best = null;
  for (const v of values) {
    counts.set(v, (counts.get(v) || 0) + 1);
    if (best === null || counts.get(v) > counts.get(best)) best = v;
  }
  return best;
}

export function crc(u8, a, b, init, { poly, bits } = BLE_CRC) {
  const mask = 2 ** bits - 1, top = bits - 1;
  let c = init & mask;
  for (let i = a; i < b; i++) {
    for (let k = 0; k < 8; k++) {
      const fb = ((c >>> top) & 1) ^ ((u8[i] >> k) & 1);
      c = ((c << 1) & mask) >>> 0;
      if (fb) c = (c ^ poly) >>> 0;
    }
  }
  let r = 0;
  for (let k = 0; k < bits; k++) r |= ((c >>> k) & 1) << (top - k);
  return r >>> 0;
}

const littleEndian = (u8, o, n) => { let v = 0; for (let k = n - 1; k >= 0; k--) v = v * 256 + u8[o + k]; return v; };

export function checkCrc(air, init, spec = BLE_CRC) {
  if (air.length < 6) return 'short';
  const end = 6 + air[5], n = spec.bits / 8;
  if (air.length < end + n) return 'short';
  return crc(air, 4, end, init, spec) === littleEndian(air, end, n) ? 'ok' : 'bad';
}

export const rfToChannel = rf => (rf === 0 ? 37 : rf === 12 ? 38 : rf === 39 ? 39 : rf < 12 ? rf - 1 : rf - 2);
export const channelToRf = ch => (ch === 37 ? 0 : ch === 38 ? 12 : ch === 39 ? 39 : ch < 11 ? ch + 1 : ch + 2);
export const isPrimaryRf = rf => PRIMARY_ADVERTISING_RF.includes(rf);
export const PHY = ['LE 1M', 'LE 2M', 'LE Coded'];

export function airTimePs(phy, airLength) {
  const preambleBytes = phy === PHY_2M ? 2 : 1;
  const bitsPerUs = phy === PHY_2M ? 2 : 1;
  const bits = (preambleBytes + airLength) * 8;
  return bits * 1e6 / bitsPerUs;
}

const COMPANY = { 0x0006: 'Microsoft', 0x004c: 'Apple', 0x0075: 'Samsung', 0x00e0: 'Google', 0x0059: 'Nordic Semiconductor', 0x0057: 'Harman', 0x0087: 'Garmin', 0x0171: 'Amazon', 0x038f: 'Xiaomi', 0x02e5: 'Espressif' };
const UUID16 = { 0x184e: 'Audio Stream Control', 0x184f: 'Broadcast Audio Scan', 0x1850: 'Published Audio Capabilities', 0x1851: 'Basic Audio Announcement', 0x1852: 'Broadcast Audio Announcement', 0x1853: 'Common Audio', 0x1854: 'Hearing Access', 0x1856: 'Public Broadcast Announcement', 0x180f: 'Battery', 0x180a: 'Device Information', 0xfe2c: 'Google Fast Pair', 0xfd6f: 'Exposure Notification', 0xfe9f: 'Google', 0xfef3: 'Google' };
const AD_NAMES = { 0x01: 'Flags', 0x02: 'Incomplete 16-bit UUIDs', 0x03: 'Complete 16-bit UUIDs', 0x06: 'Incomplete 128-bit UUIDs', 0x07: 'Complete 128-bit UUIDs', 0x08: 'Shortened Local Name', 0x09: 'Complete Local Name', 0x0a: 'TX Power Level', 0x16: 'Service Data (16-bit UUID)', 0x19: 'Appearance', 0x1b: 'LE Bluetooth Device Address', 0x2c: 'BIGInfo', 0x30: 'Broadcast Name', 0xff: 'Manufacturer Specific Data' };

export const shiftFields = (fields, by) => fields.map(f => ({ ...f, off: f.off >= 0 && by !== null ? f.off + by : -1, kids: f.kids && shiftFields(f.kids, by) }));

function parseAdData(air, a, b, where, adv, ad) {
  const out = { fields: [], name: null, broadcastId: null, services: [] };
  for (let o = a; o < b;) {
    const len = air[o];
    if (!len) break;
    if (o + 1 + len > b) { out.fields.push(F('Truncated AD structure', hex(air, o, b), o, b - o)); break; }
    const type = air[o + 1], d = o + 2, e = o + 1 + len;
    const name = AD_NAMES[type] || `AD type 0x${hex2(type)}`;
    const kids = [F('Length', len, o, 1), F('Type', `0x${hex2(type)}`, o + 1, 1)];
    const custom = ad?.({ type, data: air.subarray(d, e), where, adv });
    if (custom) {
      out.fields.push(F(custom.title, custom.value ?? hex(air, d, e), o, len + 1, [...kids, ...shiftFields(custom.fields || [], d)]));
      o = e;
      continue;
    }
    let value = hex(air, d, e);
    if (type === 0x01) {
      const f = air[d];
      const bits = ['LE Limited', 'LE General', 'BR/EDR not supported', 'LE+BR/EDR (controller)', 'LE+BR/EDR (host)'].filter((_, i) => f & (1 << i));
      value = bits.join(', ') || 'none';
    } else if (type === 0x08 || type === 0x09 || type === 0x30) {
      value = new TextDecoder().decode(air.subarray(d, e));
      if (type !== 0x08 || !out.name) out.name = value;
      value = `"${value}"`;
    } else if (type === 0x02 || type === 0x03) {
      const ids = [];
      for (let i = d; i + 1 < e; i += 2) ids.push(u16(air, i));
      out.services.push(...ids);
      value = ids.map(x => `0x${x.toString(16).toUpperCase().padStart(4, '0')}${UUID16[x] ? ` (${UUID16[x]})` : ''}`).join(', ');
    } else if (type === 0x0a) value = `${(air[d] << 24) >> 24} dBm`;
    else if (type === 0x19) value = `0x${u16(air, d).toString(16).padStart(4, '0')}`;
    else if (type === 0xff && e - d >= 2) {
      const cid = u16(air, d);
      value = `${COMPANY[cid] || `Company 0x${cid.toString(16).padStart(4, '0')}`}: ${hex(air, d + 2, e)}`;
    } else if (type === 0x16 && e - d >= 2) {
      const uuid = u16(air, d);
      out.services.push(uuid);
      value = `${UUID16[uuid] || `0x${uuid.toString(16).padStart(4, '0')}`}`;
      kids.push(F('UUID', `0x${uuid.toString(16).toUpperCase().padStart(4, '0')}`, d, 2));
      if (uuid === 0x1852 && e - d >= 5) {
        out.broadcastId = u24(air, d + 2);
        kids.push(F('Broadcast_ID', `0x${out.broadcastId.toString(16).toUpperCase().padStart(6, '0')}`, d + 2, 3));
        value += ` (Broadcast_ID 0x${out.broadcastId.toString(16).toUpperCase()})`;
      } else kids.push(F('Data', hex(air, d + 2, e), d + 2, e - d - 2));
    }
    out.fields.push(F(name, value, o, len + 1, kids));
    o = e;
  }
  return { ...out, fields: out.fields.length ? [F(where === 'acad' ? 'ACAD' : 'Advertising Data', `${b - a} bytes`, a, b - a, out.fields)] : [] };
}

const SAMPLING = { 1: 8000, 2: 11025, 3: 16000, 4: 22050, 5: 24000, 6: 32000, 7: 44100, 8: 48000, 9: 88200, 10: 96000, 11: 176400, 12: 192000, 13: 384000 };
const LOCATIONS = ['Front Left', 'Front Right', 'Front Center', 'LFE 1', 'Back Left', 'Back Right', 'Front Left of Center', 'Front Right of Center', 'Back Center', 'LFE 2', 'Side Left', 'Side Right'];
export const locationText = m => (m ? LOCATIONS.filter((_, i) => m & (1 << i)).join(', ') || `0x${m.toString(16)}` : 'Mono (no allocation)');

export function parseCodecConfig(u8, o, e, cfg) {
  const fields = [];
  for (let p = o; p < e;) {
    const len = u8[p];
    if (!len || p + 1 + len > e) break;
    const type = u8[p + 1], d = p + 2;
    let name = `Type 0x${hex2(type)}`, value = hex(u8, d, p + 1 + len);
    if (type === 1) { cfg.sampleRate = SAMPLING[u8[d]]; name = 'Sampling Frequency'; value = `${cfg.sampleRate / 1000} kHz`; }
    else if (type === 2) { cfg.frameUs = u8[d] === 0 ? 7500 : u8[d] === 1 ? 10000 : null; name = 'Frame Duration'; value = cfg.frameUs ? `${cfg.frameUs / 1000} ms` : `0x${hex2(u8[d])}`; }
    else if (type === 3) { cfg.allocation = u32(u8, d); name = 'Audio Channel Allocation'; value = locationText(cfg.allocation); }
    else if (type === 4) { cfg.octets = u16(u8, d); name = 'Octets per Codec Frame'; value = cfg.octets; }
    else if (type === 5) { cfg.blocks = u8[d]; name = 'Codec Frame Blocks per SDU'; value = cfg.blocks; }
    fields.push(F(name, value, p, len + 1));
    p += 1 + len;
  }
  return fields;
}

const ADV_TYPES = ['ADV_IND', 'ADV_DIRECT_IND', 'ADV_NONCONN_IND', 'SCAN_REQ', 'SCAN_RSP', 'CONNECT_IND', 'ADV_SCAN_IND', 'ADV_EXT_IND', 'AUX_CONNECT_RSP'];
const ADV_TITLES = { ADV_IND: 'Connectable + Scannable Undirected', ADV_DIRECT_IND: 'Connectable Directed', ADV_NONCONN_IND: 'Non-Connectable Undirected', ADV_SCAN_IND: 'Scannable Undirected', SCAN_REQ: 'Scan Request', SCAN_RSP: 'Scan Response', CONNECT_IND: 'Connect Request', ADV_EXT_IND: 'Extended Advertising', AUX_ADV_IND: 'Advertisement', AUX_SCAN_RSP: 'Scan Response', AUX_SYNC_IND: 'Periodic', AUX_CHAIN_IND: 'Chain', AUX_CONNECT_RSP: 'Connect Response', AUX_SCAN_REQ: 'Scan Request', AUX_CONNECT_REQ: 'Connect Request' };

function extHeader(air, out, ad) {
  const o = 6;
  const ehl = air[o] & 0x3f, mode = air[o] >> 6;
  const kids = [F('Extended Header Length', ehl, o, 1), F('AdvMode', ['Non-connectable, non-scannable', 'Connectable', 'Scannable', 'RFU'][mode], o, 1)];
  out.mode = mode;
  const end = o + 1 + ehl;
  if (ehl) {
    const flags = air[o + 1];
    kids.push(F('Extended Header Flags', `0x${hex2(flags)}`, o + 1, 1));
    let p = o + 2;
    if (flags & 0x01) { out.advA = addr(air, p); kids.push(F('AdvA', out.advA, p, 6)); p += 6; }
    if (flags & 0x02) { out.targetA = addr(air, p); kids.push(F('TargetA', out.targetA, p, 6)); p += 6; }
    if (flags & 0x04) { kids.push(F('CTEInfo', `0x${hex2(air[p])}`, p, 1)); p += 1; }
    if (flags & 0x08) { const v = u16(air, p); out.adi = v; kids.push(F('ADI', `DID 0x${(v & 0xfff).toString(16)}, SID ${v >> 12}`, p, 2)); p += 2; }
    if (flags & 0x10) {
      const v = u24(air, p);
      out.auxPtr = { channel: v & 0x3f, phy: (v >> 21) & 7, offsetUs: ((v >> 8) & 0x1fff) * ((v >> 7) & 1 ? 300 : 30) };
      kids.push(F('AuxPtr', `channel ${out.auxPtr.channel}, ${PHY[out.auxPtr.phy]}, offset ${out.auxPtr.offsetUs} µs`, p, 3));
      p += 3;
    }
    if (flags & 0x20) {
      const s = { intervalMs: u16(air, p + 2) * 1.25, aa: u32(air, p + 9), crcInit: u24(air, p + 13), eventCounter: u16(air, p + 16) };
      out.syncInfo = s;
      kids.push(F('SyncInfo', `interval ${s.intervalMs} ms, AA 0x${s.aa.toString(16).toUpperCase()}`, p, 18, [
        F('Interval', `${s.intervalMs} ms`, p + 2, 2),
        F('Channel Map', hex(air, p + 4, p + 9), p + 4, 5),
        F('Access Address', `0x${s.aa.toString(16).toUpperCase().padStart(8, '0')}`, p + 9, 4),
        F('CRC Init', `0x${s.crcInit.toString(16).toUpperCase().padStart(6, '0')}`, p + 13, 3),
        F('Event Counter', s.eventCounter, p + 16, 2),
      ]));
      p += 18;
    }
    if (flags & 0x40) { out.txPower = (air[p] << 24) >> 24; kids.push(F('TxPower', `${out.txPower} dBm`, p, 1)); p += 1; }
    if (p < end) {
      kids.push(...parseAdData(air, p, end, 'acad', out, ad).fields);
    }
  }
  out.fields.push(F('Extended Header', `${ehl} bytes`, o, ehl + 1, kids));
  return end;
}

export function decodeAdv(air, rf, sync = false, ad = null) {
  const h0 = air[4], len = air[5], end = Math.min(6 + len, air.length);
  const t = h0 & 0xf;
  let type = ADV_TYPES[t] || `PDU type ${t}`;
  if (t === 7) type = sync ? 'AUX_SYNC_IND' : isPrimaryRf(rf) ? 'ADV_EXT_IND' : 'AUX_ADV_IND';
  else if (!isPrimaryRf(rf) && t === 3) type = 'AUX_SCAN_REQ';
  else if (!isPrimaryRf(rf) && t === 5) type = 'AUX_CONNECT_REQ';
  const out = { type, fields: [] };
  const hdr = [F('PDU Type', `${type} (0x${t.toString(16)})`, 4, 1), F('ChSel', (h0 >> 5) & 1, 4, 1), F('TxAdd', (h0 >> 6) & 1 ? 'Random' : 'Public', 4, 1), F('RxAdd', (h0 >> 7) & 1 ? 'Random' : 'Public', 4, 1), F('Length', len, 5, 1)];
  out.fields.push(F('Header', `0x${hex2(h0)} 0x${hex2(len)}`, 4, 2, hdr));
  out.txRandom = (h0 >> 6) & 1;
  let data = null;
  if (t === 0 || t === 2 || t === 4 || t === 6) {
    out.advA = addr(air, 6);
    out.fields.push(F('AdvA', `${out.advA} (${out.txRandom ? 'random' : 'public'})`, 6, 6));
    data = parseAdData(air, 12, end, 'adv', out, ad);
  } else if (t === 1) {
    out.advA = addr(air, 6);
    out.fields.push(F('AdvA', out.advA, 6, 6), F('TargetA', addr(air, 12), 12, 6));
  } else if (t === 3) {
    out.fields.push(F('ScanA', addr(air, 6), 6, 6));
    out.advA = addr(air, 12);
    out.fields.push(F('AdvA', out.advA, 12, 6));
  } else if (t === 5) {
    out.fields.push(F('InitA', addr(air, 6), 6, 6));
    out.advA = addr(air, 12);
    out.fields.push(F('AdvA', out.advA, 12, 6), F('LLData', hex(air, 18, end), 18, end - 18));
  } else if (t === 7 || t === 8) {
    const dataStart = extHeader(air, out, ad);
    if (dataStart < end) data = parseAdData(air, dataStart, end, sync ? 'periodic' : 'adv', out, ad);
  }
  if (data) {
    out.fields.push(...data.fields);
    out.name = data.name;
    out.broadcastId = data.broadcastId;
    out.services = data.services;
  }
  out.title = ADV_TITLES[type] || type;
  return out;
}

export function decodeBis(air, n) {
  const h0 = air[4], len = air[5];
  const llid = h0 & 3;
  const fields = [F('Header', `0x${hex2(h0)} 0x${hex2(len)}`, 4, 2, [
    F('LLID', ['Unframed (end or complete)', 'Unframed (start or continuation)', 'Framed', 'BIG Control'][llid], 4, 1),
    F('CSSN', (h0 >> 2) & 7, 4, 1),
    F('CSTF', (h0 >> 5) & 1, 4, 1),
    F('Length', len, 5, 1),
  ])];
  let title = 'BIS PDU';
  if (llid === 3 || n === 0) {
    const op = air[6];
    title = op === 0 ? 'BIG_CHANNEL_MAP_IND' : op === 1 ? 'BIG_TERMINATE_IND' : `BIG Control 0x${hex2(op)}`;
    fields.push(F('Opcode', title, 6, 1), F('Control Data', hex(air, 7, 6 + len), 7, len - 1));
  } else if (len) {
    fields.push(F('Payload', `${len} bytes`, 6, len));
  } else title = 'BIS Null PDU';
  return { title, llid, len, fields };
}

export function linkFields(pkt, crcState, crcBytes = BLE_CRC.bits / 8) {
  const ch = rfToChannel(pkt.rf);
  return [
    F('Channel', pkt.noChannel ? 'Not in the export' : `${ch} (${2402 + 2 * pkt.rf} MHz)`, -1, 0),
    F('PHY', PHY[pkt.phy] || pkt.phy, -1, 0),
    pkt.rssi ? F('Signal', `${pkt.rssi.toFixed(1)} ${pkt.live ? 'dBFS' : 'dBm'}`, -1, 0) : F('Signal (raw)', `${pkt.sigA} / ${pkt.sigB}`, -1, 0),
    pkt.live ? F('Frequency offset', `${pkt.fo} kHz`, -1, 0) : F('Frequency offset (raw)', pkt.fo, -1, 0),
    F('Duration', `${(pkt.dur / 1e6).toFixed(3)} µs`, -1, 0),
    F('Access Address', `0x${pkt.aa.toString(16).toUpperCase().padStart(8, '0')}`, 0, 4),
    F('CRC', crcState === 'ok' ? 'Good' : crcState === 'bad' ? 'Bad' : 'Not received', pkt.air.length >= 6 + crcBytes ? 6 + pkt.air[5] : -1, crcBytes),
  ];
}
