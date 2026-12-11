import { F, checkCrc, hex2, locationText, mostCommon, u16, u24, u32 } from '../../lib/ble.js';
import { ccmDecrypt, ivForAccessAddress, linkNonce } from '../../lib/crypto.js';
import { DATA_HEADER_AAD_MASK, INTERVAL_UNIT_US, MIC_LENGTH, NEW_SUBEVENT_GAP_PS, PS_PER_US, aaHex, decodeLinkPacket, dirText, finishGroup, linkItems, linkTracking, nextDirection } from '../../lib/conn.js';
import { copiesNode, linkLayerPacketNode, node } from '../../lib/format.js';

const LL_CIS_REQ = 0x1f;
const LL_CIS_IND = 0x21;
const LL_CIS_TERMINATE_IND = 0x22;

const CIS_COUNTER_SEARCH_LIMIT = 4000;
const CIS_SYNCED_COUNTER_OFFSETS = [0, 1, -1, 2, -2];
const CIS_SUBEVENT_PHASE = 0.25;

const INFERRED_CIS_SAMPLE_LIMIT = 400;
const INFERRED_CIS_MIN_PACKETS = 20;
const INFERRED_CIS_MIN_GOOD_CRCS = 2;
const INFERRED_CIS_EVENT_GAP_PS = 2000 * PS_PER_US;

const CIS_HEADER_NAMES = ['Unframed (end or complete)', 'Unframed (start or continuation)', 'Framed', '?'];

const cisTracking = () => ({ ...linkTracking(), synced: {}, events: new Map() });
const cisName = cis => `CIS${cis.inferred ? '' : ` ${cis.cisId}`}`;
const snapshotAses = conn => Object.values(conn.ases).map(a => ({ ...a, codec: a.codec && { ...a.codec } }));

function cisState(api) {
  return (api.state.cis ||= { list: [], requests: new Map() });
}

function cisRequest(b) {
  return {
    cigId: b[1], cisId: b[2], phyCtoP: b[3], phyPtoC: b[4],
    maxSduCtoP: u16(b, 5) & 0xfff, framed: !!(b[6] & 0x80), maxSduPtoC: u16(b, 7) & 0xfff,
    sduIntervalCtoP: u24(b, 9) & 0xfffff, sduIntervalPtoC: u24(b, 12) & 0xfffff,
    maxPduCtoP: u16(b, 15), maxPduPtoC: u16(b, 17), nse: b[19], subIntervalUs: u24(b, 20),
    bnCtoP: b[23] & 0xf, bnPtoC: b[23] >> 4, ftCtoP: b[24], ftPtoC: b[25], isoIntervalUs: u16(b, 26) * INTERVAL_UNIT_US,
  };
}

function llcp(b, conn, p, api) {
  const op = b[0], fields = [], state = cisState(api);
  const field = (n, v, off, len) => fields.push(F(n, v, off - 1, len));
  if (op === LL_CIS_REQ && b.length >= 36) {
    const c = cisRequest(b);
    state.requests.set(conn, c);
    field('CIG ID', c.cigId, 1, 1); field('CIS ID', c.cisId, 2, 1); field('PHY C to P', c.phyCtoP, 3, 1); field('PHY P to C', c.phyPtoC, 4, 1);
    field('Max SDU C to P', c.maxSduCtoP, 5, 2); field('Framed', c.framed, 6, 1); field('Max SDU P to C', c.maxSduPtoC, 7, 2);
    field('SDU Interval C to P', `${c.sduIntervalCtoP} µs`, 9, 3); field('SDU Interval P to C', `${c.sduIntervalPtoC} µs`, 12, 3);
    field('Max PDU C to P', c.maxPduCtoP, 15, 2); field('Max PDU P to C', c.maxPduPtoC, 17, 2); field('NSE', c.nse, 19, 1);
    field('Sub Interval', `${c.subIntervalUs} µs`, 20, 3); field('BN C to P', c.bnCtoP, 23, 1); field('BN P to C', c.bnPtoC, 23, 1);
    field('FT C to P', c.ftCtoP, 24, 1); field('FT P to C', c.ftPtoC, 25, 1); field('ISO Interval', `${c.isoIntervalUs / 1000} ms`, 26, 2);
    field('CIS Offset Min', `${u24(b, 28)} µs`, 28, 3); field('CIS Offset Max', `${u24(b, 31)} µs`, 31, 3); field('connEventCount', u16(b, 34), 34, 2);
    return { title: 'LL_CIS_REQ', fields };
  }
  if (op === LL_CIS_IND && b.length >= 16) {
    const aa = u32(b, 1);
    field('Access Address', `0x${aaHex(aa)}`, 1, 4); field('CIS Offset', `${u24(b, 5)} µs`, 5, 3);
    field('CIG Sync Delay', `${u24(b, 8)} µs`, 8, 3); field('CIS Sync Delay', `${u24(b, 11)} µs`, 11, 3); field('connEventCount', u16(b, 14), 14, 2);
    const request = state.requests.get(conn);
    if (request) {
      const cis = { ...request, aa, t: p.t, cisOffsetUs: u24(b, 5), conn, id: state.list.length, ...cisTracking() };
      cis.iv = conn.iv ? ivForAccessAddress(conn.iv, cis.aa) : null;
      cis.w = conn.key;
      cis.ases = snapshotAses(conn);
      state.list.push(cis);
    }
    return { title: 'LL_CIS_IND', fields };
  }
  if (op === LL_CIS_TERMINATE_IND && b.length >= 4) {
    field('CIG ID', b[1], 1, 1); field('CIS ID', b[2], 2, 1); field('Error Code', `0x${hex2(b[3])}`, 3, 1);
    return { title: 'LL_CIS_TERMINATE_IND', fields };
  }
  return null;
}

