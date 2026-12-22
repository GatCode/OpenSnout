import { F, addr, hex, hex2, u16, u24, u32, checkCrc, shiftFields } from '../../lib/ble.js';
import { aesKey, btE, ccmDecrypt, linkNonce } from '../../lib/crypto.js';
import { DATA_HEADER_AAD_MASK, INTERVAL_UNIT_US, NEW_EVENT_GAP_PS, aaHex, decodeLinkPacket, finishGroup, linkItems, linkTracking, nextDirection } from '../../lib/conn.js';

const SUPERVISION_TIMEOUT_UNIT_MS = 10;
const MISSED_ACL_PACKETS_TOLERATED = 8;
const LTK_HEX_DIGITS = 32;

const LL_ENC_REQ = 0x03;
const LL_ENC_RSP = 0x04;
const LL_START_ENC_REQ = 0x05;

const LLID_CONTINUATION = 1;
const LLID_START = 2;
const LLID_CONTROL = 3;

const L2CAP_BASIC_HEADER_LENGTH = 4;
const PDU_PAYLOAD_AIR_OFFSET = 6;
const LLCP_DATA_AIR_OFFSET = PDU_PAYLOAD_AIR_OFFSET + 1;
const L2CAP_PAYLOAD_AIR_OFFSET = PDU_PAYLOAD_AIR_OFFSET + L2CAP_BASIC_HEADER_LENGTH;

const ACL_HEADER_NAMES = ['?', 'Continuation / empty', 'Start of L2CAP', 'LL Control'];

const LL_OPS = ['LL_CONNECTION_UPDATE_IND', 'LL_CHANNEL_MAP_IND', 'LL_TERMINATE_IND', 'LL_ENC_REQ', 'LL_ENC_RSP', 'LL_START_ENC_REQ', 'LL_START_ENC_RSP',
  'LL_UNKNOWN_RSP', 'LL_FEATURE_REQ', 'LL_FEATURE_RSP', 'LL_PAUSE_ENC_REQ', 'LL_PAUSE_ENC_RSP', 'LL_VERSION_IND', 'LL_REJECT_IND', 'LL_PERIPHERAL_FEATURE_REQ',
  'LL_CONNECTION_PARAM_REQ', 'LL_CONNECTION_PARAM_RSP', 'LL_REJECT_EXT_IND', 'LL_PING_REQ', 'LL_PING_RSP', 'LL_LENGTH_REQ', 'LL_LENGTH_RSP', 'LL_PHY_REQ',
  'LL_PHY_RSP', 'LL_PHY_UPDATE_IND', 'LL_MIN_USED_CHANNELS_IND', 'LL_CTE_REQ', 'LL_CTE_RSP', 'LL_PERIODIC_SYNC_IND', 'LL_CLOCK_ACCURACY_REQ',
  'LL_CLOCK_ACCURACY_RSP', 'LL_CIS_REQ', 'LL_CIS_RSP', 'LL_CIS_IND', 'LL_CIS_TERMINATE_IND', 'LL_POWER_CONTROL_REQ', 'LL_POWER_CONTROL_RSP',
  'LL_POWER_CHANGE_IND', 'LL_SUBRATE_REQ', 'LL_SUBRATE_IND', 'LL_CHANNEL_REPORTING_IND', 'LL_CHANNEL_STATUS_IND'];
const llOpName = op => LL_OPS[op] || `LL control 0x${hex2(op)}`;

