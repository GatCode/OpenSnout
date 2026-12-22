import { ADV_AA, ADV_CRC_INIT, checkCrc, decodeAdv, isPrimaryRf, rfToChannel } from '../../lib/ble.js';
import { pduNode } from '../../lib/format.js';

const ADV_EVENT_PS = 15e9;
const EXTENDED_ADVERTISING_TYPES = new Set(['AUX_ADV_IND', 'ADV_EXT_IND', 'AUX_SCAN_RSP', 'AUX_CHAIN_IND']);
const SCAN_TYPES = new Set(['SCAN_REQ', 'AUX_SCAN_REQ', 'SCAN_RSP']);
const PDU_TYPE_MASK = 0x0f;

export const communication = (model, api, a) => (a ? `${model.bigs?.some(b => b.advA === a) ? 'Central: ' : ''}${api.label(a)}` : '');

function decodeAdvertising(api, p, sync, ad) {
  const own = sync ? null : api.dispatch('advPdu', { type: p.air[4] & PDU_TYPE_MASK, air: p.air, packet: p })?.result;
  return own ? { ...own, type: own.type ?? own.title } : decodeAdv(p.air, p.rf, sync, ad);
}

function decodeWithAdHooks(model, api, p, sync) {
  return decodeAdvertising(api, p, sync, x => {
    const r = api.dispatch('ad', { ...x, packet: p });
    if (!r) return null;
    model.ads.push({ ext: r.ext, type: x.type, where: x.where, packet: p, adv: x.adv, info: r.result.info });
    if (r.result.tag) api.state.tags.set(p.index, [...new Set([...(api.state.tags.get(p.index) || []), r.result.tag])]);
    return r.result;
  });
}

function advertisingPacket(p, api) {
  const { model, openAdv } = api.state, i = p.index, crc = model.crc[i];
  if (crc !== 'ok') {
    api.item(p, { cat: 'bg', title: crc === 'bad' ? 'Invalid CRC' : 'Truncated packet', sub: `ch ${rfToChannel(p.rf)}`, app: 'LE-LL', comm: '', status: crc === 'bad' ? 'CRC error' : 'Truncated' });
    return;
  }
  const d = model.decoded[i];
  const primary = isPrimaryRf(p.rf);
  const key = EXTENDED_ADVERTISING_TYPES.has(d.type) ? `ext:${d.adi}` : `adv:${d.advA}`;
  const open = openAdv.get(key);
  if (open && p.t - open.t < ADV_EVENT_PS && (d.type !== open.type || !primary || open.channels.has(p.rf) === false)) {
    api.add(open, p);
    open.channels.add(p.rf);
    if (d.type === 'AUX_ADV_IND' && d.advA) Object.assign(open, { advA: d.advA, title: 'Advertisement', comm: communication(model, api, d.advA) });
    return;
  }
  if (SCAN_TYPES.has(d.type)) {
    const host = openAdv.get(`adv:${d.advA}`);
    if (host && p.t - host.t < ADV_EVENT_PS) { api.add(host, p); return; }
  }
  const it = api.item(p, { cat: 'adv', type: d.type, title: d.type === 'AUX_ADV_IND' ? 'Advertisement' : d.title, advA: d.advA, app: 'LE-LL', comm: communication(model, api, d.advA), channels: new Set([p.rf]) });
  openAdv.set(key, it);
}

function periodicPacket(p, s, api) {
  const { model } = api.state;
  if (model.crc[p.index] !== 'ok') {
    api.item(p, { cat: 'bg', title: model.crc[p.index] === 'short' ? 'Periodic (truncated)' : 'Periodic (CRC error)', app: 'LE-LL', comm: communication(model, api, s.advA), status: model.crc[p.index] === 'short' ? 'Truncated' : 'CRC error' });
    return;
  }
  const d = model.decoded[p.index];
  api.item(p, { cat: 'periodic', type: d.type, title: 'Periodic', sub: (api.state.tags.get(p.index) || []).join(', '), advA: s.advA, app: 'LE-LL', comm: communication(model, api, s.advA) });
}