function estimateIsoIntervalUs(ps) {
  const eventStarts = ps.filter((p, i) => i === 0 || p.t - ps[i - 1].t > INFERRED_CIS_EVENT_GAP_PS).map(p => p.t);
  const unitPs = INTERVAL_UNIT_US * PS_PER_US;
  const spacings = eventStarts.slice(1).map((t, i) => Math.round((t - eventStarts[i]) / unitPs) * INTERVAL_UNIT_US).filter(g => g > 0).sort((x, y) => x - y);
  return spacings[Math.floor(spacings.length / 4)];
}

function inferCisFromCrcSeed(model, list) {
  const unclaimed = new Map(), found = [];
  for (const p of model.packets) {
    if (model.links.has(p.aa)) continue;
    let ps = unclaimed.get(p.aa);
    if (!ps) unclaimed.set(p.aa, (ps = []));
    if (ps.length < INFERRED_CIS_SAMPLE_LIMIT) ps.push(p);
  }
  for (const [aa, ps] of unclaimed) {
    if (ps.length < INFERRED_CIS_MIN_PACKETS) continue;
    for (const conn of model.conns) {
      if (ps[0].t < conn.t) continue;
      const good = ps.slice(0, INFERRED_CIS_MIN_PACKETS).filter(p => checkCrc(p.air, conn.crcInit) === 'ok').length;
      if (good < INFERRED_CIS_MIN_GOOD_CRCS) continue;
      const isoIntervalUs = estimateIsoIntervalUs(ps) || conn.intervalUs;
      const cis = { aa, conn, t: ps[0].t, inferred: true, cigId: '?', cisId: '?', isoIntervalUs, bnCtoP: 1, bnPtoC: 1, id: list.length, ...cisTracking(), w: null };
      list.push(cis);
      found.push(cis);
      break;
    }
  }
  return found;
}

function decryptCis(cis, dir, event, header, data, inf) {
  const bn = dir === 'C' ? cis.bnCtoP : cis.bnPtoC;
  const synced = cis.synced[dir];
  const expected = synced ? synced.ctr + (event - synced.event) * bn : 0;
  const offsets = synced ? CIS_SYNCED_COUNTER_OFFSETS : Array.from({ length: CIS_COUNTER_SEARCH_LIMIT }, (_, i) => i);
  for (const offset of offsets) {
    const ctr = expected + offset;
    if (ctr < 0) continue;
    const pt = ccmDecrypt(cis.w, linkNonce(ctr, dir === 'C', cis.iv), header & DATA_HEADER_AAD_MASK, data);
    if (pt) { cis.synced[dir] = { ctr, event }; inf.mic = 'ok'; return pt; }
  }
  inf.mic = 'fail';
  return null;
}

