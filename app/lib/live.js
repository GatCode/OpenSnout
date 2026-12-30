import { ADV_AA, airTimePs, hex, rfToChannel } from './ble.js';
import { whiten, whitenWithSeed } from './export.js';
import { whiteningSeed } from './model.js';

export const BANDS = [
  { center: 2421, name: 'Low half', range: '2402–2440 MHz', channels: 'channels 37, 38 and 0–17' },
  { center: 2461, name: 'High half', range: '2442–2480 MHz', channels: 'channels 18–36 and 39' },
];

export function livePacket([t, rf, aa, phy, rssi, fo, airHex], index) {
  const air = Uint8Array.from(airHex.match(/../g), x => parseInt(x, 16));
  return { index, t, dur: airTimePs(phy, air.length), rf, flags: 0, sigA: 0, sigB: 0, aa: aa >>> 0, fo, phy, air, rssi, live: true };
}

export function watchList(model) {
  return [...model.links.values()].filter(l => l.aa !== ADV_AA && l.watch !== false)
    .map(l => ({ aa: l.aa, crcInit: l.crcInit >>> 0, crcPoly: l.crc.poly, crcBits: l.crc.bits, whitening: whiteningSeed(l) }));
}

const watchKey = w => `${w.aa}:${w.crcInit}:${w.crcPoly}:${w.crcBits}:${w.whitening}`;
/** What to ask the receiver for. It forgets a link that was silent for a minute, so links that can come back are asked for each time. */
export function linksToAsk(model, sent) {
  return watchList(model).filter(w => { const l = model.links.get(w.aa); return !(l.conn || l.cis) || !sent.has(watchKey(w)); });
}
export const markSent = (list, sent) => { for (const w of list) sent.add(watchKey(w)); };

const onAir = (p, links) => {
  const link = links.get(p.aa), seed = link ? whiteningSeed(link) : null, bytes = p.air.subarray(4);
  return seed === null ? whiten(bytes, rfToChannel(p.rf)) : whitenWithSeed(bytes, seed);
};

export function toTxt(packets, links = new Map()) {
  const rows = [...packets].sort((a, b) => a.t - b.t)
    .map(p => `${(p.t / 1e12).toFixed(9)}; aa=${p.aa.toString(16).padStart(8, '0')} rf=${p.rf} phy=${p.phy}; ${hex(onAir(p, links))};`);
  return `${rows.join('\n')}\n`;
}
