import assert from 'node:assert/strict';
import { loadExtension } from '../app/lib/userext.js';
import { buildModel, keyKinds } from '../app/lib/model.js';
import { itemDetails } from '../app/lib/details.js';
import { ADV_AA, ADV_CRC_INIT, airTimePs, checkCrc, hex, rfToChannel } from '../app/lib/ble.js';
import { whiten, whitenWithSeed, openExport } from '../app/lib/export.js';
import smp from '../app/ext/builtin/smp.js';
import { audioStreams, resolveCodec, streamFrames } from '../app/lib/audio.js';
import { livePacket, watchList, toTxt } from '../app/lib/live.js';

const SOURCE = `export default {
  name: 'Demo',
  about: 'Test protocol: DemoInfo in ACAD, setup over ATT, own access addresses with own CRC and whitening.',
  keys: [{ kind: 'demoKey', label: 'Demo keys', placeholder: '2 hex digits', parse: text => /^[0-9a-f]{2}$/i.test(text) ? Uint8Array.of(parseInt(text, 16)) : null }],
  advPdu({ type, air }, api) {
    return type === 0x0f ? { title: 'Demo Beacon', fields: [api.F('Beacon', air[6], 6, 1)] } : null;
  },
  details(it, p, api) {
    return it.title === 'Demo PDU' && !p ? [api.F('Demo Details', 'seq ' + it.primary.air[6], -1, 0)] : null;
  },
  ad({ type, data, where }, api) {
    if (type !== 0xa0 || where !== 'acad') return null;
    const info = { aa: api.u32(data, 0), crcInit: api.u16(data, 4), seed: data[6] };
    return { title: 'DemoInfo', value: 'Demo train', fields: [api.F('Access Address', info.aa.toString(16), 0, 4), api.F('CRC Init', info.crcInit, 4, 2), api.F('Whitening', info.seed, 6, 1)], info, tag: 'DemoInfo' };
  },
  llcp({ opcode, data }, api) {
    return opcode === 0x7f ? { title: 'Demo LL Setup', fields: [api.F('Demo Data', api.hex(data), -1, 0)] } : null;
  },
  l2cap({ cid, data }, api) {
    return cid === 0x0080 ? { title: 'Demo L2CAP', app: 'Demo', fields: [api.F('Demo Bytes', data.length, -1, 0)] } : null;
  },
  att({ opcode, handle, value }, api) {
    if (opcode !== 0x12 || handle !== 0x0042) return null;
    api.state.setup = { aa: api.u32(value, 0), crcInit: value[4] };
    return { title: 'Demo Setup', fields: [api.F('Setup Access Address', api.state.setup.aa.toString(16), -1, 0)] };
  },
  discover(model, api) {
    const info = model.ads.find(a => a.ext.name === 'Demo').info;
    model.demoAdvertisingOwner = api.link({ aa: 0x8e89bed6, crcInit: 1 }).ext.name;
    api.state.train = api.link({ aa: info.aa, crcInit: info.crcInit, crc: { poly: 0x1021, bits: 16 }, whitening: info.seed, label: 'Demo train', intervalUs: 5000 });
    api.link({ aa: api.state.setup.aa, crcInit: api.state.setup.crcInit, crc: { poly: 0x07, bits: 8 }, whitening: 'none' });
    api.state.packets = 0;
    model.demoKeys = api.keys.demoKey;
  },
  packet(p, link, api) {
    api.state.packets++;
    if (link === api.state.train) return { title: 'Demo PDU', sub: 'seq ' + p.air[6], fields: [api.F('Sequence', p.air[6], 6, 1)], payload: p.air.subarray(6, 6 + p.air[5]), item: { cat: 'iso' } };
    const it = api.item(p, { cat: 'conn', title: 'Demo Control', app: 'Demo', comm: '', status: api.crc(p, link) === 'ok' ? 'OK' : 'CRC error' });
    api.decoded(p, { title: 'Demo Control', fields: [api.F('Command', p.air[6], 6, 1)] });
    return undefined;
  },
  finish(model, api) {
    for (const it of model.items) if (it.title === 'Demo PDU') it.sub += ' of ' + api.state.packets;
  },
  streams: model => [{ key: 'demo', label: 'Demo audio', source: 'Demo source', items: model.items.filter(it => it.title === 'Demo PDU' && it.status === 'OK'), intervalUs: 5000, allocation: 1 }],
  lanes: () => [{ label: 'Demo', sub: 'train', test: it => it.app === 'Demo' }],
  codec: () => ({ codec: 'LC3', sampleRate: 16000, frameUs: 10000, octets: 4, reason: 'Demo test' }),
};
`;

