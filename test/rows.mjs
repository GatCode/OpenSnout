import assert from 'node:assert/strict';
import { listRows } from '../app/lib/rows.js';

// Two advertising events whose packets overlap in time, a connection with a failed packet, and an unknown packet.
const packet = (index, payload = [index]) => ({ index, t: index * 10, dur: 5, air: Uint8Array.from([0, 0, 0, 0, 0, payload.length, ...payload, 0, 0, 0]) });
const p = [packet(0), packet(1), packet(2, [0xab, 0xcd]), packet(3), packet(4), packet(5), packet(6)];
const item = (id, cat, title, packets, more = {}) => ({ id, cat, title, comm: '', app: 'LE-LL', status: 'OK', packets, primary: packets[0], t: packets[0].t, ...more });
const items = [
  item(0, 'adv', 'Event A', [p[0], p[2]], { advA: 'A' }),
  item(1, 'adv', 'Event B', [p[1], p[3]], { advA: 'B' }),
  item(2, 'conn', 'Data', [p[4], p[5]], { devs: ['A'] }),
  item(3, 'bg', 'Unknown access address', [p[6]], { status: 'Unknown' }),
];
const decoded = p.map((_, i) => (i < 4 ? { type: i < 2 ? 'ADV_EXT_IND' : 'AUX_ADV_IND' } : undefined));
const model = { items, decoded, crc: ['ok', 'ok', 'ok', 'ok', 'ok', 'bad', ''], plain: new Map([[4, Uint8Array.from([0, 0, 0, 0, 0, 1, 0xee])]]) };
const packets = opts => listRows(model, { packets: true, ...opts }).map(r => r.p.index);

const all = listRows(model, { packets: true });
assert.deepEqual(all.map(r => r.p.index), [0, 1, 2, 3, 4, 5, 6], 'every packet once, in time order, not item by item');
assert.deepEqual(all.map(r => r.dt), [null, 10, 10, 10, 10, 10, 10], 'the delta is to the row before');
assert.equal(all[2].it, items[0], 'each packet knows its item');
assert.deepEqual(packets({ filter: 'nobg' }), [0, 1, 2, 3, 4, 5]);
assert.deepEqual(packets({ filter: 'conn' }), [4, 5]);
assert.deepEqual(packets({ dev: 'A' }), [0, 2, 4, 5]);
assert.deepEqual(packets({ search: 'aux_adv' }), [2, 3], 'search matches the packet, not the others of its item');
assert.deepEqual(packets({ search: 'crc error' }), [5]);
assert.deepEqual(packets({ search: 'unknown' }), [6]);
assert.deepEqual(packets({ search: 'ab cd' }), [2]);
assert.deepEqual(packets({ search: 'ee' }), [4], 'search sees the decrypted payload');

const grouped = opts => listRows(model, opts).map(r => (r.p ? `${r.it.id}.${r.p.index}` : r.it.id));
assert.deepEqual(grouped({}), [0, 1, 2, 3]);
assert.deepEqual(grouped({ expanded: new Set([1]) }), [0, 1, '1.1', '1.3', 2, 3]);
assert.deepEqual(grouped({ search: 'aux_adv' }), [0, 1], 'an item matches by any of its packets');
assert.deepEqual(listRows(model, { expanded: new Set([0]) }).map(r => r.dt), [null, 0, 20, 10, 30, 20]);
console.log('ok');