function llControl(b, conn) {
  const op = b[0], fields = [];
  const field = (n, v, off, len) => fields.push(F(n, v, off - 1, len));
  if (op === LL_ENC_REQ && b.length >= 23) {
    field('Rand', hex(b, 1, 9), 1, 8); field('EDIV', `0x${u16(b, 9).toString(16)}`, 9, 2); field('SKDm', hex(b, 11, 19), 11, 8); field('IVm', hex(b, 19, 23), 19, 4);
    conn.encReq = { skdm: b.slice(11, 19), ivm: b.slice(19, 23) };
  } else if (op === LL_ENC_RSP && b.length >= 13) {
    field('SKDp', hex(b, 1, 9), 1, 8); field('IVp', hex(b, 9, 13), 9, 4);
    conn.encRsp = { skdp: b.slice(1, 9), ivp: b.slice(9, 13) };
  } else if (op === 0x0c && b.length >= 6) {
    field('Version', b[1], 1, 1); field('Company', `0x${u16(b, 2).toString(16).padStart(4, '0')}`, 2, 2); field('Subversion', `0x${u16(b, 4).toString(16)}`, 4, 2);
  } else if ((op === 0x14 || op === 0x15) && b.length >= 9) {
    field('Max RX Octets', u16(b, 1), 1, 2); field('Max RX Time', `${u16(b, 3)} µs`, 3, 2); field('Max TX Octets', u16(b, 5), 5, 2); field('Max TX Time', `${u16(b, 7)} µs`, 7, 2);
  } else if ((op === 0x16 || op === 0x17) && b.length >= 3) {
    field('TX PHYs', b[1], 1, 1); field('RX PHYs', b[2], 2, 1);
  } else if (op === 0x18 && b.length >= 5) {
    field('PHY C to P', b[1], 1, 1); field('PHY P to C', b[2], 2, 1); field('Instant', u16(b, 3), 3, 2);
  } else if (op === 0x02 || op === 0x0d) {
    field('Error Code', `0x${hex2(b[1])}`, 1, 1);
  } else return null;
  return { title: llOpName(op), fields };
}

function parseLtk(text) {
  const digits = text.replace(/0x|[\s:,-]/gi, '');
  return new RegExp(`^[0-9a-f]{${LTK_HEX_DIGITS}}$`, 'i').test(digits) ? Uint8Array.from(digits.match(/../g), x => parseInt(x, 16)) : null;
}

function sessionKeys(conn, ltks) {
  const { skdm, ivm } = conn.encReq, { skdp, ivp } = conn.encRsp;
  const skd = new Uint8Array([...skdm, ...skdp]);
  conn.iv = new Uint8Array([...ivm, ...ivp]);
  const seen = new Set();
  const isFirstCopy = k => { const h = hex(k); if (seen.has(h)) return false; seen.add(h); return true; };
  return ltks.flatMap(k => [k, k.slice().reverse()]).filter(isFirstCopy).map(k => aesKey(Uint8Array.from(btE(k, skd)).reverse()));
}

function parseConnectInd(p) {
  const a = p.air, llData = 18;
  return {
    aa: u32(a, llData), crcInit: u24(a, llData + 4), intervalUs: u16(a, llData + 10) * INTERVAL_UNIT_US, latency: u16(a, llData + 12),
    timeoutMs: u16(a, llData + 14) * SUPERVISION_TIMEOUT_UNIT_MS, channelMap: hex(a, llData + 16, llData + 21), hop: a[llData + 21] & 31,
    central: addr(a, 6), peripheral: addr(a, 12), centralRandom: (a[4] >> 6) & 1, peripheralRandom: (a[4] >> 7) & 1, t: p.t,
  };
}

function decryptAcl(p, conn, dir, inf) {
  const a = p.air, len = a[5], data = a.subarray(6, 6 + len), aad = a[4] & DATA_HEADER_AAD_MASK;
  if (!conn.iv || !conn.keys) { inf.mic = null; return null; }
  const base = conn.ctr[dir] || 0;
  for (const w of conn.key ? [conn.key] : conn.keys) {
    for (let k = 0; k < MISSED_ACL_PACKETS_TOLERATED; k++) {
      const pt = ccmDecrypt(w, linkNonce(base + k, dir === 'C', conn.iv), aad, data);
      if (pt) { conn.key = w; conn.ctr[dir] = base + k + 1; inf.mic = 'ok'; return pt; }
    }
  }
  inf.mic = 'fail';
  return null;
}

function controlPdu(plain, p, conn, inf, api) {
  const op = plain[0];
  const result = api.dispatch('llcp', { opcode: op, data: plain.subarray(1), conn, dir: inf.dir, packet: p })?.result;
  const title = result ? result.title : llOpName(op);
  const fields = result ? shiftFields(result.fields || [], LLCP_DATA_AIR_OFFSET) : plain.length > 1 ? [F('Control Data', hex(plain, 1), LLCP_DATA_AIR_OFFSET, plain.length - 1)] : [];
  inf.result = { title, app: 'LLCP', fields: [F('Opcode', `${title} (0x${hex2(op)})`, PDU_PAYLOAD_AIR_OFFSET, 1), ...fields] };
  if (op === LL_ENC_REQ) conn.encrypting = false;
  if (op === LL_START_ENC_REQ) {
    conn.encrypting = true;
    conn.ctr = { C: 0, P: 0 };
    conn.keys = conn.encReq && conn.encRsp ? sessionKeys(conn, api.keys.ltk) : [];
    conn.key = null;
  }
}