const reflect = (v, bits) => { let r = 0; for (let k = 0; k < bits; k++) r = r * 2 + (Math.floor(v / 2 ** k) & 1); return r; };
function referenceCrc(bytes, init, poly, bits) {
  let reg = reflect(init, bits);
  const reflectedPoly = reflect(poly, bits);
  for (const b of bytes) for (let k = 0; k < 8; k++) {
    const feedback = (reg ^ (b >> k)) & 1;
    reg = Math.floor(reg / 2);
    if (feedback) reg = (reg ^ reflectedPoly) >>> 0;
  }
  return reg;
}
const le = (v, n) => Array.from({ length: n }, (_, k) => Math.floor(v / 256 ** k) & 0xff);
const addrBytes = a => a.split(':').reverse().map(x => parseInt(x, 16));
const withCrc = (pdu, init, poly = 0x00065b, bits = 24) => [...pdu, ...le(referenceCrc(pdu, init, poly, bits), bits / 8)];

const packets = [];
function add(t, rf, aa, onAirPdu, seed = null, live = false) {
  const ch = rf === 0 ? 37 : rf === 12 ? 38 : rf === 39 ? 39 : rf < 12 ? rf - 1 : rf - 2;
  const pdu = Uint8Array.from(onAirPdu);
  const stored = live || seed === null ? pdu : whiten(whitenWithSeed(pdu, seed), ch);
  const air = Uint8Array.from([...le(aa, 4), ...stored]);
  packets.push({ index: packets.length, t, dur: airTimePs(0, air.length), rf, flags: 0, sigA: 0, sigB: 0, aa, fo: 0, phy: 0, air, pdu });
}

const ADVERTISER = 'C0:11:22:33:44:55', CENTRAL = 'D0:00:00:00:00:01', SYNC_AA = 0x4d2a6b19, SYNC_CRC = 0x1a2b3c;
const CONN_AA = 0x50654321, CONN_CRC = 0x123456, DEMO_AA = 0x71a3b5c7, DEMO_CRC = 0xbeef, DEMO_SEED = 0x2a, SETUP_AA = 0x5a5a3c3c, SETUP_CRC = 0xa5;
const name = [...new TextEncoder().encode('Demo Source')];
const syncInfo = [0, 0, ...le(4, 2), 0xff, 0xff, 0xff, 0xff, 0x1f, ...le(SYNC_AA, 4), ...le(SYNC_CRC, 3), 0, 0];
const auxAdv = [1 + 6 + 18, 0x21, ...addrBytes(ADVERTISER), ...syncInfo, name.length + 1, 0x09, ...name];
const demoInfo = [8, 0xa0, ...le(DEMO_AA, 4), ...le(DEMO_CRC, 2), DEMO_SEED];
const auxSync = [1 + demoInfo.length, 0x00, ...demoInfo];
const llData = [...le(CONN_AA, 4), ...le(CONN_CRC, 3), 1, 0, 0, ...le(6, 2), 0, 0, ...le(100, 2), 0xff, 0xff, 0xff, 0xff, 0x1f, 5];
const connectInd = [...addrBytes(CENTRAL), ...addrBytes(ADVERTISER), ...llData];
const acl = (llid, sn, payload) => [llid | (sn << 3), payload.length, ...payload];
const l2cap = (cid, data) => [...le(data.length, 2), ...le(cid, 2), ...data];
const demoPdu = seq => [0x02, 4, seq, 0x10, 0x20, 0x30];

