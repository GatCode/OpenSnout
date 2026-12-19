export const TEMPLATE = `// An extension can decode vendor audio on an existing stream, or add a whole protocol.
// Every member except name is optional. Delete what you do not need.
// The built-in extensions (Advertising, BIG, Connection, CIS, GATT, SMP, ASCS) use the same hooks: open them in the list for working code.
// Hooks get api: F(name, value, offset, length, children), hex, u16, u24, u32, addr, rfToChannel, channelToRf,
// link(spec, { replace }), unlink(aa), crc(packet, link), device(address, random), item(packet, props), add(item, packet), decoded(packet, { title, fields }),
// plain(packet, bytes), label(address), keys (keys[kind] is a list of Uint8Array), crypto { aesKey, ccmDecrypt, cmac, linkNonce, ivForAccessAddress },
// dispatch(hook, args), and state: an empty object for this trace. Keep trace data in api.state, not in variables outside the hooks.
// Your hooks run before the built-in ones. Every ad, advPdu, llcp, l2cap and att hook sees every PDU, also one that an earlier
// extension decoded: return null or undefined to only look at it. The first result is shown; later results are ignored.
export default {
  name: 'My extension',
  about: 'What it matches and what it does.',

  // Keys the user enters with Keys…: one text box per kind, one key per line. parse returns the key as a Uint8Array, or null if the line is not valid.
  // The parsed keys arrive as api.keys[kind]; values that are not a Uint8Array are dropped. Built-in kinds: 'ltk' (Connection) and 'broadcastCode' (BIG).
  // A built-in kind cannot be declared again, and of two extensions with the same kind the first wins: the other gets an error in the Extensions dialog.
  // status returns a short text for the status bar, e.g. how many links the keys decrypted, or null.
  keys: [{ kind: 'myKey', label: 'My keys', placeholder: '32 hex digits', about: 'Shown above the text box.',
    parse: text => (/^[0-9a-f]{32}$/i.test(text) ? Uint8Array.from(text.match(/../g), x => parseInt(x, 16)) : null),
    status: model => null }],

  // Keys found in the trace itself, after a first decode. The trace is decoded again with them. Each: { kind, key: Uint8Array, note }.
  deriveKeys: async model => [],

  // A PDU on the advertising access address, before the built-in decoding. type: the 4-bit PDU type. Field offsets are within air.
  // Return { title, fields, advA } to decode it, or null to leave it to the next extension.
  advPdu: ({ type, air, packet }, api) => null,

  // An AD structure in advertising, periodic advertising or ACAD (where: 'adv', 'periodic', 'acad').
  // data has no length or type byte; field offsets are within data. info is kept in model.ads for discover().
  ad: ({ type, data, where, adv }, api) => null,

  // Inside a connection. Field offsets are within data (llcp: after the opcode; att: within value).
  llcp: ({ opcode, data, conn, dir }, api) => null,
  l2cap: ({ cid, data, conn, dir }, api) => null,
  att: ({ opcode, handle, uuid, value, conn, dir }, api) => null,

  // Once per trace, after the built-in protocols: model.ads, model.conns, model.cisList, model.bigs, model.devices are ready.
  // Claim your access addresses. crc and whitening are optional and default to Bluetooth LE.
  // whitening: 'channel', 'none' or a 7-bit LFSR seed. Live capture follows every link you claim.
  // A claim on an access address another extension owns fails, unless you pass { replace: true }: then you get its packets
  // and the Extensions dialog shows a warning. api.link() only works here: in any other hook it returns null and records an error.
  // api.unlink(aa) drops a link you own, here or in released().
  discover(model, api) {
    // api.link({ aa: 0x12345678, crcInit: 0xabcd, crc: { poly: 0x1021, bits: 16 }, whitening: 0x2a, label: 'My link', intervalUs: 10000 });
  },

  // After every discover(), once for each link that an extension took over with { replace: true }, in every extension.
  // link is the old link (link.ext is its old owner). Drop the state that belongs to it, e.g. a connection and its CIS.
  released(link, model, api) {},

  // One packet on an access address you claimed, in time order. p.air: access address, header, payload, CRC.
  // Return one list item, or null to leave the packet as unknown, or make items yourself with api.item and api.add.
  packet: (p, link, api) => ({ title: 'My PDU', sub: \`\${p.air[5]} bytes\`, fields: [api.F('Length', p.air[5], 5, 1)], payload: p.air.subarray(6, 6 + p.air[5]) }),

  finish(model, api) {},

  // The Details pane for one of your items. p is the selected packet, or null when the item row is selected.
  // OpenSnout always shows the Link-Layer Information first. Return the nodes that follow it (offsets within p.air),
  // or null to show the decoded fields of the packet. For an item in an audio stream, OpenSnout adds the audio decoding
  // nodes to the node you mark with audio: true, or to a new node.
  details: (item, p, api) => null,

  // Audio streams made from your items. The rest is filled in from the payloads.
  streams: (model, api) => [],
  // Rows in the Timing view. Rows with the same group are shown together.
  lanes: model => [],

  // Take over an audio stream. s.observed = { sduBytes, sduIntervalUs };
  // s.big.base.subgroups[].codecId / codecName for BIS, s.cis for CIS.
  match: s => s.observed.sduBytes === 24 && s.observed.sduIntervalUs === 5000,

  // Decoder settings. codec: 'LC3', 'LC3plus' or 'LC3plus HR'; octets: frame size after frame().
  // For another codec, give any codec name and add decode(frames, cfg) to the extension:
  // frames is one Uint8Array per frame (null when lost); return { pcm: Float32Array mono -1..1, bad: concealed count }.
  // codec() can also return decode, to pick the decoder per stream (decode: undefined uses the built-in LC3 decoder).
  codec: () => ({ codec: 'LC3plus', sampleRate: 16000, frameUs: 5000, octets: 20, reason: 'Why these settings.' }),

  // The codec frame inside one SDU (Uint8Array). Bytes outside it are skipped.
  frame: sdu => sdu.subarray(0, 20),

  // Extra rows in Details under each SDU, offsets within the SDU.
  fields: (sdu, s, F) => [F('Trailer', [...sdu.subarray(20)].map(b => b.toString(16).padStart(2, '0')).join(' '), 20, 4)],
};
`;

