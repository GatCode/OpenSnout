import { F, hex, hex2, u16, shiftFields } from '../../lib/ble.js';

const CID_ATT = 0x0004;
const CID_SIGNALING = 0x0005;
const SIGNALING_HEADER_LENGTH = 4;

const UUID_CHARACTERISTIC = 0x2803;
const UUID_DEVICE_NAME = 0x2a00;
const UUID_BATTERY_LEVEL = 0x2a19;

const ATT_OPS = {
  0x01: 'Error Response', 0x02: 'Exchange MTU Request', 0x03: 'Exchange MTU Response', 0x04: 'Find Information Request', 0x05: 'Find Information Response',
  0x06: 'Find By Type Value Request', 0x07: 'Find By Type Value Response', 0x08: 'Read By Type Request', 0x09: 'Read By Type Response', 0x0a: 'Read Request',
  0x0b: 'Read Response', 0x0c: 'Read Blob Request', 0x0d: 'Read Blob Response', 0x0e: 'Read Multiple Request', 0x0f: 'Read Multiple Response',
  0x10: 'Read By Group Type Request', 0x11: 'Read By Group Type Response', 0x12: 'Write Request', 0x13: 'Write Response', 0x16: 'Prepare Write Request',
  0x17: 'Prepare Write Response', 0x18: 'Execute Write Request', 0x19: 'Execute Write Response', 0x1b: 'Notification', 0x1d: 'Indication',
  0x1e: 'Confirmation', 0x20: 'Read Multiple Variable Request', 0x21: 'Read Multiple Variable Response', 0x23: 'Multiple Handle Value Notification',
  0x52: 'Write Command', 0xd2: 'Signed Write Command',
};

const ATT_OPS_SENT_TO_PEER_SERVER = new Set([0x02, 0x04, 0x06, 0x08, 0x0a, 0x0c, 0x0e, 0x10, 0x12, 0x16, 0x18, 0x1e, 0x20, 0x52, 0xd2]);

const SIG_OPS = { 1: 'Command Reject', 6: 'Disconnection Request', 7: 'Disconnection Response', 0x12: 'Connection Parameter Update Request',
  0x13: 'Connection Parameter Update Response', 0x14: 'LE Credit Based Connection Request', 0x15: 'LE Credit Based Connection Response',
  0x16: 'Flow Control Credit', 0x17: 'Credit Based Connection Request', 0x18: 'Credit Based Connection Response' };

const UUID16 = {
  0x1800: 'GAP', 0x1801: 'GATT', 0x180a: 'Device Information', 0x180f: 'Battery', 0x1844: 'Volume Control', 0x1845: 'Volume Offset Control',
  0x1846: 'Coordinated Set Identification', 0x1848: 'Media Control', 0x1849: 'Generic Media Control', 0x184b: 'Telephone Bearer',
  0x184c: 'Generic Telephone Bearer', 0x184d: 'Microphone Control', 0x184e: 'Audio Stream Control', 0x184f: 'Broadcast Audio Scan',
  0x1850: 'Published Audio Capabilities', 0x1853: 'Common Audio', 0x1854: 'Hearing Access', 0x1855: 'Telephony and Media Audio',
  0x2800: 'Primary Service', 0x2801: 'Secondary Service', 0x2802: 'Include', 0x2803: 'Characteristic', 0x2902: 'Client Characteristic Configuration',
  0x2a00: 'Device Name', 0x2a01: 'Appearance', 0x2a04: 'Peripheral Preferred Connection Parameters', 0x2a05: 'Service Changed', 0x2a19: 'Battery Level',
  0x2a24: 'Model Number', 0x2a26: 'Firmware Revision', 0x2a29: 'Manufacturer Name', 0x2aa6: 'Central Address Resolution', 0x2b29: 'Client Supported Features',
  0x2b2a: 'Database Hash', 0x2b3a: 'Server Supported Features', 0x2b7d: 'Volume State', 0x2b7e: 'Volume Control Point', 0x2b7f: 'Volume Flags',
  0x2b84: 'Set Identity Resolving Key', 0x2b85: 'Coordinated Set Size', 0x2b86: 'Set Member Lock', 0x2b87: 'Set Member Rank',
  0x2bc4: 'Sink ASE', 0x2bc5: 'Source ASE', 0x2bc6: 'ASE Control Point', 0x2bc9: 'Sink PAC', 0x2bca: 'Sink Audio Locations', 0x2bcb: 'Source PAC',
  0x2bcc: 'Source Audio Locations', 0x2bcd: 'Available Audio Contexts', 0x2bce: 'Supported Audio Contexts',
};
const uuidName = u => (typeof u === 'number' ? UUID16[u] || `0x${u.toString(16).toUpperCase().padStart(4, '0')}` : u);
const readUuid = (b, o, n) => (n === 2 ? u16(b, o) : Array.from(b.subarray(o, o + n)).reverse().map(hex2).join(''));

function attValue(uuid, v) {
  if (uuid === UUID_DEVICE_NAME) return { title: `Device Name: "${new TextDecoder().decode(v)}"`, fields: [] };
  if (uuid === UUID_BATTERY_LEVEL && v.length) return { title: `Battery Level: ${v[0]}%`, fields: [] };
  return null;
}