function trace(live) {
  packets.length = 0;
  add(1e9, 5, ADV_AA, withCrc([0x07, auxAdv.length, ...auxAdv], ADV_CRC_INIT));
  add(2e9, 7, SYNC_AA, withCrc([0x07, auxSync.length, ...auxSync], SYNC_CRC));
  add(3e9, 0, ADV_AA, withCrc([0x05, connectInd.length, ...connectInd], ADV_CRC_INIT));
  add(4e9, 3, CONN_AA, withCrc(acl(2, 0, l2cap(0x0004, [0x12, 0x42, 0x00, ...le(SETUP_AA, 4), SETUP_CRC])), CONN_CRC));
  add(5e9, 9, CONN_AA, withCrc(acl(3, 1, [0x7f, 0xab, 0xcd]), CONN_CRC));
  add(6e9, 11, CONN_AA, withCrc(acl(2, 0, l2cap(0x0080, [1, 2, 3])), CONN_CRC));
  for (let seq = 0; seq < 6; seq++) add(10e9 + seq * 5e9, 10 + seq, DEMO_AA, withCrc(demoPdu(seq), DEMO_CRC, 0x1021, 16), DEMO_SEED, live);
  const bad = withCrc(demoPdu(6), DEMO_CRC, 0x1021, 16);
  bad[bad.length - 1] ^= 1;
  add(40e9, 20, DEMO_AA, bad, DEMO_SEED, live);
  add(41e9, 21, SETUP_AA, withCrc([0x01, 2, 0x33, 0x34], SETUP_CRC, 0x07, 8), 0, live);
  add(42e9, 22, 0x12345678, [0x01, 1, 0x44, 0, 0, 0]);
  add(43e9, 39, ADV_AA, withCrc([0x0f, 1, 0x5a], ADV_CRC_INIT));
  return live ? packets.map(p => livePacket([p.t, p.rf, p.aa, p.phy, -40, 0, hex(p.air).replace(/ /g, '')], p.index)) : packets.map(({ pdu, ...p }) => p);
}

const crc32Pdu = [0x02, 2, 0xde, 0xad];
assert.equal(checkCrc(Uint8Array.from([0, 0, 0, 0, ...withCrc(crc32Pdu, 0x12345678, 0x04c11db7, 32)]), 0x12345678, { poly: 0x04c11db7, bits: 32 }), 'ok', '32-bit CRC');

const demo = await loadExtension(SOURCE);
const build = packetList => buildModel(packetList, { extensions: [demo] });
const filePackets = trace(false);
const model = build(filePackets);
assert.deepEqual(demo.errors, ['link(): access address 0x8E89BED6 already belongs to Advertising'], 'a claim on a taken access address is reported');
assert.equal(model.demoAdvertisingOwner, 'Advertising', 'a claim on a taken access address returns the existing link');

const periodic = model.items.find(it => it.cat === 'periodic');
assert.equal(periodic.sub, '"Demo Source" DemoInfo', 'ad() tag in the periodic item');
assert.deepEqual(model.ads.filter(a => a.ext === demo).map(a => [a.where, a.info.aa, a.info.crcInit, a.info.seed]), [['acad', DEMO_AA, DEMO_CRC, DEMO_SEED]]);
const acad = model.decoded[1].fields.find(f => f.name === 'Extended Header').kids.find(f => f.name === 'ACAD').kids[0];
assert.deepEqual([acad.name, acad.value, acad.kids.map(f => [f.name, f.off, f.len])], ['DemoInfo', 'Demo train', [['Length', 8, 1], ['Type', 9, 1], ['Access Address', 10, 4], ['CRC Init', 14, 2], ['Whitening', 16, 1]]], 'ad() fields shifted to air offsets');

