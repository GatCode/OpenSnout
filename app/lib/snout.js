const FORMAT = 'opensnout';
const VERSION = 1;
const COLUMNS = ['t', 'dur', 'rf', 'flags', 'sigA', 'sigB', 'aa', 'fo', 'phy', 'rssi'];
const GZIP = [0x1f, 0x8b];

const toB64 = u8 => {
  let s = '';
  for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode(...u8.subarray(i, i + 0x8000));
  return btoa(s);
};
const fromB64 = s => Uint8Array.from(atob(s), c => c.charCodeAt(0));
const keyHex = u8 => Array.from(u8, b => b.toString(16).padStart(2, '0')).join('');
const keyBytes = h => Uint8Array.from(h.match(/../g) || [], x => parseInt(x, 16));
const pipe = async (bytes, stream) => new Uint8Array(await new Response(new Blob([bytes]).stream().pipeThrough(stream)).arrayBuffer());

export const isSnout = u8 => u8[0] === GZIP[0] && u8[1] === GZIP[1];

export async function writeSnout({ packets, extensions = [], presets = [], keys = [] }) {
  const air = new Uint8Array(packets.reduce((n, p) => n + p.air.length, 0));
  let o = 0;
  const airLen = packets.map(p => { air.set(p.air, o); o += p.air.length; return p.air.length; });
  const doc = {
    format: FORMAT, version: VERSION, live: packets.some(p => p.live),
    packets: { ...Object.fromEntries(COLUMNS.map(k => [k, packets.map(p => p[k] ?? 0)])), airLen, air: toB64(air) },
    extensions: extensions.map(source => ({ source })),
    presets,
    keys: keys.map(k => ({ kind: k.kind, key: keyHex(k.key), note: k.note || '' })),
  };
  return pipe(new TextEncoder().encode(JSON.stringify(doc)), new CompressionStream('gzip'));
}

export async function readSnout(bytes) {
  let doc;
  try { doc = JSON.parse(new TextDecoder().decode(await pipe(bytes, new DecompressionStream('gzip')))); } catch { throw new Error('not an OpenSnout trace'); }
  if (doc?.format !== FORMAT) throw new Error('not an OpenSnout trace');
  if (doc.version > VERSION) throw new Error(`made by a newer OpenSnout (format ${doc.version}); update OpenSnout to open it`);
  const c = doc.packets, air = fromB64(c.air);
  let o = 0;
  const packets = c.airLen.map((n, index) => {
    const p = { index };
    for (const k of COLUMNS) p[k] = Number(c[k]?.[index]) || 0;
    p.air = air.slice(o, o += n);
    if (doc.live) p.live = true;
    return p;
  });
  return {
    packets,
    extensions: (doc.extensions || []).map(e => e.source).filter(s => typeof s === 'string'),
    presets: doc.presets || [],
    keys: (doc.keys || []).map(k => ({ kind: k.kind, key: keyBytes(k.key), note: k.note })),
  };
}
