import { ADV_AA, BLE_CRC, F, addr, channelToRf, checkCrc, hex, rfToChannel, u16, u24, u32 } from './ble.js';
import { aesKey, ccmDecrypt, cmac, ivForAccessAddress, linkNonce } from './crypto.js';
import { whiten, whitenWithSeed } from './export.js';
import builtinExtensions from '../ext/index.js';

const RANDOM_ADDRESS_TYPES = ['Non-resolvable', 'Resolvable', '?', 'Static'];
const CRC_SIZES_BITS = [8, 16, 24, 32];
const MAX_WHITENING_SEED = 0x7f;
const ACCESS_ADDRESS_SIZE = 4;
const DECODE_FAILED = { title: 'Could not decode', status: 'Decode error' };
const UNDETERMINED_LANE = { label: 'Undetermined', sub: 'CRC errors, unknown access addresses', test: () => true };

export const whiteningSeed = link => (link.whitening === 'channel' ? null : link.whitening === 'none' ? 0 : link.whitening);

function linkAir(p, link) {
  const seed = whiteningSeed(link);
  if (p.live || p.linkWhitened || seed === null) return p.air;
  const air = Uint8Array.from(p.air);
  air.set(whitenWithSeed(whiten(p.air.subarray(ACCESS_ADDRESS_SIZE), rfToChannel(p.rf)), seed), ACCESS_ADDRESS_SIZE);
  return air;
}

function linkFromSpec(spec, ext) {
  const crc = { ...BLE_CRC, ...spec.crc };
  if (!Number.isInteger(spec.aa) || !Number.isInteger(spec.crcInit)) throw new Error(`aa and crcInit must be integers, got ${spec.aa} and ${spec.crcInit}`);
  if (!CRC_SIZES_BITS.includes(crc.bits) || !(Number.isInteger(crc.poly) && crc.poly >= 0 && crc.poly < 2 ** crc.bits)) throw new Error(`crc must be { poly, bits } with bits 8, 16, 24 or 32 and poly within bits, got ${JSON.stringify(spec.crc)}`);
  const whitening = spec.whitening ?? 'channel';
  if (whitening !== 'channel' && whitening !== 'none' && !(Number.isInteger(whitening) && whitening >= 0 && whitening <= MAX_WHITENING_SEED)) throw new Error(`whitening must be 'channel', 'none' or 0..127, got ${whitening}`);
  return { ...spec, aa: spec.aa >>> 0, crc, whitening, ext };
}

const deviceLabel = d => {
  if (d.name) return `"${d.name}" ${d.addr}`;
  if (!d.random) return `${d.addr} (Public)`;
  return `${d.addr} (${RANDOM_ADDRESS_TYPES[parseInt(d.addr.slice(0, 2), 16) >> 6]})`;
};

const guardedLane = lane => ({ ...lane, test: it => { try { return lane.test(it); } catch { return false; } } });
const hex32 = v => (v >>> 0).toString(16).toUpperCase().padStart(8, '0');
const isObject = x => x !== null && typeof x === 'object' && !Array.isArray(x);
const objects = list => (Array.isArray(list) ? list.filter(isObject) : []);
const validResult = r => isObject(r) && (r.fields === undefined || Array.isArray(r.fields));
const recordError = (ext, message) => { if (ext.errors && !ext.errors.includes(message)) ext.errors.push(message); };

const declaredKeys = x => objects(x.keys).filter(k => typeof k.kind === 'string' && typeof k.parse === 'function');
export const keyList = list => (Array.isArray(list) ? list.filter(k => k instanceof Uint8Array) : []);

export function keyKinds(user, builtin = builtinExtensions) {
  const kinds = new Map(), own = new Map();
  for (const x of builtin) for (const k of declaredKeys(x)) if (!kinds.has(k.kind)) kinds.set(k.kind, { ...k, ext: x });
  for (const x of user) for (const k of declaredKeys(x)) {
    const owner = (kinds.get(k.kind) || own.get(k.kind))?.ext;
    if (owner) recordError(x, `keys: kind '${k.kind}' is already declared by ${owner.name}`);
    else own.set(k.kind, { ...k, ext: x });
  }
  return [...own.values(), ...kinds.values()];
}

function groupLanes(lanes) {
  const groups = new Map();
  for (const lane of lanes) {
    const key = lane.group ?? lane;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(lane);
  }
  return [...groups.values()].flat();
}

