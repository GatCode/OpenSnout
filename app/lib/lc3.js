const CONCEAL_US = 100000;
export const RECEIVED = 0, CONCEALED = 1, MUTED = 2, IDLE = 3;

// A run of at least idleUs with no frame at all is idle: nobody was sending, so it is silence and not a loss.
// The whole run is marked, including the first frames PLC would have filled.
export function markIdle(status, pcm, ns, frameUs, idleUs) {
  const min = Math.ceil(idleUs / frameUs);
  for (let i = 0; i < status.length;) {
    if (status[i] === RECEIVED) { i++; continue; }
    let j = i;
    while (j < status.length && status[j] !== RECEIVED) j++;
    if (j - i >= min) { status.fill(IDLE, i, j); pcm.fill(0, i * ns, j * ns); }
    i = j;
  }
}

// Per frame: received, missing and concealed by PLC, or missing past CONCEAL_US and muted
export function frameStatus(frames, frameUs) {
  const fade = Math.ceil(CONCEAL_US / (frameUs || 10000)), st = new Uint8Array(frames.length);
  for (let i = 0, lost = 0; i < frames.length; i++) {
    lost = frames[i] ? 0 : lost + 1;
    st[i] = !lost ? RECEIVED : lost > fade ? MUTED : CONCEALED;
  }
  return st;
}

export async function loadLc3(wasmBytes) {
  const { instance } = await WebAssembly.instantiate(wasmBytes, { env: {} });
  return new Lc3(instance.exports);
}

class Lc3 {
  constructor(wasm) { this.wasm = wasm; }

  frameSamples({ hr = false, frameUs, sampleRate }) {
    return this.wasm.frame_samples(hr ? 1 : 0, frameUs, sampleRate);
  }

  decode(cfg, frames) {
    if (cfg.frame) frames = frames.map(f => f && cfg.frame(f));
    if (cfg.decode) {
      const r = cfg.decode(frames, cfg);
      if (!(r?.pcm instanceof Float32Array)) throw new Error(`${cfg.codec} decode() must return { pcm: Float32Array, bad }`);
      return { pcm: r.pcm, bad: r.bad ?? 0, frameSamples: Math.round(r.pcm.length / (frames.length || 1)), status: frameStatus(frames, cfg.frameUs) };
    }
    const { wasm } = this;
    const ns = this.frameSamples(cfg);
    if (ns <= 0) throw new Error(`Unsupported LC3 configuration: ${cfg.frameUs} µs at ${cfg.sampleRate} Hz`);
    const total = frames.reduce((n, f) => n + (f ? f.length : 0), 0);
    wasm.reset();
    const dataPtr = wasm.alloc(total || 1);
    const lensPtr = wasm.alloc(frames.length * 2 || 2);
    const outPtr = wasm.alloc(frames.length * ns * 4 || 4);
    if (!dataPtr || !lensPtr || !outPtr) throw new Error('Out of WebAssembly memory');
    const memoryAfterAllocations = wasm.memory.buffer;
    const data = new Uint8Array(memoryAfterAllocations, dataPtr, total || 1);
    const lens = new Uint16Array(memoryAfterAllocations, lensPtr, frames.length);
    let o = 0;
    frames.forEach((f, i) => {
      lens[i] = f ? f.length : 0;
      if (f) { data.set(f, o); o += f.length; }
    });
    const silenceForRejectedFrames = new Float32Array(memoryAfterAllocations, outPtr, frames.length * ns);
    silenceForRejectedFrames.fill(0);
    const bad = wasm.decode_stream(cfg.hr ? 1 : 0, cfg.frameUs, cfg.sampleRate, dataPtr, lensPtr, frames.length, outPtr);
    if (bad < 0) throw new Error('LC3 decoder setup failed');
    const pcm = new Float32Array(wasm.memory.buffer, outPtr, frames.length * ns).slice();
    // LC3plus concealment has faded below -80 dBFS by 100 ms, then decays into denormals and blows up to full scale and NaN after ~1 s
    const status = frameStatus(frames, cfg.frameUs);
    status.forEach((s, i) => { if (s === MUTED) pcm.fill(0, i * ns, (i + 1) * ns); });
    return { pcm, bad, frameSamples: ns, status };
  }
}
