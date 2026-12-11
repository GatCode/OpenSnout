import { rfToChannel } from './ble.js';

export const node = (name, value, off = -1, len = 0, kids) => ({ name, value: String(value ?? ''), off, len, kids });
export const noOffsets = fields => (fields || []).map(f => ({ ...f, off: -1, len: 0, kids: noOffsets(f.kids) }));
export const chOf = p => (p.noChannel ? '?' : rfToChannel(p.rf));
export const crcText = c => (c === 'ok' ? 'OK' : c === 'bad' ? 'CRC error' : c === 'short' ? 'Truncated' : '—');
export const fmtSpan = ps => (ps >= 1e12 ? `${(ps / 1e12).toFixed(2)} s` : ps >= 1e9 ? `${(ps / 1e9).toFixed(2)} ms` : `${(ps / 1e6).toFixed(1)} µs`);

export function fmtT(ps) {
  const ns = Math.round(ps / 1000);
  const f = String(ns % 1e9).padStart(9, '0');
  return `${Math.floor(ns / 1e9)}.${f.slice(0, 3)} ${f.slice(3, 6)} ${f.slice(6)}`;
}

export function pduNode(p, d, crc) {
  if (d?.fields && p.air.length > 5) return node(d.type || d.title || 'PDU', crcText(crc), 4, Math.min(p.air.length, 6 + p.air[5]) - 4, d.fields);
  return node('Raw PDU', `${Math.max(0, p.air.length - 4)} bytes`, 4, p.air.length - 4);
}

export function copiesNode(model, it) {
  return node('Retransmission Information', it.retries ? `${it.retries} retries (${it.good} of ${it.copies} copies with good CRC)` : `${it.copies ?? it.packets.length} copy`, -1, 0,
    it.packets.map((q, k) => node(`Copy ${k + 1}`, `+${fmtSpan(q.t - it.t)}, channel ${chOf(q)}, ${crcText(model.crc[q.index])}`)));
}

export function linkLayerPacketNode(model, it) {
  const p = it.primary, d = it.pdu || model.decoded[p.index];
  return d?.fields ? node('Link-Layer Packet', d.title, 4, 2 + (d.len ?? p.air[5]), d.fields) : null;
}
