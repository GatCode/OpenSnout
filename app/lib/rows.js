// The rows of the list: items, with the packets of the open ones below them, or every packet on its own.
import { hex } from './ble.js';
import { crcText } from './format.js';

function inFilter(it, dev, filter) {
  if (filter === 'nobg' && it.cat === 'bg') return false;
  if (filter === 'iso' && it.cat !== 'iso') return false;
  if (filter === 'conn' && it.cat !== 'conn' && it.cat !== 'iso') return false;
  if (filter === 'adv' && it.cat !== 'adv' && it.cat !== 'periodic') return false;
  return !dev || it.advA === dev || !!it.devs?.includes(dev);
}

export function packetName(model, it, p) {
  const d = model.decoded[p.index];
  return d?.type || d?.title || (it.cat === 'iso' ? 'ISO PDU' : it.cat === 'bg' ? it.title : 'Packet');
}
// The CRC of an unknown link cannot be checked, so its status is that of the item.
export const packetStatus = (model, it, p) => (model.crc[p.index] ? crcText(model.crc[p.index]) : it.status);
// Decrypted where the keys are known.
export const packetPayload = (model, p) => (model.plain.get(p.index) || p.air).subarray(6, 6 + p.air[5]);

function itemText(model, it) {
  // PDU types (ADV_EXT_IND, AUX_ADV_IND, ...) of the row's packets, so they can be searched too; cached per row.
  it.pduTypes ??= [...new Set((it.packets || [it.primary]).map(p => p && model.decoded[p.index]?.type).filter(t => typeof t === 'string'))].join(' ');
  return `${it.title} ${it.sub || ''} ${it.comm} ${it.status} ${it.app} ${it.pduTypes} ${it.payload ? hex(it.payload) : ''}`;
}
const packetText = (model, it, p) => `${packetName(model, it, p)} ${it.sub || ''} ${it.comm} ${packetStatus(model, it, p)} ${it.app} ${hex(packetPayload(model, p))}`;

export function listRows(model, { search = '', dev = '', filter = 'all', expanded = new Set(), packets = false }) {
  const words = search.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const matches = text => { const t = text.toLowerCase(); return words.every(w => t.includes(w)); };
  const items = model.items.filter(it => inFilter(it, dev, filter)), rows = [];
  let prev = null;
  const add = row => { rows.push({ ...row, dt: prev === null ? null : row.t - prev }); prev = row.t; };
  if (packets) {
    const all = items.flatMap(it => it.packets.map(p => ({ it, p, t: p.t }))).sort((a, b) => a.p.index - b.p.index);
    for (const row of all) if (!words.length || matches(packetText(model, row.it, row.p))) add(row);
    return rows;
  }
  for (const it of items) {
    if (words.length && !matches(itemText(model, it))) continue;
    add({ it, t: it.t });
    if (!expanded.has(it.id)) continue;
    let t = it.t;
    for (const p of it.packets) { rows.push({ it, p, t: p.t, dt: p.t - t }); t = p.t; }
  }
  return rows;
}