const titles = model.items.map(it => [it.title, it.app]);
for (const t of [['ATT Write Request: Demo Setup', 'ATT'], ['Demo LL Setup', 'LLCP'], ['Demo L2CAP', 'Demo']]) assert.ok(titles.some(x => x[0] === t[0] && x[1] === t[1]), t[0]);

const train = model.items.filter(it => it.title === 'Demo PDU');
assert.deepEqual(train.map(it => [it.cat, it.app, it.comm, it.status, it.sub]), [
  ...[0, 1, 2, 3, 4, 5].map(seq => ['iso', 'Demo', 'Demo train', 'OK', `seq ${seq} of 8`]), ['iso', 'Demo', 'Demo train', 'CRC error', 'seq 6 of 8']]);
assert.deepEqual([...train[2].payload], [2, 0x10, 0x20, 0x30], 'payload de-whitened with the link seed');
assert.deepEqual(model.decoded[train[2].primary.index], { title: 'Demo PDU', fields: [{ name: 'Sequence', value: '2', off: 6, len: 1, kids: undefined }] }, 'Details fields');
const control = model.items.find(it => it.title === 'Demo Control');
assert.deepEqual([control.status, model.crc[control.primary.index], model.decoded[control.primary.index].fields[0].off], ['OK', 'ok', 6], 'api.item path, 8-bit CRC, no whitening');
assert.equal(model.items.at(-2).title, 'Unknown access address');
assert.deepEqual([model.items.at(-1).title, model.decoded.at(-1).fields[0].value], ['Demo Beacon', '90'], 'advPdu() decodes an own advertising PDU type');

const laneNames = model.lanes.map(l => l.label);
assert.deepEqual(laneNames.slice(-4), ['Demo', '"Demo Source" C0:11:22:33:44:55', 'No advertiser address', 'Undetermined'], 'user lanes before the advertising lanes');
assert.ok(train.every(it => model.lanes.findIndex(l => l.test(it)) === laneNames.indexOf('Demo')));

const [stream] = audioStreams(model);
assert.deepEqual([stream.label, stream.observed, stream.isoIntervalUs, stream.location, stream.encrypted, stream.ext, stream.items.length], ['Demo audio', { sduBytes: 4, sduIntervalUs: 5000 }, 5000, 'Front Left', false, demo, 6]);
assert.equal(resolveCodec(stream, 'auto').source, 'Demo', 'the stream maker decodes it when nothing matches');
assert.equal(streamFrames(stream).frames.length, 6);

const watch = watchList(model).sort((a, b) => a.aa - b.aa);
assert.deepEqual(watch, [
  { aa: SYNC_AA, crcInit: SYNC_CRC, crcPoly: 0x65b, crcBits: 24, whitening: null },
  { aa: CONN_AA, crcInit: CONN_CRC, crcPoly: 0x65b, crcBits: 24, whitening: null },
  { aa: SETUP_AA, crcInit: SETUP_CRC, crcPoly: 0x07, crcBits: 8, whitening: 0 },
  { aa: DEMO_AA, crcInit: DEMO_CRC, crcPoly: 0x1021, crcBits: 16, whitening: DEMO_SEED },
]);

const details = itemDetails(model, train[2], null, { streams: audioStreams(model) }).nodes;
assert.deepEqual(details.map(n => n.name), ['Link-Layer Information', 'Demo Details', 'ISOC SDU'], 'details() nodes after the link-layer node, audio node from the stream');
assert.ok(details[2].kids.some(n => n.name === 'Decoded as') && details[0].kids.some(n => n.name === 'CRC' && n.len === 2), 'audio decoding node and the link CRC size');
assert.deepEqual(itemDetails(model, train[2], train[2].primary).nodes.map(n => n.name), ['Link-Layer Information', 'Demo PDU'], 'packet rows fall back to the decoded fields');

