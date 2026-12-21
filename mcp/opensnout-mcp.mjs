#!/usr/bin/env node
import { readFileSync, writeFileSync, realpathSync, existsSync, lstatSync } from 'node:fs';
import { resolve, dirname, sep, delimiter } from 'node:path';
import { homedir } from 'node:os';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { openBtt, readLtks, isBtt } from '../app/lib/btt.js';
import { openExport } from '../app/lib/export.js';
import { buildModel, keyKinds, keyList } from '../app/lib/model.js';
import { hex, PHY } from '../app/lib/ble.js';
import { itemDetails } from '../app/lib/details.js';
import { chOf, crcText } from '../app/lib/format.js';
import { audioStreams, presetExtension, resolveCodec, routeTracks, streamFrames, streamKind, wav } from '../app/lib/audio.js';
import { loadLc3 } from '../app/lib/lc3.js';
import builtins from '../app/ext/index.js';
import { loadExtension } from '../app/lib/userext.js';
import { BANDS, livePacket, watchList, toTxt } from '../app/lib/live.js';
import { isSnout, readSnout, writeSnout } from '../app/lib/snout.js';
import { isPcap, readPcap, toPcap } from '../app/lib/pcap.js';

const VERSION = '0.1.2';
const PROTOCOLS = ['2025-06-18', '2025-03-26', '2024-11-05'];
const MAX_LIMIT = 500;
const POLL_MS = 1000;
const here = dirname(fileURLToPath(import.meta.url));
const roots = (process.env.OPENSNOUT_ROOTS || homedir()).split(delimiter).filter(Boolean).map(r => resolve(r)).filter(r => existsSync(r)).map(r => realpathSync(r));
const captureAllowed = process.env.OPENSNOUT_CAPTURE === '1';
const lc3 = await loadLc3(readFileSync(resolve(here, '../app/wasm/lc3.wasm')));

const S = { name: null, packets: null, buf: null, model: null, streams: [], traceKeys: [], keyText: {}, userExt: [], bundle: null };
const cap = { on: false, proc: null, pending: new Map(), nextId: 1, packets: [], sent: new Set(), boards: [], timer: 0, error: '', name: '' };

const sec = ps => +(ps / 1e12).toFixed(9);
const us = ps => +(ps / 1e6).toFixed(3);
const userExts = () => [...(S.bundle?.ext || []), ...S.userExt].map(e => e.x);
const kinds = () => keyKinds(userExts(), builtins);

function inRoots(path, mustExist) {
  const full = resolve(path);
  const followLink = mustExist || lstatSync(full, { throwIfNoEntry: false })?.isSymbolicLink();
  const real = followLink ? realpathSync(full) : resolve(realpathSync(dirname(full)), full.split(sep).pop());
  if (!roots.some(r => real === r || real.startsWith(r + sep))) throw new Error(`${path} is outside the allowed folders (${roots.join(', ')}). Set OPENSNOUT_ROOTS to change them.`);
  return real;
}

async function analyse(packets) {
  const entered = Object.fromEntries(kinds().map(k => [k.kind, keyList((S.keyText[k.kind] || []).map(l => k.parse(l)))]));
  const keys = more => {
    const out = {};
    for (const k of [...S.traceKeys, ...more]) (out[k.kind] ||= []).push(k.key);
    for (const [kind, list] of Object.entries(entered)) out[kind] = [...(out[kind] || []), ...list];
    return out;
  };
  const extensions = userExts();
  let model = buildModel(packets, { keys: keys([]), extensions });
  const lists = await Promise.all([...extensions, ...builtins].map(x => Promise.resolve().then(() => x.deriveKeys?.(model)).catch(() => [])));
  const derived = lists.flatMap(l => (Array.isArray(l) ? l : [])).filter(k => typeof k?.kind === 'string' && k.key instanceof Uint8Array);
  if (derived.length) {
    model = buildModel(packets, { keys: keys(derived), extensions });
    for (const k of derived) if (!S.traceKeys.some(t => t.kind === k.kind && hex(t.key) === hex(k.key))) S.traceKeys.push(k);
  }
  S.model = model;
  S.packets = packets;
  S.streams = audioStreams(model, [...(S.bundle?.presets || []).map(presetExtension), ...extensions], builtins);
}