function l2cap(cid, data, conn, dir, p, base, api) {
  const head = [F('Length', data.length, -1, 0), F('Channel ID', `0x${cid.toString(16).padStart(4, '0')}`, -1, 0)];
  const result = api.dispatch('l2cap', { cid, data, conn, dir, packet: p })?.result;
  const r = result ? { title: result.title, app: result.app || 'L2CAP', fields: shiftFields(result.fields || [], base) }
    : { title: `L2CAP (CID 0x${cid.toString(16)})`, app: 'L2CAP', fields: [F('Data', hex(data), -1, 0)] };
  return { ...r, fields: [F('L2CAP', `CID 0x${cid.toString(16).padStart(4, '0')}`, -1, 0, head), ...r.fields] };
}

function l2capFragment(plain, llid, conn, dir, inf, p, api) {
  if (llid === LLID_START && plain.length >= L2CAP_BASIC_HEADER_LENGTH) {
    conn.l2[dir] = { need: u16(plain, 0), cid: u16(plain, 2), parts: [plain.subarray(L2CAP_BASIC_HEADER_LENGTH)], got: plain.length - L2CAP_BASIC_HEADER_LENGTH };
  } else if (llid === LLID_CONTINUATION && conn.l2[dir]) {
    conn.l2[dir].parts.push(plain);
    conn.l2[dir].got += plain.length;
  }
  const pending = conn.l2[dir];
  if (pending && pending.got >= pending.need) {
    const data = new Uint8Array(pending.got);
    let o = 0;
    for (const part of pending.parts) { data.set(part, o); o += part.length; }
    conn.l2[dir] = null;
    inf.result = l2cap(pending.cid, data.subarray(0, pending.need), conn, dir, p, pending.parts.length === 1 ? L2CAP_PAYLOAD_AIR_OFFSET : null, api);
  } else inf.result = { title: llid === LLID_START ? 'L2CAP Start Fragment' : 'L2CAP Continuation Fragment', app: 'L2CAP', fields: [], fragment: true };
}

function aclPacket(p, conn, info, api) {
  const crcState = (api.state.model.crc[p.index] = checkCrc(p.air, conn.crcInit));
  const dir = nextDirection(conn, p, NEW_EVENT_GAP_PS);
  const inf = { conn, dir, crc: crcState };
  info.set(p.index, inf);
  if (crcState !== 'ok') return;
  const a = p.air, h = a[4], len = a[5];
  const llid = h & 3, sn = (h >> 3) & 1, ctePresent = (h >> 5) & 1;
  const payloadStart = 6 + (ctePresent ? 1 : 0);
  Object.assign(inf, { llid, len, nesn: (h >> 2) & 1, sn, md: (h >> 4) & 1 });
  inf.retrans = conn.sn[dir] === sn;
  conn.sn[dir] = sn;
  if (!len) return;
  let plain = a.subarray(payloadStart, 6 + len);
  if (conn.encrypting) {
    inf.encrypted = true;
    if (inf.retrans && conn.prevPlain[dir]) plain = conn.prevPlain[dir];
    else plain = decryptAcl(p, conn, dir, inf);
    if (!plain) return;
    conn.prevPlain[dir] = plain;
  } else if (inf.retrans) return Object.assign(inf, { plain, result: null });
  inf.plain = plain;
  if (inf.retrans) return;
  if (llid === LLID_CONTROL) controlPdu(plain, p, conn, inf, api);
  else l2capFragment(plain, llid, conn, dir, inf, p, api);
}

function aclPacketItem(p, ci, st, base, group, api) {
  if (ci.crc !== 'ok') { (st.group ? api.add(st.group, p) : group('aclbad', 'LE Packets with errors')); return; }
  if (ci.retrans && ci.len && st.last?.[ci.dir]) { api.add(st.last[ci.dir], p); st.last[ci.dir].retries = (st.last[ci.dir].retries || 0) + 1; return; }
  if (ci.result) {
    st.group = null;
    st.pend ||= {}; st.last ||= {};
    if (ci.result.fragment) {
      if (ci.llid === LLID_START) st.pend[ci.dir] = api.item(p, { ...base, cat: 'conn', title: 'L2CAP (incomplete)', app: 'L2CAP' });
      else if (st.pend[ci.dir]) api.add(st.pend[ci.dir], p);
      st.last[ci.dir] = st.pend[ci.dir];
      return;
    }
    let it = ci.llid !== LLID_CONTROL && st.pend[ci.dir];
    if (it) { api.add(it, p); st.pend[ci.dir] = null; } else it = api.item(p, { ...base, cat: 'conn' });
    Object.assign(it, { title: ci.result.title, app: ci.result.app, primary: p, payload: ci.plain || null });
    st.last[ci.dir] = it;
    return;
  }
  if (ci.encrypted && !ci.plain) group('enc', 'Encrypted LE Packets');
  else group('empty', ci.len ? 'LE Data Packets' : 'Empty LE Packets');
}