function cisPacket(p, cis, model, info) {
  const crcState = (model.crc[p.index] = checkCrc(p.air, cis.conn.crcInit));
  const dir = nextDirection(cis, p, NEW_SUBEVENT_GAP_PS);
  if (cis.t0 === undefined && dir === 'C') cis.t0 = p.t;
  const event = Math.round((p.t - cis.t0) / (cis.isoIntervalUs * PS_PER_US) - CIS_SUBEVENT_PHASE);
  const inf = { cis, dir, crc: crcState, event };
  info.set(p.index, inf);
  if (crcState !== 'ok') return;
  const a = p.air, h = a[4], len = a[5];
  const llid = h & 3, sn = (h >> 3) & 1;
  Object.assign(inf, { llid, len, sn, nesn: (h >> 2) & 1, cie: (h >> 4) & 1, npi: (h >> 6) & 1 });
  inf.retrans = cis.sn[dir] === sn;
  cis.sn[dir] = sn;
  if (!len || inf.npi) return;
  let plain = a.subarray(6, 6 + len);
  if (cis.inferred && cis.conn.encrypting !== false && cis.conn.keys !== undefined) { inf.encrypted = true; inf.mic = null; return; }
  if (cis.w) {
    inf.encrypted = true;
    if (inf.retrans && cis.prevPlain[dir]) plain = cis.prevPlain[dir];
    else {
      plain = decryptCis(cis, dir, event, h, a.subarray(6, 6 + len), inf);
      if (!plain) return;
    }
    cis.prevPlain[dir] = plain;
  }
  inf.plain = plain;
}

function cisPackets(model, list, info) {
  const byAa = new Map();
  for (const cis of list) byAa.set(cis.aa, [...(byAa.get(cis.aa) || []), cis]);
  for (const p of model.packets) {
    const cis = byAa.get(p.aa)?.findLast(c => p.t >= c.t);
    if (cis) cisPacket(p, cis, model, info);
  }
}

function cisPacketItem(p, ci, st, base, group, api) {
  if (st.event !== ci.event) { st.event = ci.event; st.sdu = {}; }
  const data = ci.crc === 'ok' && ci.len > 0 && !ci.npi;
  let it = st.sdu[ci.dir];
  if (data && !it) {
    it = st.sdu[ci.dir] = api.item(p, { ...base, cat: 'iso', app: 'ISOC', title: 'ISOC SDU', dir: ci.dir, copies: 0, good: 0, status: ci.plain ? 'OK' : 'Encrypted' });
    it.payload = ci.plain || null;
    it.size = ci.plain ? ci.plain.length : ci.len - (ci.encrypted ? MIC_LENGTH : 0);
    if (!ci.plain && ci.encrypted) it.cipher = p.air.subarray(6, 6 + it.size);
    it.primary = p;
    st.group = null;
  } else if (data || ci.crc !== 'ok') {
    if (it) api.add(it, p); else { group('cisbad', 'CIS Packets with errors'); return; }
  } else {
    const host = st.sdu.C || st.sdu.P;
    if (host) api.add(host, p); else group('cisempty', 'Empty CIS Packets');
    return;
  }
  if (data && ci.dir === it.dir) { it.copies++; it.good++; }
  if (it.copies > 1) it.retries = it.copies - 1;
}

function cisHeader(h, len) {
  return [F('LLID', CIS_HEADER_NAMES[h & 3], 4, 1), F('NESN', (h >> 2) & 1, 4, 1), F('SN', (h >> 3) & 1, 4, 1), F('CIE', (h >> 4) & 1, 4, 1), F('NPI', (h >> 6) & 1, 4, 1), F('Length', len, 5, 1)];
}

function cisCodec(cis, dir) {
  const ases = (cis.ases || Object.values(cis.conn.ases)).filter(a => a.cigId === cis.cigId && a.cisId === cis.cisId && a.codec);
  const peripheralSinkReceives = dir === 'C';
  const ase = ases.find(a => a.sink === peripheralSinkReceives) || ases.find(a => a.sink === undefined) || null;
  return ase ? { ...ase.codec, aseId: ase.id, allocationText: locationText(ase.codec.allocation) } : null;
}

function cisInfo(cis) {
  if (cis.inferred) return [node('CIS parameters', 'Unknown: LL_CIS_IND is encrypted and the trace has no key'), node('ISO Interval (estimated)', `${cis.isoIntervalUs / 1000} ms`)];
  return [node('CIG ID', cis.cigId), node('CIS ID', cis.cisId), node('ISO Interval', `${cis.isoIntervalUs / 1000} ms`), node('NSE', cis.nse), node('Sub Interval', `${cis.subIntervalUs} µs`),
    node('BN C to P / P to C', `${cis.bnCtoP} / ${cis.bnPtoC}`), node('FT C to P / P to C', `${cis.ftCtoP} / ${cis.ftPtoC}`), node('Max SDU C to P / P to C', `${cis.maxSduCtoP} / ${cis.maxSduPtoC}`),
    node('SDU Interval C to P', `${cis.sduIntervalCtoP} µs`), node('Framed', cis.framed ? 'Yes' : 'No')];
}

