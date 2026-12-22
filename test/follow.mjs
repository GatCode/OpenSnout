import assert from 'node:assert/strict';
import { Follow, remember, restore, rowIndex } from '../app/lib/follow.js';

const f = new Follow();
assert.equal(f.follows(true), true, 'follows at the end');
assert.equal(f.follows(false), false, 'stays when away from the end');
f.placed(100); f.hold();
assert.equal(f.follows(true), false, 'a selection holds the view, even at the end');
f.scrolled(100, true);
assert.equal(f.follows(true), false, 'the scroll event of a move the app made does not release it');
f.scrolled(80, true);
assert.equal(f.follows(true), false, 'scrolling back does not release it');
f.scrolled(90, false);
assert.equal(f.follows(true), false, 'scrolling forward, but not to the end, does not release it');
f.scrolled(120, true);
assert.equal(f.follows(true), true, 'scrolling forward to the end follows again');
f.hold(); f.release();
assert.equal(f.follows(true), true, 'a new capture follows');

// Items as buildModel gives them: the id is the position.
const model = list => list.map(([t, title, ...packets], id) => ({ id, t, title, packets: packets.map(t => ({ t })) }));
const rowsOf = (items, expanded) => items.flatMap(it => [{ it, t: it.t }, ...(expanded.has(it.id) ? it.packets.map(p => ({ it, p, t: p.t })) : [])]);
const before = model([[10, 'A', 10], [20, 'B', 20], [30, 'L2CAP (incomplete)', 30, 31], [40, 'D', 40]]);
const expanded = new Set([2]), rows = rowsOf(before, expanded);
const sel = { it: before[2], p: before[2].packets[1], t: 31 };

// The window slides (A leaves), C gets its real title and more packets, E arrives.
const after = model([[20, 'B', 20], [30, 'ATT Read Request', 30, 31, 32], [40, 'D', 40], [50, 'E', 50]]);
const keep = remember(before, { sel, expanded, topRow: rows[2] });
const now = restore(after, keep), nowRows = rowsOf(after, now.expanded);
assert.deepEqual([...now.expanded], [1], 'the open item stays open under its new id, and no other opens');
assert.equal(now.sel.it, after[1], 'the selection survives a new title');
assert.equal(now.sel.p, after[1].packets[1], 'and keeps its packet');
assert.equal(rowIndex(nowRows, rows[2]), 1, 'the top row is found again');
assert.equal(rowIndex(nowRows, rows[4]), 3, 'also when it is a packet of an open item');
assert.equal(rowIndex(nowRows, rows[0]), 0, 'a top row that left the window gives the first row');
assert.equal(rowIndex(rowsOf(after.filter(i => i.t !== 30), new Set()), rows[2]), 1, 'a hidden top row gives the next later row');
assert.equal(rowIndex([], rows[2]), 0, 'an empty list gives 0');
assert.equal(rowIndex(nowRows, undefined), 0, 'no top row gives 0');

const gone = restore(after.slice(2), keep);
assert.equal(gone.sel, null, 'a selection that left the window is dropped');
assert.equal(gone.expanded.size, 0);
assert.equal(restore(after, remember(before, { sel: null, expanded: new Set(), topRow: undefined })).sel, null, 'nothing selected stays so');
const whole = restore(after, remember(before, { sel: { it: before[1], t: 20 }, expanded, topRow: undefined }));
assert.deepEqual([whole.sel.it, whole.sel.p], [after[0], null], 'a selected item has no packet');
console.log('follow: ok');
