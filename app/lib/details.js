import { linkFields, PHY, BLE_CRC } from './ble.js';
import { resolveCodec } from './audio.js';
import { chOf, fmtT, node, pduNode } from './format.js';

const PDU_PAYLOAD_OFFSET = 6;
const ENCRYPTED_STREAM_NOTE = 'This stream is encrypted. Add its key with Keys… to decode the audio.';

export const payloadOffset = ({ payload, primary }) => {
  const at = payload && primary && payload.buffer === primary.air.buffer ? payload.byteOffset - primary.air.byteOffset : -1;
  return at >= 0 && at + payload.length <= primary.air.length ? at : PDU_PAYLOAD_OFFSET;
};

function linkLayerNode(model, p) {
  const crcBytes = (model.links.get(p.aa)?.crc || BLE_CRC).bits / 8;
  return node('Link-Layer Information', `${PHY[p.phy] || p.phy} on channel ${chOf(p)}`, -1, 0, [node('Time', `${fmtT(p.t)} s`), ...linkFields(p, model.crc[p.index], crcBytes)]);
}

function audioNodes(it, stream, codecFor, silent) {
  const kids = [];
  let note = null;
  if (stream) {
    const d = stream.declared;
    if (d.sampleRate) {
      kids.push(node(`Codec from ${stream.declaredFrom || 'stream declaration'}: ${d.codecName || '?'}`, '', -1, 0, [
        node('Audio Channels', stream.location), node('Sampling Frequency', `${d.sampleRate / 1000} kHz`),
        node('Frame Duration', d.frameUs ? `${d.frameUs / 1000} ms` : '?'), node('Frame Size', d.octets ?? '?'), node('Blocks per SDU', d.blocks ?? 1),
      ]));
    }
    const cfg = codecFor(stream);
    kids.push(node('Decoded as', `${cfg.codec}, ${cfg.sampleRate / 1000} kHz, ${cfg.frameUs / 1000} ms, ${cfg.octets} bytes`, -1, 0, [node('Settings from', cfg.source), node('Why', cfg.reason)]));
    if (stream.encrypted) note = stream.encryptedNote || ENCRYPTED_STREAM_NOTE;
    else if (silent(stream)) note = `Decoded as ${cfg.codec} ${cfg.sampleRate / 1000} kHz, this stream is silent. The payload is probably not plain ${cfg.codec}: try other settings with Codec → Manual, or write an extension with Extensions….`;
    else if (!cfg.matches && d.sampleRate) {
      note = `The ${stream.declaredFrom || 'stream declaration'} declares ${d.codecName} ${d.frameUs / 1000} ms frames of ${d.octets} bytes, but this stream carries ${stream.observed.sduBytes}-byte SDUs every ${stream.observed.sduIntervalUs / 1000} ms. ` +
        `OpenSnout decodes it with the observed timing (${resolveCodec(stream, 'observed').codec} ${stream.observed.sduIntervalUs / 1000} ms). Change this with the Codec selector.`;
    }
  }
  const payloadAt = payloadOffset(it);
  if (it.payload) kids.push(node('Payload', `${it.payload.length} bytes`, payloadAt, it.payload.length));
  const inPacket = f => ({ ...f, off: f.off >= 0 ? f.off + payloadAt : -1, kids: f.kids?.map(inPacket) });
  if (it.payload && stream?.ext?.fields) kids.push(...stream.ext.fields(it.payload, stream, node).map(inPacket));
  return { kids, note };
}

export function itemDetails(model, it, p, { streams = [], codecFor = s => resolveCodec(s, 'auto'), silent = () => false } = {}) {
  const packet = p || it.primary;
  const own = model.details(it, p);
  const nodes = [linkLayerNode(model, packet), ...(own || [pduNode(packet, model.decoded[packet.index], model.crc[packet.index])])];
  if (p) return { nodes, note: null };
  const stream = streams.find(s => s.items.includes(it)), host = own?.find(n => n.audio);
  if (!stream && !host) return { nodes, note: null };
  const { kids, note } = audioNodes(it, stream, codecFor, silent);
  if (host) host.kids = [...(host.kids || []), ...kids];
  else nodes.push(node('ISOC SDU', stream.label, -1, 0, kids));
  return { nodes, note };
}