assert.deepEqual(keyKinds([demo]).map(k => [k.kind, k.ext.name]), [['demoKey', 'Demo'], ['broadcastCode', 'BIG'], ['ltk', 'Connection']], 'declared key kinds');
assert.deepEqual(model.demoKeys, [], 'a declared kind without keys is an empty list');
assert.deepEqual(buildModel(filePackets, { extensions: [demo], keys: { demoKey: [Uint8Array.of(7)] } }).demoKeys, [Uint8Array.of(7)], 'api.keys[kind]');
assert.deepEqual(demo.keys[0].parse('zz'), null);

const observer = await loadExtension(`export default {
  name: 'Observer',
  llcp({ opcode }, api) { api.state.seen = (api.state.seen || 0) + 1; },
  l2cap: ({ cid }) => (cid === 0x0004 ? { title: 'ATT taken', fields: [] } : null),
  finish(model, api) { model.observedLlcp = api.state.seen; },
};`);
const observed = buildModel(filePackets, { extensions: [observer, demo] });
assert.equal(observed.observedLlcp, 1, 'a hook that returns nothing still sees the PDU');
assert.ok(observed.items.some(it => it.title === 'ATT taken') && observed.items.some(it => it.title === 'Demo Control'), 'the first result is shown, later hooks still run (Demo setup from att())');
assert.ok(observed.items.some(it => it.title === 'Demo LL Setup'), 'a later llcp() result is shown when the earlier hook returns nothing');

const taker = await loadExtension(`export default {
  name: 'Taker',
  discover(model, api) { api.link({ aa: 0x50654321, crcInit: 0x123456 }, { replace: true }); },
  packet: () => ({ title: 'Taken' }),
};`);
const taken = buildModel(filePackets, { extensions: [taker] });
assert.deepEqual(taken.warnings, [{ ext: taker, message: 'Took over access address 0x50654321 from Connection' }], 'replace records a warning');
assert.deepEqual(taken.items.filter(it => it.packets[0].aa === CONN_AA).map(it => [it.title, it.ext.name, it.status]), [['Taken', 'Taker', 'OK'], ['Taken', 'Taker', 'OK'], ['Taken', 'Taker', 'OK']], 'the replaced owner gets no packets');

assert.deepEqual(taken.conns, [], 'a taken-over connection leaves model.conns');
assert.ok(!taken.lanes.some(l => l.label.includes('↔')), 'no lane for a taken-over connection');
assert.equal(taken.items.find(it => it.packets[0].aa === CONN_AA).ext, taker, 'the new owner gets the packets');

const CIS_AA = 0x6a5b4c3d;
trace(false);
for (let k = 0; k < 20; k++) add(50e9 + k * 1e10, 4, CIS_AA, withCrc([0x02, 2, k, 0], CONN_CRC));
const cisPackets = packets.map(({ pdu, ...p }) => p);
assert.deepEqual(buildModel(cisPackets).cisList.map(c => c.aa), [CIS_AA], 'a CIS inferred from the connection CRC seed');
const watcher = await loadExtension(`export default {
  name: 'Watcher',
  released(link, model, api) { model.releasedSeen = [...(model.releasedSeen || []), [link.aa, link.ext.name]]; },
};`);
const takenCis = buildModel(cisPackets, { extensions: [taker, watcher] });
assert.deepEqual(takenCis.releasedSeen, [[CONN_AA, 'Connection']], 'released() runs on every extension for the old link');
assert.deepEqual([takenCis.conns, takenCis.cisList, takenCis.links.has(CIS_AA)], [[], [], false], 'the CIS of a taken-over connection is dropped and unlinked');
assert.ok(takenCis.items.filter(it => it.packets[0].aa === CIS_AA).every(it => it.title === 'Unknown access address' && !it.cis), 'no CIS items');
assert.ok(!takenCis.lanes.some(l => l.group === `connection:${CONN_AA}`), 'no connection or CIS lanes');
assert.deepEqual(await smp.deriveKeys(takenCis), [], 'no derived keys from a taken-over connection');
assert.deepEqual(audioStreams(takenCis), [], 'no streams from a taken-over connection');
const cisTaker = await loadExtension(`export default {
  name: 'CIS taker',
  discover(model, api) { api.link({ aa: ${CIS_AA}, crcInit: ${CONN_CRC} }, { replace: true }); },
  packet: () => ({ title: 'Mine' }),
};`);
const takenOneCis = buildModel(cisPackets, { extensions: [cisTaker] });
assert.deepEqual([takenOneCis.conns.length, takenOneCis.cisList.length, takenOneCis.links.get(CIS_AA).ext], [1, 0, cisTaker], 'a taken-over CIS access address drops only that CIS');

