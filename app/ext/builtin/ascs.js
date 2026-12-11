import { F, hex, hex2, u16, u24, parseCodecConfig } from '../../lib/ble.js';

const UUID_SINK_ASE = 0x2bc4;
const UUID_SOURCE_ASE = 0x2bc5;
const UUID_ASE_CONTROL_POINT = 0x2bc6;
const ATT_WRITE_REQUEST = 0x12;
const ATT_WRITE_COMMAND = 0x52;
const CODEC_ID_LC3 = 0x06;

const ASE_OPS = ['?', 'Config Codec', 'Config QoS', 'Enable', 'Receiver Start Ready', 'Disable', 'Receiver Stop Ready', 'Update Metadata', 'Release'];
const ASE_STATES = ['Idle', 'Codec Configured', 'QoS Configured', 'Enabling', 'Streaming', 'Disabling', 'Releasing'];
const ASE_CODEC_CONFIGURED_CODEC_OFFSET = 19;

function aseCodec(v, o, kids) {
  const codec = {};
  const codecId = v[o];
  const configLength = v[o + 5];
  kids.push(F('Codec ID', codecId === CODEC_ID_LC3 ? 'LC3' : `0x${hex2(codecId)}`, -1, 0));
  kids.push(F('Codec Specific Configuration', `${configLength} bytes`, -1, 0, parseCodecConfig(v, o + 6, o + 6 + configLength, codec).map(f => ({ ...f, off: -1, len: 0 }))));
  codec.codecName = codecId === CODEC_ID_LC3 ? 'LC3' : `Codec 0x${hex2(codecId)}`;
  return { codec, next: o + 6 + configLength };
}

function aseControlPoint(v, conn) {
  const op = v[0], count = v[1], kids = [];
  let p = 2;
  for (let i = 0; i < count && p < v.length; i++) {
    const id = v[p], ase = (conn.ases[id] ||= { id });
    const k = [];
    if (op === 1) {
      k.push(F('Target Latency', v[p + 1], -1, 0), F('Target PHY', v[p + 2], -1, 0));
      const r = aseCodec(v, p + 3, k);
      ase.codec = r.codec;
      p = r.next;
    } else if (op === 2) {
      Object.assign(ase, { cigId: v[p + 1], cisId: v[p + 2], sduIntervalUs: u24(v, p + 3), framed: !!v[p + 6], maxSdu: u16(v, p + 8) });
      k.push(F('CIG ID', v[p + 1], -1, 0), F('CIS ID', v[p + 2], -1, 0), F('SDU Interval', `${u24(v, p + 3)} µs`, -1, 0), F('Framing', v[p + 6] ? 'Framed' : 'Unframed', -1, 0),
        F('PHY', v[p + 7], -1, 0), F('Max SDU', u16(v, p + 8), -1, 0), F('Retransmissions', v[p + 10], -1, 0), F('Max Transport Latency', `${u16(v, p + 11)} ms`, -1, 0),
        F('Presentation Delay', `${u24(v, p + 13)} µs`, -1, 0));
      p += 16;
    } else if (op === 3 || op === 7) {
      const metadataLength = v[p + 1];
      k.push(F('Metadata', hex(v, p + 2, p + 2 + metadataLength), -1, 0));
      p += 2 + metadataLength;
    } else p += 1;
    kids.push(F(`ASE ${id}`, '', -1, 0, k));
  }
  return { title: `ASE Control Point: ${ASE_OPS[op] || op}`, fields: kids };
}

function aseState(v, conn, sink) {
  if (v.length < 2) return null;
  const id = v[0], state = v[1], ase = (conn.ases[id] ||= { id });
  ase.sink = sink;
  const kids = [F('ASE ID', id, -1, 0), F('State', ASE_STATES[state] || state, -1, 0)];
  if (state === 1 && v.length > 24) {
    kids.push(F('Framing', v[2], -1, 0), F('Preferred PHY', v[3], -1, 0), F('Preferred Retransmissions', v[4], -1, 0), F('Max Transport Latency', `${u16(v, 5)} ms`, -1, 0));
    ase.codec = aseCodec(v, ASE_CODEC_CONFIGURED_CODEC_OFFSET, kids).codec;
  } else if (state === 2 && v.length >= 17) {
    Object.assign(ase, { cigId: v[2], cisId: v[3], sduIntervalUs: u24(v, 4), framed: !!v[7], maxSdu: u16(v, 9) });
    kids.push(F('CIG ID', v[2], -1, 0), F('CIS ID', v[3], -1, 0), F('SDU Interval', `${u24(v, 4)} µs`, -1, 0), F('Max SDU', u16(v, 9), -1, 0));
  } else if (state >= 3 && state <= 5 && v.length >= 4) {
    Object.assign(ase, { cigId: v[2], cisId: v[3] });
    kids.push(F('CIG ID', v[2], -1, 0), F('CIS ID', v[3], -1, 0));
  }
  return { title: `${sink ? 'Sink' : 'Source'} ASE ${id}: ${ASE_STATES[state] || state}`, fields: kids };
}

export default {
  name: 'ASCS',
  about: 'Audio Stream Control Service: decodes ASE Control Point writes and ASE states over ATT and keeps the codec and QoS of each ASE for the CIS audio streams.',
  att({ opcode, uuid, value, conn }) {
    const written = opcode === ATT_WRITE_REQUEST || opcode === ATT_WRITE_COMMAND;
    if (uuid === UUID_ASE_CONTROL_POINT && written) return aseControlPoint(value, conn);
    if ((uuid === UUID_SINK_ASE || uuid === UUID_SOURCE_ASE) && !written) return aseState(value, conn, uuid === UUID_SINK_ASE);
    return null;
  },
};
