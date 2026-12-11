import { locationText, mostCommon } from './ble.js';
import extensions from '../ext/index.js';

const LC3_DURATIONS = [7500, 10000];
const LC3PLUS_DURATIONS = [2500, 5000, 7500, 10000];
const HR_ONLY_SAMPLE_RATE = 96000;
const LC3_MAX_FRAME_BYTES = 400;
const ASSUMED_SAMPLE_RATE = 16000;
const DEFAULT_FRAME_US = 10000;
const MAX_GAP_FRAMES = 1e6;
const LC3_MIN_FRAME_BYTES = 20;
const PADDING_SAME_SHARE = 0.95;

const ms = us => `${us / 1000} ms`;
const codecName = (frameUs, hr) => (hr ? 'LC3plus HR' : LC3_DURATIONS.includes(frameUs) ? 'LC3' : 'LC3plus');

export function resolveCodec(stream, choice = 'auto', manual = null) {
  if (choice === 'manual' && manual) {
    const { sampleRate, frameUs, hr, off = 0, len } = manual;
    const frameLength = len || stream.observed.sduBytes - off;
    const frame = off || frameLength !== stream.observed.sduBytes ? sdu => sdu.subarray(off, off + frameLength) : null;
    return { codec: codecName(frameUs, hr), sampleRate, frameUs, octets: frameLength, hr: !!hr, source: 'manual', reason: `Set by hand: bytes ${off}–${off + frameLength - 1} of each SDU.`, frame };
  }
  const x = stream.ext;
  if (choice === 'auto' && x?.codec) return { hr: false, ...x.codec(stream), source: x.name, frame: x.frame, decode: x.decode, matches: true };
  const c = pickCodec(stream, choice);
  if (choice === 'auto' && (c.sampleRate === HR_ONLY_SAMPLE_RATE || c.octets > LC3_MAX_FRAME_BYTES)) {
    const why = c.sampleRate === HR_ONLY_SAMPLE_RATE ? '96 kHz' : `${c.octets}-byte frames`;
    return { ...c, codec: 'LC3plus HR', hr: true, reason: `${c.reason} ${why} need LC3plus High-Resolution.` };
  }
  return c;
}

export function streamKind(s) {
  return `${s.codecLabel ?? s.declared?.codecName ?? 'unknown codec'}, ${s.observed.sduBytes}-byte SDUs every ${s.observed.sduIntervalUs / 1000} ms`;
}

export function presetExtension(p) {
  return {
    name: `preset "${p.name}"`,
    preset: p,
    match: s => streamKind(s) === p.kind,
    codec: () => ({ codec: codecName(p.frameUs, p.hr), sampleRate: p.sampleRate, frameUs: p.frameUs, octets: p.len, hr: !!p.hr, reason: `Saved preset for ${p.kind}: bytes ${p.off}–${p.off + p.len - 1} of each SDU.` }),
    frame: sdu => sdu.subarray(p.off, p.off + p.len),
  };
}

// LC3 writes its side info at the end of a frame, so the last bytes of real frames change from frame to frame.
// Trailing bytes that stay the same while the rest of the SDU changes are padding or a vendor tag: leave them out.
export function paddedTail(stream) {
  const sdus = stream.items.map(it => it.payload).filter(p => p?.length === stream.observed.sduBytes);
  const pairs = sdus.slice(1).map((p, i) => [sdus[i], p]).filter(([a, b]) => a.some((x, k) => x !== b[k]));
  if (pairs.length < 10) return 0;
  let n = stream.observed.sduBytes;
  while (n > LC3_MIN_FRAME_BYTES && pairs.filter(([a, b]) => a[n - 1] === b[n - 1]).length >= pairs.length * PADDING_SAME_SHARE) n--;
  return stream.observed.sduBytes - n;
}
function pickCodec(stream, choice) {
  const d = stream.declared, o = stream.observed;
  const traffic = `the stream carries ${o.sduBytes}-byte SDUs every ${ms(o.sduIntervalUs)}`;
  const from = stream.declaredFrom || 'stream declaration';
  const base = d.sampleRate && d.frameUs ? `${from} declares ${d.codecName || 'LC3'} ${d.sampleRate / 1000} kHz, ${ms(d.frameUs)}, ${d.octets} bytes` : '';
  const declaredOk = d.sampleRate && d.frameUs && d.octets && d.octets * (d.blocks || 1) === o.sduBytes && d.frameUs * (d.blocks || 1) === o.sduIntervalUs;
  const useDeclared = choice === 'declared' || (choice === 'auto' && declaredOk);
  if (useDeclared && base) {
    const reason = declaredOk ? `${base}, matching the traffic.` : `${base}, but ${traffic}: expect concealed frames.`;
    return { codec: d.codecName || 'LC3', sampleRate: d.sampleRate, frameUs: d.frameUs, octets: d.octets || o.sduBytes, hr: false, source: from, reason, matches: !!declaredOk };
  }
  const frameUs = LC3PLUS_DURATIONS.includes(o.sduIntervalUs) ? o.sduIntervalUs : d.frameUs || DEFAULT_FRAME_US;
  const rate = d.sampleRate ? `sample rate ${d.sampleRate / 1000} kHz from the ${from}` : `no ${from}, so 16 kHz is assumed`;
  const lead = choice === 'auto' ? (base ? `${base}, but ${traffic}.` : `No codec settings in a ${from}; ${traffic}.`) : `${traffic[0].toUpperCase()}${traffic.slice(1)}.`;
  const pad = choice === 'auto' ? paddedTail(stream) : 0, octets = o.sduBytes - pad;
  return {
    codec: codecName(frameUs, false),
    sampleRate: d.sampleRate || ASSUMED_SAMPLE_RATE,
    frameUs,
    octets,
    hr: false,
    source: 'traffic',
    reason: `${lead} Frame timing from the traffic, ${rate}.${pad ? ` The last ${pad} bytes of each SDU barely change, so the frame is bytes 0–${octets - 1}.` : ''}`,
    matches: !!declaredOk,
    ...(pad ? { frame: sdu => sdu.subarray(0, octets) } : {}),
  };
}