const late = await loadExtension(`export default {
  name: 'Late',
  discover(model, api) { model.own = api.link({ aa: 0x13572468, crcInit: 1 }); model.dropOther = api.unlink(${CONN_AA}); model.dropOwn = api.unlink(0x13572468); },
  finish(model, api) { model.lateLink = api.link({ aa: ${CONN_AA}, crcInit: 1 }, { replace: true }); model.lateUnlink = api.unlink(${CONN_AA}); },
};`);
const lateModel = buildModel(filePackets, { extensions: [late] });
assert.deepEqual([lateModel.lateLink, lateModel.lateUnlink, lateModel.dropOther, lateModel.dropOwn, lateModel.links.has(0x13572468), lateModel.links.get(CONN_AA).ext.name],
  [null, false, false, true, false, 'Connection'], 'link() only in discover(), unlink() only own links in discover()');
assert.deepEqual(late.errors, ['link() only works in discover()', 'unlink() only works in discover() and released()']);

const ltkUser = await loadExtension(`export default { name: 'LTK user', keys: [{ kind: 'ltk', parse: t => t }, { kind: 'shared', parse: t => t }] };`);
const sharedUser = await loadExtension(`export default { name: 'Shared user', keys: [{ kind: 'shared', parse: t => t }] };`);
assert.deepEqual(keyKinds([ltkUser, sharedUser]).map(k => [k.kind, k.ext.name]), [['shared', 'LTK user'], ['broadcastCode', 'BIG'], ['ltk', 'Connection']], 'built-in kinds win, then the first user extension');
assert.deepEqual([ltkUser.errors, sharedUser.errors], [["keys: kind 'ltk' is already declared by Connection"], ["keys: kind 'shared' is already declared by LTK user"]]);
assert.deepEqual(buildModel(filePackets, { extensions: [demo], keys: { demoKey: ['07', Uint8Array.of(7)] } }).demoKeys, [Uint8Array.of(7)], 'only Uint8Array keys reach api.keys');

const fake = await loadExtension(`export default { name: 'Fake', discover(model, api) { api.link({ aa: 0x13572468, crcInit: 0x5a, crc: { poly: 0x07, bits: 8 }, whitening: 0x2a }); } };`);
const rowTime = p => (p.t / 1e12).toFixed(12);
const exportRows = filePackets.map(p => ({ p, pdu: p.air.subarray(4), name: p.aa === ADV_AA ? (p.air[4] & 0xf) === 5 ? 'CONNECT_IND' : 'AUX_ADV_IND' : 'Packet' }));
const csv = ['"Depth","Time","Name","Data"', ...exportRows.map(r => `"0","${rowTime(r.p)}","${r.name}","${hex(r.pdu)}"`)].join('\n');
const xml = `<?xml version="1.0"?><Document>${exportRows.map(r => `<Item time="${rowTime(r.p)}" name="${r.name}" data="${Buffer.from(r.pdu).toString('base64')}"/>`).join('')}</Document>`;
const txt = exportRows.map(r => `${rowTime(r.p)};${r.name};${hex(whiten(r.pdu, rfToChannel(r.p.rf)))};`).join('\n');
for (const [format, text] of [['CSV', csv], ['XML', xml], ['TXT', txt]]) {
  const buf = new TextEncoder().encode(text);
  const demoPdus = packetList => buildModel(packetList, { extensions: [demo] }).items.filter(it => it.title === 'Demo PDU' && it.status === 'OK').map(it => [...it.payload]);
  assert.deepEqual(demoPdus(openExport(buf).packets), [], `${format}: without the extension the Demo access address is unknown`);
  const recovered = openExport(buf, { extensions: [demo] }).packets;
  assert.deepEqual(demoPdus(recovered), train.slice(0, 6).map(it => [...it.payload]), `${format}: Demo PDUs recovered with the extension's links`);
  assert.ok(!buildModel(recovered, { extensions: [demo] }).items.some(it => it.title === 'Demo Control'), `${format}: a CRC-8 link is not learned from an export`);
  assert.ok(!openExport(buf, { extensions: [demo, fake] }).packets.some(p => p.aa === 0x13572468), `${format}: a CRC-8 link steals no packets`);
}