function characteristicDeclarations(b, handles, kids) {
  const len = b[1];
  for (let p = 2; len && p + len <= b.length; p += len) {
    const h = u16(b, p);
    if (len === 7 || len === 21) {
      const valueHandle = u16(b, p + 3), uuid = readUuid(b, p + 5, len - 5);
      handles.set(valueHandle, uuid);
      kids.push(F(`Characteristic 0x${h.toString(16)}`, `${uuidName(uuid)}, value handle 0x${valueHandle.toString(16)}, properties 0x${hex2(b[p + 2])}`, -1, 0));
    } else kids.push(F(`Handle 0x${h.toString(16)}`, hex(b, p + 2, p + len), -1, 0));
  }
}

function att(b, conn, dir, p, api) {
  const op = b[0], name = ATT_OPS[op] || `ATT opcode 0x${hex2(op)}`;
  const server = ATT_OPS_SENT_TO_PEER_SERVER.has(op) ? (dir === 'C' ? 'P' : 'C') : dir;
  const handles = (conn.handles[server] ||= new Map());
  const kids = [F('Opcode', `${name} (0x${hex2(op)})`, -1, 0)];
  let title = name;
  const handle = b.length >= 3 ? u16(b, 1) : 0;
  const handleName = h => {
    const u = handles.get(h), number = `0x${h.toString(16).padStart(4, '0')}`;
    return u !== undefined ? `${uuidName(u)} (${number})` : number;
  };
  const addValueDecoding = (h, value) => {
    const uuid = handles.get(h);
    const custom = api.dispatch('att', { opcode: op, handle: h, uuid, value, conn, dir, packet: p })?.result;
    const special = custom ? { ...custom, fields: shiftFields(custom.fields || [], value.byteOffset - b.byteOffset) } : attValue(uuid, value);
    if (special) { title = `${name}: ${special.title}`; kids.push(...(special.fields || [])); }
  };
  if ([0x0a, 0x0c, 0x12, 0x16, 0x1b, 0x1d, 0x52].includes(op)) {
    kids.push(F('Handle', handleName(handle), -1, 0));
    const v = b.subarray(op === 0x16 ? 5 : 3);
    kids.push(F('Value', `${v.length} bytes: ${hex(v)}`, -1, 0));
    if (op === 0x0a || op === 0x0c) conn.lastRead = { ...conn.lastRead, [server]: handle };
    title = `${name} (${handleName(handle)})`;
    addValueDecoding(handle, v);
  } else if (op === 0x0b || op === 0x0d) {
    const v = b.subarray(1);
    kids.push(F('Value', `${v.length} bytes: ${hex(v)}`, -1, 0));
    const readHandle = conn.lastRead?.[server];
    if (readHandle !== undefined) addValueDecoding(readHandle, v);
  } else if (op === 0x09 && b.length >= 2) {
    characteristicDeclarations(b, handles, kids);
  } else if (op === 0x11 && b.length >= 2) {
    const len = b[1];
    for (let p = 2; len && p + len <= b.length; p += len) {
      const uuid = readUuid(b, p + 4, len - 4);
      kids.push(F(`Service 0x${u16(b, p).toString(16)}-0x${u16(b, p + 2).toString(16)}`, uuidName(uuid), -1, 0));
    }
  } else if (op === 0x05 && b.length >= 2) {
    const uuidLength = b[1] === 1 ? 2 : 16;
    for (let p = 2; p + 2 + uuidLength <= b.length; p += 2 + uuidLength) {
      const h = u16(b, p), uuid = readUuid(b, p + 2, uuidLength);
      if (!handles.has(h) && uuid !== UUID_CHARACTERISTIC) handles.set(h, uuid);
      kids.push(F(`Handle 0x${h.toString(16)}`, uuidName(uuid), -1, 0));
    }
  } else if ((op === 0x02 || op === 0x03) && b.length >= 3) {
    kids.push(F(op === 0x02 ? 'Client Rx MTU' : 'Server Rx MTU', u16(b, 1), -1, 0));
  } else if (op === 0x01 && b.length >= 5) {
    kids.push(F('Request Opcode', ATT_OPS[b[1]] || b[1], -1, 0), F('Handle', handleName(u16(b, 2)), -1, 0), F('Error Code', `0x${hex2(b[4])}`, -1, 0));
  } else if ((op === 0x08 || op === 0x10 || op === 0x04 || op === 0x06) && b.length >= 5) {
    kids.push(F('Handle Range', `0x${u16(b, 1).toString(16)}-0x${u16(b, 3).toString(16)}`, -1, 0));
    if (b.length >= 7 && op !== 0x04) kids.push(F('Type', uuidName(readUuid(b, 5, op === 0x06 ? 2 : b.length - 5)), -1, 0));
  } else if (b.length > 1) kids.push(F('Parameters', hex(b, 1), -1, 0));
  return { title: `ATT ${title}`, app: 'ATT', fields: kids };
}

function signaling(data) {
  const name = SIG_OPS[data[0]] || `Signaling code 0x${hex2(data[0])}`;
  return { title: `L2CAP ${name}`, app: 'L2CAP', fields: [F('Code', name, -1, 0), F('Identifier', data[1], -1, 0), F('Data', hex(data, SIGNALING_HEADER_LENGTH), -1, 0)] };
}

export default {
  name: 'GATT',
  about: 'ATT over L2CAP channel 0x0004, with the handle-to-UUID map learned from characteristic discovery, and the L2CAP signaling channel 0x0005. Attribute values are offered to every extension\'s att().',
  l2cap({ cid, data, conn, dir, packet }, api) {
    if (cid === CID_ATT && data.length) return att(data, conn, dir, packet, api);
    if (cid === CID_SIGNALING && data.length >= SIGNALING_HEADER_LENGTH) return signaling(data);
    return null;
  },
};