function aclHeader(h, len) {
  return [F('LLID', ACL_HEADER_NAMES[h & 3], 4, 1), F('NESN', (h >> 2) & 1, 4, 1), F('SN', (h >> 3) & 1, 4, 1), F('MD', (h >> 4) & 1, 4, 1), F('Length', len, 5, 1)];
}

export default {
  name: 'Connection',
  about: 'LE connections from CONNECT_IND: ACL, decryption from LTKs, LL control (LLCP) and L2CAP reassembly, and the connection timing lanes. LLCP PDUs and complete L2CAP PDUs are offered to every extension\'s llcp() and l2cap().',
  keys: [{
    kind: 'ltk', label: 'Long-term keys (LTK)', placeholder: 'e.g. 00112233445566778899AABBCCDDEEFF', parse: parseLtk,
    status: model => {
      const encrypted = (model.conns || []).filter(c => c.encReq || c.keys);
      return encrypted.length ? `${encrypted.filter(c => c.key).length} of ${encrypted.length} encrypted connection${encrypted.length === 1 ? '' : 's'} decrypted` : null;
    },
    about: 'LE long-term keys used to decrypt connections and their CIS. One key per line, 32 hex digits; spaces, colons and a 0x prefix are ignored. Both byte orders are tried, and the MIC of the first encrypted packet picks the key that fits.',
  }],
  llcp({ opcode, data, conn }) {
    return llControl(Uint8Array.of(opcode, ...data), conn);
  },
  discover(model, api) {
    const conns = (model.conns = []), byAa = new Map(), info = new Map();
    Object.assign(api.state, { model, info, linkState: new Map() });
    for (const p of model.packets) {
      const d = model.decoded[p.index];
      if (!d || (d.type !== 'CONNECT_IND' && d.type !== 'AUX_CONNECT_REQ') || model.crc[p.index] !== 'ok') continue;
      const c = parseConnectInd(p);
      if (byAa.has(c.aa)) continue;
      Object.assign(c, { id: conns.length, handles: {}, ases: {}, ...linkTracking(), l2: {} });
      conns.push(c);
      byAa.set(c.aa, c);
    }
    for (const p of model.packets) {
      const conn = byAa.get(p.aa);
      if (conn && p.t >= conn.t) aclPacket(p, conn, info, api);
    }
    for (const c of conns) for (const d of [api.device(c.central, c.centralRandom), api.device(c.peripheral, c.peripheralRandom)]) if (d) d.listed = true;
    for (const c of conns) api.link({ aa: c.aa, crcInit: c.crcInit, conn: c, intervalUs: c.intervalUs });
  },
  released(link, model) {
    model.conns = model.conns.filter(c => c.aa !== link.aa);
  },
  packet(p, link, api) {
    const ci = api.state.info.get(p.index);
    if (!ci) return null;
    if (ci.crc === 'ok') decodeLinkPacket(p, ci, ci.conn, aclHeader(p.air[4], p.air[5]), p.air[5] ? 'Data PDU' : 'Empty PDU', api);
    const { st, base, group } = linkItems(p, ci, ci.conn, ci.conn, api);
    aclPacketItem(p, ci, st, base, group, api);
  },
  finish(model) {
    for (const it of model.items) {
      if (!it.conn || it.cis || !it.kind) continue;
      finishGroup(it);
      if (it.kind === 'enc') it.status = 'Encrypted';
      if (it.kind === 'aclbad') it.status = 'CRC error';
    }
  },
  lanes(model) {
    const label = a => model.devices.get(a)?.label || a;
    return model.conns.map(c => ({ label: `${label(c.central)} ↔ ${label(c.peripheral)}`, sub: `Connection 0x${aaHex(c.aa)}`, group: `connection:${c.aa}`, test: it => it.conn === c && !it.cis }));
  },
};