const withDefaults = s => ({
  ...s,
  observed: s.observed || { sduBytes: mostCommon(s.items.filter(it => it.payload).map(it => it.payload.length)), sduIntervalUs: s.intervalUs },
  isoIntervalUs: s.isoIntervalUs ?? s.intervalUs,
  declared: s.declared || {},
  allocation: s.allocation || 0,
  location: s.location ?? locationText(s.allocation),
  encrypted: s.encrypted ?? (s.items.some(it => it.cipher) && !s.items.some(it => it.payload)),
});

export function audioStreams(model, extra = [], builtins = extensions) {
  const out = [];
  for (const { ext, stream } of model.streams) {
    if (!stream.items?.length) continue;
    const s = withDefaults(stream);
    s.ext = [...extra, ...builtins].find(x => x.match?.(s, model)) || (ext.codec ? ext : undefined);
    out.push(s);
  }
  return out;
}

export function streamFrames(stream, raw = false) {
  const iso = stream.isoIntervalUs * 1e6;
  const t0 = stream.items[0].t;
  const frames = [];
  if (!(iso > 0)) return { t0, frames };
  for (const it of stream.items) {
    const k = Math.round((it.t - t0) / iso);
    if (k - frames.length > MAX_GAP_FRAMES) continue;
    while (frames.length < k) frames.push(null);
    if (frames.length === k) frames.push(it.payload && it.status === 'OK' ? it.payload : raw && it.cipher ? it.cipher : null);
  }
  return { t0, frames };
}

export function wav(channels, sampleRate) {
  const n = Math.max(...channels.map(c => c.length)), ch = channels.length;
  const buf = new ArrayBuffer(44 + n * ch * 2), v = new DataView(buf);
  const s = (o, t) => [...t].forEach((c, i) => v.setUint8(o + i, c.charCodeAt(0)));
  s(0, 'RIFF'); v.setUint32(4, 36 + n * ch * 2, true); s(8, 'WAVEfmt '); v.setUint32(16, 16, true);
  v.setUint16(20, 1, true); v.setUint16(22, ch, true); v.setUint32(24, sampleRate, true);
  v.setUint32(28, sampleRate * ch * 2, true); v.setUint16(32, ch * 2, true); v.setUint16(34, 16, true);
  s(36, 'data'); v.setUint32(40, n * ch * 2, true);
  for (let i = 0; i < n; i++) for (let c = 0; c < ch; c++) {
    const x = Math.max(-1, Math.min(1, channels[c][i] || 0));
    v.setInt16(44 + (i * ch + c) * 2, x * 32767, true);
  }
  return buf;
}

// liblc3 .lc3 file: 18-byte header, then each frame as a 16-bit length and its bytes; a lost frame is written with length 0
export function lc3File(frames, { sampleRate, frameUs, octets }, frameSamples) {
  const body = frames.reduce((n, f) => n + 2 + (f ? f.length : 0), 0);
  const buf = new Uint8Array(18 + body), v = new DataView(buf.buffer);
  const samples = frames.length * frameSamples;
  [0xcc1c, 18, sampleRate / 100, Math.round((octets * 8e6) / frameUs / 100), 1, frameUs / 10, 0, samples & 0xffff, samples >>> 16]
    .forEach((x, i) => v.setUint16(i * 2, x, true));
  let o = 18;
  for (const f of frames) {
    v.setUint16(o, f ? f.length : 0, true); o += 2;
    if (f) { buf.set(f, o); o += f.length; }
  }
  return buf;
}

const STATUS_NAMES = ['received', 'concealed', 'muted', 'idle'];

export function frameReport(decoded) {
  const rows = ['stream,frame,time_s,status,bytes'];
  for (const d of decoded) d.status.forEach((s, i) => {
    rows.push(`"${d.stream.label.replace(/"/g, '""')}",${i},${((d.t0 / 1e12) + (i * d.stream.isoIntervalUs) / 1e6).toFixed(6)},${STATUS_NAMES[s]},${d.frameList[i]?.length ?? 0}`);
  });
  return rows.join('\n') + '\n';
}

export function routeTracks(tracks) {
  const side = a => (a & 1 && !(a & 2) ? 'left' : a & 2 && !(a & 1) ? 'right' : '');
  const sides = new Set(tracks.map(t => side(t.allocation || 0)));
  const stereo = tracks.length > 1 && sides.has('left') && sides.has('right');
  return tracks.map(t => {
    const r = t.route === 'auto' || !t.route ? (stereo ? side(t.allocation || 0) || 'both' : 'both') : t.route;
    return [r !== 'right', r !== 'left'];
  });
}