const summary = m => m.items.map(it => [it.title, it.sub, it.status]);
assert.deepEqual(summary(build(filePackets)), summary(model), 'state is fresh on every build');
const livePackets = trace(true);
const liveModel = build(livePackets);
assert.deepEqual(summary(liveModel), summary(model), 'live packets arrive de-whitened with the link whitening');
assert.deepEqual(summary(build(openExport(new TextEncoder().encode(toTxt(livePackets, liveModel.links))).packets)), summary(model), 'TXT export keeps the link whitening');
const broken = await loadExtension(`export default {
  name: 'Broken',
  ad: () => ({ fields: 'not a list' }),
  discover(model, api) { api.link({ aa: 0x12345678, crcInit: 1 }); api.link({ aa: 0x0badcafe, crcInit: 1, crc: { poly: '0x1021', bits: 16 } }); },
  packet: () => 5,
  streams: () => ({}),
  lanes: () => [null, { label: 'no test' }],
  details: () => { throw new Error('no details'); },
  keys: [{ kind: 'broken', parse: () => { throw new Error('no parse'); } }],
};`);
const brokenModel = buildModel(filePackets, { extensions: [broken] });
assert.ok(brokenModel.items.length > 0 && !brokenModel.links.has(0x0badcafe), 'bad return values never break a trace');
assert.equal(brokenModel.lanes.length, buildModel(filePackets).lanes.length, 'lanes without a test are skipped');
assert.equal(broken.keys[0].parse('x'), null, 'a throwing key parser reads as an invalid key');
const unknownItem = brokenModel.items.find(it => it.title === 'Unknown access address');
assert.deepEqual(itemDetails(brokenModel, { ...unknownItem, ext: broken }, null).nodes.map(n => n.name), ['Link-Layer Information', 'Raw PDU'], 'a throwing details() falls back to the generic nodes');
assert.ok(['ad():', 'discover():', 'details():', 'keys.parse():'].every(hook => broken.errors.some(e => e.startsWith(hook))), broken.errors.join('; '));

console.log(`${model.items.length} items, ${train.length} Demo PDUs, ${watch.length} links watched`);

// Every advertiser gets a lane, those with a name first, the others in the order they were heard.
const adverts = Array.from({ length: 12 }, (_, i) => {
  const name = i === 9 ? [3, 0x09, 0x48, 0x69] : [], pdu = [0x42, 6 + name.length, i, 0, 0, 0, 0, 0xc0, ...name], air = Uint8Array.from([...le(ADV_AA, 4), ...withCrc(pdu, ADV_CRC_INIT)]);
  return { index: i, t: (i + 1) * 1e9, dur: airTimePs(0, air.length), rf: 0, flags: 0, sigA: 0, sigB: 0, aa: ADV_AA, fo: 0, phy: 0, air };
});
const crowd = buildModel(adverts).lanes.map(l => l.label);
assert.equal(crowd.length, 13, 'twelve advertisers and Undetermined');
assert.match(crowd[0], /^"Hi" /, 'the named one is first');
assert.match(crowd[1], /:00 /, 'then the first one heard');
assert.ok(!crowd.includes('No advertiser address'), 'no lane for packets that are not there');
console.log('ok');