export default {
  name: 'Advertising',
  about: 'Advertising channel packets and periodic advertising trains: PDU types (offered to every extension\'s advPdu() first), AD structures (offered to every extension\'s ad() first), device names, advertising events and the advertiser timing lanes.',
  discover(model, api) {
    const { crc, decoded } = model;
    const syncs = (model.syncs = new Map());
    Object.assign(api.state, { model, openAdv: new Map(), tags: new Map() });
    api.link({ aa: ADV_AA, crcInit: ADV_CRC_INIT });
    const adiOwner = new Map();
    for (const p of model.packets) {
      if (p.aa !== ADV_AA) continue;
      crc[p.index] = checkCrc(p.air, ADV_CRC_INIT);
      if (crc[p.index] !== 'ok') continue;
      const d = decodeWithAdHooks(model, api, p, false);
      decoded[p.index] = d;
      if (d.adi !== undefined && d.adi !== null) {
        if (d.advA) adiOwner.set(d.adi, { advA: d.advA, txRandom: d.txRandom });
        else if (adiOwner.has(d.adi)) Object.assign(d, adiOwner.get(d.adi), { advAFromAdi: true });
      }
      const dev = api.device(d.advA, d.txRandom);
      if (dev) {
        dev.packets++;
        if (d.name) dev.name = d.name;
        if (d.broadcastId !== null && d.broadcastId !== undefined) dev.broadcastId = d.broadcastId;
      }
      if (d.syncInfo && !syncs.has(d.syncInfo.aa)) syncs.set(d.syncInfo.aa, { crcInit: d.syncInfo.crcInit, advA: d.advA, adi: d.adi, interval: d.syncInfo.intervalMs });
    }
    for (const [aa, s] of syncs) api.link({ aa, crcInit: s.crcInit, sync: s });
    for (const p of model.packets) {
      const s = syncs.get(p.aa);
      if (!s) continue;
      crc[p.index] = checkCrc(p.air, s.crcInit);
      if (crc[p.index] === 'ok') decoded[p.index] = decodeWithAdHooks(model, api, p, true);
    }
  },
  details(it, p, api) {
    const packet = p || it.primary, { model } = api.state, sync = model.syncs.has(packet.aa);
    if (model.decoded[packet.index] || (packet.aa !== ADV_AA && !sync)) return null;
    return [pduNode(packet, decodeAdvertising(api, packet, sync, x => api.dispatch('ad', { ...x, packet })?.result), model.crc[packet.index])];
  },
  packet(p, link, api) {
    if (link.sync) periodicPacket(p, link.sync, api);
    else advertisingPacket(p, api);
  },
  finish(model) {
    const nameOf = a => (a ? model.devices.get(a)?.name : null);
    for (const it of model.items) {
      if (it.cat !== 'adv' && it.cat !== 'periodic') continue;
      const d = model.decoded[it.primary.index];
      it.pdu = d;
      if (d?.fields) it.payload = it.primary.air.subarray(6, Math.min(6 + it.primary.air[5], it.primary.air.length));
      if (it.cat === 'adv') it.sub = nameOf(it.advA) ? `"${nameOf(it.advA)}" ${it.advA}` : it.advA || '';
      else it.sub = [nameOf(it.advA) && `"${nameOf(it.advA)}"`, it.sub].filter(Boolean).join(' ');
      delete it.channels;
    }
  },
  lanes(model) {
    const taken = new Set(model.bigs?.map(b => b.advA));
    const isAdvertising = it => it.cat === 'adv' || it.cat === 'periodic', heard = new Set();
    let anonymous = false;
    for (const it of model.items) if (isAdvertising(it)) { if (!it.advA) anonymous = true; else if (!taken.has(it.advA)) heard.add(it.advA); }
    const named = a => (model.devices.get(a)?.name ? 1 : 0);
    return [
      // Otherwise in the order they were heard, not by packet count: rows would swap places during a live capture.
      ...[...heard].sort((x, y) => named(y) - named(x)).map(a => ({ label: model.devices.get(a)?.label ?? a, sub: 'Advertising', test: it => it.advA === a && isAdvertising(it) })),
      ...(anonymous ? [{ label: 'No advertiser address', sub: 'Advertising', test: isAdvertising }] : []),
    ];
  },
};