export async function loadExtension(source) {
  const loaded = await import(`data:text/javascript;charset=utf-8,${encodeURIComponent(source)}`);
  const extension = loaded.default;
  if (!extension || typeof extension !== 'object' || typeof extension.name !== 'string' || !extension.name) throw new Error('The file must end with export default { name: \'…\', … }');
  return guardHooks(extension);
}

const FALLBACK_HOOKS = {
  match: () => false, codec: () => undefined, frame: sdu => sdu, fields: () => [],
  ad: () => null, advPdu: () => null, llcp: () => null, l2cap: () => null, att: () => null,
  discover: () => undefined, released: () => undefined, packet: () => null, finish: () => undefined, details: () => null, streams: () => [], lanes: () => [],
  deriveKeys: async () => [],
};
const MAX_RECORDED_ERRORS = 5;

function guardHooks(extension) {
  const guarded = { ...extension, errors: [] };
  const guard = (name, hook, fallback) => (...args) => {
    try { return hook(...args); } catch (e) {
      const message = `${name}(): ${e.message}`;
      if (guarded.errors.length < MAX_RECORDED_ERRORS && !guarded.errors.includes(message)) guarded.errors.push(message);
      return fallback(...args);
    }
  };
  for (const hook of Object.keys(FALLBACK_HOOKS)) if (typeof extension[hook] === 'function') guarded[hook] = guard(hook, extension[hook], FALLBACK_HOOKS[hook]);
  if (Array.isArray(extension.keys)) guarded.keys = extension.keys.map(k => (typeof k?.parse === 'function' ? { ...k, parse: guard('keys.parse', k.parse, () => null) } : k));
  return guarded;
}