export function buildModel(packets, opts = {}) {
  const user = opts.extensions || [], builtin = opts.builtins || builtinExtensions;
  const extensions = [...user, ...builtin], runOrder = [...builtin, ...user];
  const model = { packets: packets.slice(), items: [], devices: new Map(), links: new Map(), ads: [], decoded: new Array(packets.length), crc: new Array(packets.length), plain: new Map(), extensions, used: new Set(), warnings: [] };
  const failures = new Set();
  const safely = (ext, hook, run, fallback) => {
    try { return run(); } catch (e) {
      const message = `${hook}() failed: ${e?.message ?? e}`;
      if (ext.errors) recordError(ext, message);
      else if (!failures.has(message)) { failures.add(message); model.warnings.push({ ext, message }); }
      return fallback;
    }
  };
  const shared = {
    F, hex, u16, u24, u32, addr, rfToChannel, channelToRf,
    crc: (p, link) => checkCrc(linkAir(p, link), link.crcInit, link.crc),
    device(a, random) {
      if (!a) return null;
      let d = model.devices.get(a);
      if (!d) model.devices.set(a, (d = { addr: a, name: null, random, packets: 0 }));
      return d;
    },
    item(p, props, ext = null) {
      const it = { status: 'OK', payload: null, ...props, ext, id: model.items.length, t: p.t, end: p.t + p.dur, packets: [p] };
      model.items.push(it);
      return it;
    },
    add(it, p) { it.packets.push(p); it.end = p.t + p.dur; },
    decoded(p, d) { model.decoded[p.index] = d; },
    plain(p, bytes) { model.plain.set(p.index, bytes); },
    keys: Object.fromEntries(keyKinds(user, builtin).map(({ kind }) => [kind, keyList(opts.keys?.[kind])])),
    crypto: { aesKey, ccmDecrypt, cmac, linkNonce, ivForAccessAddress },
    label: a => { const d = model.devices.get(a); return d ? deviceLabel(d) : a; },
    dispatch(hook, args) {
      let first = null;
      for (const x of extensions) {
        const result = safely(x, hook, () => x[hook]?.(args, apis.get(x)));
        if (result === null || result === undefined) continue;
        if (!validResult(result)) recordError(x, `${hook}(): return null or an object with a fields array`);
        else if (!first) { model.used.add(x); first = { ext: x, result }; }
      }
      return first;
    },
  };
  const forgetPackets = aa => {
    for (const p of model.packets) if (p.aa === aa) { model.crc[p.index] = undefined; model.decoded[p.index] = undefined; model.plain.delete(p.index); }
  };
  let phase = null, current = null;
  const released = [], unlinked = new Set();
  const claim = (ext, spec, { replace = false } = {}) => {
    if (phase !== 'discover' || current !== ext) { recordError(ext, 'link() only works in discover()'); return null; }
    const existing = model.links.get(spec.aa >>> 0);
    if (existing && (existing.ext === ext || !replace)) {
      if (existing.ext !== ext) recordError(ext, `link(): access address 0x${hex32(spec.aa)} already belongs to ${existing.ext.name}`);
      return existing;
    }
    const link = linkFromSpec(spec, ext);
    if (existing) {
      model.warnings.push({ ext, message: `Took over access address 0x${hex32(link.aa)} from ${existing.ext.name}` });
      released.push(existing);
    }
    model.links.set(link.aa, link);
    return link;
  };
  const unlink = (ext, aa) => {
    if (!phase || current !== ext) { recordError(ext, 'unlink() only works in discover() and released()'); return false; }
    const link = model.links.get(aa >>> 0);
    if (link?.ext !== ext) return false;
    model.links.delete(link.aa);
    unlinked.add(link.aa);
    return true;
  };
  const apis = new Map(extensions.map(x => [x, { ...shared, state: {}, link: (spec, how) => claim(x, spec, how), unlink: aa => unlink(x, aa), item: (p, props) => shared.item(p, props, x) }]));
  model.dispatch = shared.dispatch;
  model.details = (it, p) => {
    const nodes = it.ext && safely(it.ext, 'details', () => it.ext.details?.(it, p, apis.get(it.ext)));
    if (nodes === null || nodes === undefined) return null;
    if (Array.isArray(nodes)) return objects(nodes);
    recordError(it.ext, 'details(): return null or an array of fields');
    return null;
  };

  phase = 'discover';
  for (const x of runOrder) { current = x; safely(x, 'discover', () => x.discover?.(model, apis.get(x))); }
  phase = 'released';
  for (const link of released) for (const x of runOrder) { current = x; safely(x, 'released', () => x.released?.(link, model, apis.get(x))); }
  phase = current = null;
  for (const aa of new Set([...released.map(l => l.aa), ...unlinked])) forgetPackets(aa);
  for (const d of model.devices.values()) d.label = deviceLabel(d);
  model.packets = model.packets.map(p => {
    const link = model.links.get(p.aa), air = link ? linkAir(p, link) : p.air;
    return air === p.air ? p : { ...p, air, linkWhitened: true };
  });

  for (const p of model.packets) {
    const link = model.links.get(p.aa), api = link && apis.get(link.ext);
    const returned = link?.ext.packet ? safely(link.ext, 'packet', () => link.ext.packet(p, link, api), DECODE_FAILED) : null;
    const made = returned === null || returned === undefined || validResult(returned) ? returned : undefined;
    if (made === null) {
      shared.item(p, { cat: 'bg', title: 'Unknown access address', sub: `0x${hex32(p.aa)}`, app: 'LE-LL', comm: '', status: 'Unknown' });
      continue;
    }
    if (model.crc[p.index] === undefined) model.crc[p.index] = shared.crc(p, link);
    if (!made) continue;
    shared.item(p, { cat: 'conn', title: made.title, sub: made.sub, app: made.app ?? link.ext.name, comm: link.label ?? '', status: made.status ?? (model.crc[p.index] === 'ok' ? 'OK' : 'CRC error'), payload: made.payload ?? null, ...(isObject(made.item) ? made.item : {}) }, link.ext);
    if (made.fields) shared.decoded(p, { title: made.title, fields: made.fields });
  }

  for (const it of model.items) if (!it.primary) it.primary = it.packets.find(p => model.crc[p.index] === 'ok') || it.packets[0];
  for (const x of runOrder) safely(x, 'finish', () => x.finish?.(model, apis.get(x)));
  model.streams = runOrder.flatMap(x => objects(safely(x, 'streams', () => x.streams?.(model, apis.get(x)), [])).filter(s => Array.isArray(s.items)).map(stream => ({ ext: x, stream })));
  const advertising = model.links.get(ADV_AA)?.ext;
  const laneSources = [...runOrder.filter(x => x !== advertising), ...(advertising ? [advertising] : [])];
  model.lanes = [...groupLanes(laneSources.flatMap(x => objects(safely(x, 'lanes', () => x.lanes?.(model), [])).filter(l => typeof l.test === 'function').map(l => (user.includes(x) ? guardedLane(l) : l)))), UNDETERMINED_LANE];
  return model;
}