export default {
  name: 'CIS',
  about: 'Connected Isochronous Streams: CIS parameters from LL_CIS_REQ / LL_CIS_IND (seen through llcp()), CIS found from the connection CRC seed when LL_CIS_IND is encrypted, CIS PDUs with decryption, ISOC SDUs, CIS audio streams and timing lanes.',
  llcp({ opcode, data, conn, packet }, api) {
    return llcp(Uint8Array.of(opcode, ...data), conn, packet, api);
  },
  discover(model, api) {
    const { list } = cisState(api), info = new Map();
    Object.assign(api.state, { model, info, linkState: new Map() });
    model.cisList = list;
    for (const cis of list) api.link({ aa: cis.aa, crcInit: cis.conn.crcInit, cis, intervalUs: cis.isoIntervalUs });
    cisPackets(model, list, info);
    const inferred = inferCisFromCrcSeed(model, list);
    for (const cis of inferred) api.link({ aa: cis.aa, crcInit: cis.conn.crcInit, cis, intervalUs: cis.isoIntervalUs });
    cisPackets(model, inferred, info);
  },
  released(link, model, api) {
    const gone = model.cisList.filter(cis => cis.aa === link.aa || cis.conn.aa === link.aa);
    model.cisList = model.cisList.filter(cis => !gone.includes(cis));
    for (const cis of gone) if (cis.aa !== link.aa) api.unlink(cis.aa);
  },
  packet(p, link, api) {
    const ci = api.state.info.get(p.index);
    if (!ci) return null;
    if (ci.crc === 'ok') decodeLinkPacket(p, ci, ci.cis.conn, cisHeader(p.air[4], p.air[5]), 'CIS PDU', api);
    const { st, base, group } = linkItems(p, ci, ci.cis.conn, ci.cis, api);
    cisPacketItem(p, ci, st, base, group, api);
  },
  finish(model) {
    for (const it of model.items) {
      if (!it.cis) continue;
      if (it.cat === 'iso') it.sub = `${it.size} bytes${it.cis.inferred ? '' : `, CIS ${it.cis.cisId}`}, ${it.dir === 'C' ? 'C→P' : 'P→C'}`;
      if (!it.kind) continue;
      finishGroup(it);
      if (it.kind === 'cisbad') it.status = 'CRC error';
    }
  },
  details(it, p, api) {
    if (p || it.cat !== 'iso') return null;
    const model = api.state.model, nodes = [copiesNode(model, it)];
    const packetNode = linkLayerPacketNode(model, it);
    if (packetNode) nodes.push(packetNode);
    nodes.push({ ...node('ISOC SDU', `CIS ${it.cis.cisId}, ${dirText(it.dir)}`, -1, 0, [node('Information', '', -1, 0, cisInfo(it.cis))]), audio: true });
    return nodes;
  },
  streams(model, api) {
    const out = [];
    for (const cis of model.cisList) {
      for (const dir of ['C', 'P']) {
        const items = model.items.filter(it => it.cat === 'iso' && it.cis === cis && it.dir === dir);
        if (!items.length) continue;
        const codec = cisCodec(cis, dir) || {};
        const sizes = items.filter(it => it.payload).map(it => it.payload.length);
        const c = cis.conn, [from, to] = dir === 'C' ? [c.central, c.peripheral] : [c.peripheral, c.central];
        out.push({
          key: `cis:${cis.aa}:${dir}`, cis, dir, items,
          label: `${aaHex(cis.aa)} ${cisName(cis)} ${dir === 'C' ? 'C→P' : 'P→C'}`,
          source: `${api.label(from)} → ${api.label(to)}`,
          allocation: codec.allocation,
          declared: codec.sampleRate ? { ...codec, codecName: codec.codecName || 'LC3' } : {},
          codecLabel: `CIS, ${codec.sampleRate ? codec.codecName || 'LC3' : 'no ASCS codec'}`,
          declaredFrom: 'ASCS',
          observed: { sduBytes: mostCommon(sizes) || (dir === 'C' ? cis.maxSduCtoP : cis.maxSduPtoC), sduIntervalUs: (dir === 'C' ? cis.sduIntervalCtoP : cis.sduIntervalPtoC) || cis.isoIntervalUs },
          isoIntervalUs: cis.isoIntervalUs,
          encryptedNote: 'This CIS is encrypted and the trace stores no key for its connection, so the audio cannot be decoded.',
        });
      }
    }
    return out;
  },
  lanes(model) {
    return model.cisList.map(cis => ({ label: `${aaHex(cis.aa)} ${cisName(cis)}`, sub: `Connection 0x${aaHex(cis.conn.aa)}`, group: `connection:${cis.conn.aa}`, test: it => it.cis === cis }));
  },
};