async function openPath(path, runExtensions = S.bundle?.ran) {
  const file = inRoots(path, true);
  const buf = readFileSync(file);
  const u8 = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  const btt = isBtt(u8), snout = !btt && isSnout(u8) ? await readSnout(u8) : null;
  S.bundle = snout ? { ran: !!runExtensions, presets: snout.presets, names: snout.extensions.map(s => s.match(/name\s*:\s*(['"`])([^'"`]+)\1/)?.[2] || 'unnamed'),
    ext: runExtensions ? await Promise.all(snout.extensions.map(async source => ({ source, x: await loadExtension(source) }))) : [] } : null;
  const trace = snout || (btt ? openBtt(u8.slice().buffer) : isPcap(u8) ? readPcap(u8) : openExport(u8.slice().buffer, { extensions: userExts() }));
  Object.assign(S, { name: file, buf: u8 });
  S.traceKeys = snout ? snout.keys : btt ? (await readLtks(u8.slice().buffer).catch(() => [])).map(k => ({ kind: 'ltk', key: k.ltk, note: `${k.a} ↔ ${k.b}` })) : [];
  await analyse(trace.packets);
  return S.bundle?.names.length ? { ...summary(), bundled_extensions: { names: S.bundle.names, running: S.bundle.ran } } : summary();
}

const need = () => { if (!S.model) throw new Error('No trace is open. Call open_trace or capture_start first.'); return S.model; };

function summary() {
  const m = need(), last = S.packets[S.packets.length - 1];
  const cats = {};
  for (const it of m.items) cats[it.cat] = (cats[it.cat] || 0) + 1;
  const status = k => { try { return k.status?.(m) || null; } catch { return null; } };
  return {
    trace: S.name, live: cap.on, packets: S.packets.length, duration_s: last ? sec(last.t + last.dur) : 0, items: m.items.length, items_by_category: cats,
    devices: [...m.devices.values()].filter(d => d.name || d.listed).sort((a, b) => b.packets - a.packets).map(d => ({ addr: d.addr, name: d.name || null, label: d.label, packets: d.packets })),
    links: [...m.links.values()].map(l => ({ aa: l.aa.toString(16).padStart(8, '0'), extension: l.ext?.name || null })),
    lanes: m.lanes.map(l => ({ label: l.label, sub: l.sub || '' })),
    audio_streams: S.streams.map((s, i) => ({ index: i, label: s.label, kind: streamKind(s), encrypted: !!s.encrypted })),
    keys: kinds().map(k => ({ kind: k.kind, label: k.label || k.kind, status: status(k), entered: (S.keyText[k.kind] || []).length })),
    trace_keys: S.traceKeys.map(k => ({ kind: k.kind, key: hex(k.key.slice().reverse()).replace(/ /g, ''), note: k.note || '' })),
    warnings: m.warnings.map(w => `${w.ext?.name || ''}: ${w.message}`),
  };
}

function visible(it, a) {
  const f = a.filter || 'all';
  if (f === 'nobg' && it.cat === 'bg') return false;
  if (f === 'iso' && it.cat !== 'iso') return false;
  if (f === 'conn' && it.cat !== 'conn' && it.cat !== 'iso') return false;
  if (f === 'adv' && it.cat !== 'adv' && it.cat !== 'periodic') return false;
  if (a.device && it.advA !== a.device && !it.devs?.includes(a.device)) return false;
  if (a.from_s !== undefined && it.end < a.from_s * 1e12) return false;
  if (a.to_s !== undefined && it.t > a.to_s * 1e12) return false;
  if (a.search) {
    const hay = `${it.title} ${it.sub || ''} ${it.comm} ${it.status} ${it.app} ${it.payload ? hex(it.payload) : ''}`.toLowerCase();
    if (!a.search.toLowerCase().split(/\s+/).every(w => hay.includes(w))) return false;
  }
  return true;
}

const page = a => [Math.max(0, a.offset | 0), Math.min(MAX_LIMIT, Math.max(1, a.limit | 0 || 100))];

const itemRow = it => ({
  id: it.id, category: it.cat, title: it.title, sub: it.sub || '', status: it.status, application: it.app, communication: it.comm,
  t_s: sec(it.t), end_s: sec(it.end), packets: it.packets.length, retries: it.retries || 0,
  payload: it.payload ? hex(it.payload, 0, Math.min(32, it.payload.length)) + (it.payload.length > 32 ? ' …' : '') : '', payload_len: it.payload?.length || 0,
});

function listItems(a) {
  const m = need(), [offset, limit] = page(a);
  const all = m.items.filter(it => visible(it, a));
  return { total: all.length, offset, items: all.slice(offset, offset + limit).map(itemRow) };
}

const tree = nodes => (nodes || []).map(n => ({ name: n.name, value: n.value, ...(n.off >= 0 ? { bytes: [n.off, n.len] } : {}), ...(n.kids?.length ? { kids: tree(n.kids) } : {}) }));

function packetRow(p) {
  const m = S.model, d = m.decoded[p.index], plain = m.plain.get(p.index);
  return {
    index: p.index, t_s: sec(p.t), end_s: sec(p.t + p.dur), duration_us: us(p.dur), channel: chOf(p), phy: PHY[p.phy] || p.phy,
    access_address: p.aa.toString(16).padStart(8, '0'), crc: crcText(m.crc[p.index]), rssi: p.rssi ?? null,
    title: d?.title || null, item: S.pktItem?.[p.index]?.id ?? null, length: p.air.length,
    ...(plain ? { decrypted: true } : {}),
  };
}

function itemIndex() {
  if (S.pktItem?.model === S.model) return;
  S.pktItem = new Array(S.packets.length);
  S.pktItem.model = S.model;
  for (const it of S.model.items) for (const p of it.packets) S.pktItem[p.index] = it;
}

function details(a) {
  const m = need();
  itemIndex();
  let it = a.item_id !== undefined ? m.items.find(i => i.id === a.item_id) : null, p = null;
  if (a.packet_index !== undefined) {
    p = S.packets[a.packet_index];
    if (!p) throw new Error(`No packet ${a.packet_index}`);
    it ||= S.pktItem[p.index];
  }
  if (!it) throw new Error('Give item_id or packet_index.');
  const { nodes, note } = itemDetails(m, it, p, { streams: S.streams });
  const shown = p || it.primary, plain = m.plain.get(shown.index);
  return {
    item: itemRow(it), note, details: tree(nodes),
    packet: { ...packetRow(shown), air: hex(shown.air), ...(plain ? { plain: hex(plain) } : {}) },
    packets: it.packets.slice(0, 200).map(packetRow),
  };
}

function packets(a) {
  need();
  itemIndex();
  const [offset, limit] = page(a), from = (a.from_s ?? 0) * 1e12, to = a.to_s === undefined ? Infinity : a.to_s * 1e12;
  const aa = a.access_address ? parseInt(a.access_address, 16) >>> 0 : null;
  const all = S.packets.filter(p => p.t + p.dur >= from && p.t <= to && (aa === null || p.aa === aa) && (a.channel === undefined || chOf(p) === a.channel)
    && (a.item_id === undefined || S.pktItem[p.index]?.id === a.item_id) && (!a.crc_errors_only || S.model.crc[p.index] !== 'ok'));
  return { total: all.length, offset, packets: all.slice(offset, offset + limit).map(packetRow) };
}

function decodeStream(s) {
  const cfg = resolveCodec(s, 'auto');
  const { t0, frames } = streamFrames(s);
  const { pcm, bad } = lc3.decode(cfg, frames);
  let dc = 0;
  for (const v of pcm) dc += v;
  dc = pcm.length ? dc / pcm.length : 0;
  return { s, cfg, t0, pcm: Float32Array.from(pcm, v => v - dc), bad, frames: frames.length };
}

function streams() {
  need();
  return S.streams.map((s, i) => {
    const d = decodeStream(s);
    return {
      index: i, label: s.label, kind: streamKind(s), location: s.location, encrypted: !!s.encrypted, extension: s.ext?.name || null, source: s.source,
      codec: { name: d.cfg.codec || null, sample_rate: d.cfg.sampleRate, frame_us: d.cfg.frameUs, octets: d.cfg.octets, from: d.cfg.source, reason: d.cfg.reason },
      frames: d.frames, concealed: d.bad, start_s: sec(d.t0),
    };
  });
}

function exportWav(a) {
  need();
  const file = inRoots(a.path, false);
  const pick = a.streams?.length ? a.streams.map(i => S.streams[i] || (() => { throw new Error(`No stream ${i}`); })()) : S.streams.filter(s => !s.encrypted);
  if (!pick.length) throw new Error('No playable audio streams.');
  const dec = pick.map(decodeStream), sr = Math.max(...dec.map(d => d.cfg.sampleRate));
  const start = Math.min(...dec.map(d => d.t0)), len = Math.max(...dec.map(d => Math.round(((d.t0 - start) / 1e12) * sr) + Math.ceil(d.pcm.length * sr / d.cfg.sampleRate)));
  const L = new Float32Array(len), R = new Float32Array(len), routes = routeTracks(dec.map(d => ({ allocation: d.s.allocation })));
  dec.forEach((d, k) => {
    const off = Math.round(((d.t0 - start) / 1e12) * sr), step = d.cfg.sampleRate / sr;
    for (let i = 0; i + off < len; i++) {
      const v = d.pcm[Math.floor(i * step)];
      if (v === undefined) break;
      if (routes[k][0]) L[i + off] += v;
      if (routes[k][1]) R[i + off] += v;
    }
  });
  writeFileSync(file, Buffer.from(wav([L, R], sr)));
  return { path: file, sample_rate: sr, seconds: +(len / sr).toFixed(3), streams: dec.map(d => d.s.label), start_s: sec(start) };
}

async function setKeys(a) {
  const k = kinds().find(x => x.kind === a.kind);
  if (!k) throw new Error(`Unknown key kind ${a.kind}. Kinds: ${kinds().map(x => x.kind).join(', ')}`);
  const lines = (a.keys || []).map(l => String(l).trim()).filter(Boolean);
  const bad = lines.find(l => !k.parse(l));
  if (bad !== undefined) throw new Error(`${k.label || k.kind}: "${bad}" is not valid`);
  S.keyText[a.kind] = lines;
  if (S.packets) await analyse(S.packets);
  return S.model ? summary() : { kind: a.kind, keys: lines.length };
}

async function addExtension(a) {
  const file = inRoots(a.path, true), source = readFileSync(file, 'utf8');
  const x = await loadExtension(source);
  S.userExt = S.userExt.filter(e => e.x.name !== x.name).concat({ x, file, source });
  if (S.buf) await openPath(S.name);
  else if (S.packets) await analyse(S.packets);
  return { name: x.name, about: x.about || '', extensions: S.userExt.map(e => e.x.name) };
}

function listExtensions() {
  return { yours: S.userExt.map(e => ({ name: e.x.name, file: e.file, about: e.x.about || '' })), built_in: builtins.map(x => ({ name: x.name, about: x.about || '' })) };
}

async function saveTrace(a) {
  const m = need();
  const file = inRoots(a.path, false), fmt = file.split('.').pop().toLowerCase();
  if (fmt === 'pcap') writeFileSync(file, toPcap(S.packets));
  else if (fmt === 'txt') writeFileSync(file, toTxt(S.packets, m.links));
  else if (fmt === 'snout') {
    const used = [...(S.bundle?.ext || []), ...S.userExt].filter(e => m.used?.has(e.x) || S.streams.some(s => s.ext === e.x));
    const entered = kinds().flatMap(k => keyList((S.keyText[k.kind] || []).map(l => k.parse(l))).map(key => ({ kind: k.kind, key, note: 'entered' })));
    const keys = a.include_keys === false ? [] : [...S.traceKeys, ...entered];
    const extensions = a.include_extensions === false ? [] : used.map(e => e.source);
    writeFileSync(file, await writeSnout({ packets: S.packets, extensions, presets: S.bundle?.presets || [], keys }));
    return { path: file, packets: S.packets.length, extensions: a.include_extensions === false ? [] : used.map(e => e.x.name), keys: keys.length };
  } else throw new Error('Use a .snout, .pcap or .txt path');
  return { path: file, packets: S.packets.length };
}

function needCapture() { if (!captureAllowed) throw new Error('Live capture is off. Start the server with OPENSNOUT_CAPTURE=1 to allow it.'); }

function captureBinary() {
  const list = [process.env.OPENSNOUT_BIN, resolve(here, '../src-tauri/target/release/opensnout'), '/Applications/OpenSnout.app/Contents/MacOS/opensnout'].filter(Boolean);
  const bin = list.find(p => existsSync(p));
  if (!bin) throw new Error(`OpenSnout binary not found. Build it (npx tauri build) or set OPENSNOUT_BIN. Looked in: ${list.join(', ')}`);
  return bin;
}

function rust(cmd, args = {}) {
  if (!cap.proc) {
    const proc = cap.proc = spawn(captureBinary(), ['--capture-server'], { stdio: ['pipe', 'pipe', 'inherit'] });
    createInterface({ input: proc.stdout }).on('line', line => {
      const r = JSON.parse(line), p = cap.pending.get(r.id);
      cap.pending.delete(r.id);
      if (p) r.error ? p.reject(new Error(r.error)) : p.resolve(r.result);
    });
    proc.on('exit', () => {
      if (cap.proc !== proc) return;
      for (const p of cap.pending.values()) p.reject(new Error('capture process ended'));
      cap.pending.clear();
      Object.assign(cap, { proc: null, on: false });
    });
  }
  const id = cap.nextId++;
  return new Promise((res, rej) => { cap.pending.set(id, { resolve: res, reject: rej }); cap.proc.stdin.write(`${JSON.stringify({ id, cmd, ...args })}\n`); });
}

async function findBoards(a) {
  needCapture();
  const found = a.addresses?.length
    ? await Promise.all(a.addresses.map(addr => rust('status', { addr }).then(s => ({ ...s, addr, ok: true }), e => ({ addr, ok: false, error: e.message }))))
    : (await rust('discover')).map(s => ({ ...s, ok: true }));
  const ok = found.filter(b => b.ok);
  return found.map(b => ({ ...b, band: b.ok ? BANDS[ok.indexOf(b)] || null : null }));
}

const watchKey = w => `${w.aa}:${w.crcInit}:${w.crcPoly}:${w.crcBits}:${w.whitening}`;

async function poll() {
  const r = await rust('poll').catch(e => { cap.error = e.message; return null; });
  if (!r) return;
  cap.boards = r.boards;
  if (!r.packets.length) return;
  for (const x of r.packets) cap.packets.push(livePacket(x, 0));
  cap.packets.sort((a, b) => a.t - b.t).forEach((p, i) => { p.index = i; });
  S.packets = cap.packets;
  S.model = buildModel(cap.packets, { keys: {}, extensions: userExts() });
  const list = watchList(S.model).filter(w => !cap.sent.has(watchKey(w)));
  if (list.length) await rust('watch', { list }).then(() => list.forEach(w => cap.sent.add(watchKey(w))), e => { cap.error = `Cannot follow new links: ${e.message}`; });
}

async function captureStart(a) {
  needCapture();
  if (!a.boards?.length) throw new Error('Give one or two board addresses. Use capture_find_boards to find them.');
  if (a.boards.length > BANDS.length) throw new Error(`At most ${BANDS.length} boards: two already hear the whole band.`);
  await captureStop({ keep: false });
  await rust('start', { boards: a.boards.map((addr, i) => [addr, BANDS[i].center]) });
  cap.on = true;
  Object.assign(S, { name: `Live capture ${new Date().toISOString()}`, buf: null, model: null, packets: null, streams: [], traceKeys: [] });
  Object.assign(cap, { packets: [], sent: new Set(), boards: [], error: '' });
  const loop = async () => { await poll(); if (cap.on) cap.timer = setTimeout(loop, POLL_MS); };
  cap.timer = setTimeout(loop, POLL_MS);
  return { capturing: a.boards.map((addr, i) => ({ addr, band: BANDS[i] })) };
}

function captureStatus() {
  const board = b => ({ ...b, lost_fraction: b.datagrams ? +(b.lost / (b.lost + b.datagrams)).toFixed(4) : null });
  return { capturing: cap.on, packets: cap.packets.length, boards: cap.boards.map(board), error: cap.error || null };
}

async function captureStop({ keep = true } = {}) {
  if (!cap.on) return { capturing: false, packets: S.packets?.length || 0 };
  cap.on = false;
  clearTimeout(cap.timer);
  await poll();
  await rust('stop').catch(() => {});
  if (keep && cap.packets.length) await analyse(cap.packets);
  return { capturing: false, packets: cap.packets.length, ...(keep && cap.packets.length ? { summary: summary() } : {}) };
}

const num = d => ({ type: 'number', description: d });
const str = d => ({ type: 'string', description: d });
const obj = (properties = {}, required = []) => ({ type: 'object', properties, required, additionalProperties: false });
const RO = { readOnlyHint: true, openWorldHint: false };

const TOOLS = [
  ['open_trace', 'Open an OpenSnout .snout trace, an Ellisys .btt trace, a .pcap or .pcapng capture (Bluetooth LE link type 256), or a CSV, XML or TXT packet export. Replaces the open trace. Returns the same summary as summary. A .snout file can include extensions: they are listed in bundled_extensions and run only with run_extensions true. Extensions are code: ask the user before you run them.', obj({ path: str('Path to the trace file'), run_extensions: { type: 'boolean', description: 'Run the extensions included in a .snout file, for this trace only. Default false.' } }, ['path']), a => openPath(a.path, !!a.run_extensions), RO],
  ['summary', 'Overview of the open trace: packet and item counts, devices, links, timing lanes, audio streams, key kinds and their status, extension warnings.', obj(), summary, RO],
  ['list_items', 'Items of the Low Energy Overview (grouped transactions such as advertising trains, connection events and ISO SDUs) in time order, with paging.', obj({
    filter: { type: 'string', enum: ['all', 'nobg', 'iso', 'conn', 'adv'], description: 'all; nobg hides background (CRC errors, unknown access addresses); iso; conn (connections and CIS); adv (advertising and periodic)' },
    device: str('Device address, as in summary.devices'), search: str('Words that must all appear in title, status, communication, application or payload hex'),
    from_s: num('Start time in seconds'), to_s: num('End time in seconds'), offset: num('Skip this many matches'), limit: num(`At most this many items (max ${MAX_LIMIT}, default 100)`),
  }), listItems, RO],
  ['details', 'Decoded field tree of one item or one packet, as in the Details pane, plus raw bytes (air hex, decrypted plain hex) and the packets of the item. bytes [offset, length] index into the packet air bytes.', obj({ item_id: num('Item id from list_items'), packet_index: num('Packet index from packets or details') }), details, RO],
  ['packets', 'Raw packets with start and end times, duration, channel, PHY, access address, CRC and RSSI. Use for timing: intervals, gaps, retransmissions, airtime.', obj({
    from_s: num('Start time in seconds'), to_s: num('End time in seconds'), access_address: str('Hex access address, e.g. 8e89bed6'), channel: num('Channel 0–39'),
    item_id: num('Only packets of this item'), crc_errors_only: { type: 'boolean' }, offset: num('Skip this many'), limit: num(`At most this many (max ${MAX_LIMIT}, default 100)`),
  }), packets, RO],
  ['audio_streams', 'Audio streams (BIS, CIS, vendor) with the codec settings chosen, where they came from, and how many frames could not be decoded.', obj(), streams, RO],
  ['export_wav', 'Decode audio streams with LC3 and write a stereo WAV file. Left and right follow the audio locations, as in the app.', obj({ path: str('Output .wav path'), streams: { type: 'array', items: { type: 'number' }, description: 'Stream indexes from audio_streams. Default: all unencrypted streams.' } }, ['path']), exportWav, { readOnlyHint: false, destructiveHint: false, openWorldHint: false }],
  ['set_keys', 'Enter keys of one kind (see summary.keys), one per list entry, and decode the trace again. Replaces earlier keys of that kind. Keys stay in memory only.', obj({ kind: str('Key kind, e.g. ltk or broadcastCode'), keys: { type: 'array', items: { type: 'string' } } }, ['kind', 'keys']), setKeys, { readOnlyHint: false, destructiveHint: false, openWorldHint: false }],
  ['list_extensions', 'Built-in extensions and extensions loaded with add_extension.', obj(), listExtensions, RO],
  ['add_extension', 'Load a user extension (.js file in the OpenSnout extension format) and decode the trace again. A later file with the same name replaces the earlier one.', obj({ path: str('Path to the extension .js file') }, ['path']), addExtension, { readOnlyHint: false, destructiveHint: false, openWorldHint: false }],
  ['save_trace', 'Write the open packets, for example a finished live capture. The path extension picks the format: .snout (OpenSnout trace, with the extensions this trace uses and its keys, for sharing), .pcap (Wireshark, LINKTYPE_BLUETOOTH_LE_LL_WITH_PHDR) or .txt (packet list).', obj({ path: str('Output .snout, .pcap or .txt path'), include_extensions: { type: 'boolean', description: '.snout only. Default true.' }, include_keys: { type: 'boolean', description: '.snout only. Default true.' } }, ['path']), saveTrace, { readOnlyHint: false, destructiveHint: false, openWorldHint: false }],
  ['capture_find_boards', 'Find ESP32-S31 capture boards on the local network, or check the given addresses. Needs OPENSNOUT_CAPTURE=1.', obj({ addresses: { type: 'array', items: { type: 'string' }, description: 'Board addresses (IP or IP:port). Default: scan the local networks.' } }), findBoards, { readOnlyHint: true, openWorldHint: true }],
  ['capture_start', 'Start live capture from one or two boards. The first hears the low half of the band, the second the high half. Replaces the open trace; summary, list_items, details and packets then show live data. Needs OPENSNOUT_CAPTURE=1.', obj({ boards: { type: 'array', items: { type: 'string' } } }, ['boards']), captureStart, { readOnlyHint: false, destructiveHint: false, openWorldHint: true }],
  ['capture_status', 'Packets captured so far and, per board, datagrams received and the fraction of samples lost.', obj(), captureStatus, RO],
  ['capture_stop', 'Stop live capture and decode everything captured, including audio streams. Use save_trace to keep it.', obj(), () => captureStop(), { readOnlyHint: false, destructiveHint: false, openWorldHint: true }],
];
const byName = new Map(TOOLS.map(t => [t[0], t]));

const send = msg => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...msg })}\n`);

async function handle(msg) {
  const { id, method, params = {} } = msg;
  if (id === undefined) return;
  try {
    if (method === 'initialize') {
      return send({ id, result: {
        protocolVersion: PROTOCOLS.includes(params.protocolVersion) ? params.protocolVersion : PROTOCOLS[0],
        capabilities: { tools: {} }, serverInfo: { name: 'opensnout', version: VERSION },
        instructions: 'OpenSnout analyses Bluetooth LE traces. Start with open_trace (or capture_start), then summary. Times are in seconds from the start of the trace; durations in microseconds. Use list_items to browse, details for decoded fields and bytes, packets for timing.',
      } });
    }
    if (method === 'ping') return send({ id, result: {} });
    if (method === 'tools/list') return send({ id, result: { tools: TOOLS.map(([name, description, inputSchema, , annotations]) => ({ name, description, inputSchema, annotations })) } });
    if (method === 'tools/call') {
      const tool = byName.get(params.name);
      if (!tool) return send({ id, error: { code: -32602, message: `Unknown tool ${params.name}` } });
      try {
        const result = await tool[3](params.arguments || {});
        return send({ id, result: { content: [{ type: 'text', text: JSON.stringify(result ?? null) }] } });
      } catch (e) {
        return send({ id, result: { content: [{ type: 'text', text: e.message || String(e) }], isError: true } });
      }
    }
    send({ id, error: { code: -32601, message: `Method not found: ${method}` } });
  } catch (e) {
    send({ id, error: { code: -32603, message: e.message || String(e) } });
  }
}

let queue = Promise.resolve();
createInterface({ input: process.stdin }).on('line', line => {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); } catch { return send({ id: null, error: { code: -32700, message: 'Parse error' } }); }
  queue = queue.then(() => handle(msg));
}).on('close', async () => { await queue; await captureStop({ keep: false }).catch(() => {}); cap.proc?.stdin.end(); process.exit(0); });
