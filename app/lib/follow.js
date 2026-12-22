// Live capture: when a view follows new packets, and how the list keeps its place while the model is rebuilt.
// Item ids are positions, which move as the live window slides, and titles can change when more packets arrive.
// So everything here is found again by its start time.

export class Follow {
  held = false;
  pos = 0;
  // A selection holds the view still.
  hold() { this.held = true; }
  release() { this.held = false; }
  // The app moved the view itself, so the scroll event that comes next is not the user's.
  placed(pos) { this.pos = pos; }
  // Scrolling forward to the end follows again.
  scrolled(pos, atEnd) {
    if (pos > this.pos && atEnd) this.held = false;
    this.pos = pos;
  }
  follows(atEnd) { return !this.held && atEnd; }
}

// What to find again after a rebuild: the selection, the open items and the row at the top.
export const remember = (items, { sel, expanded, topRow }) => ({ sel, topRow, open: new Set(items.filter(i => expanded.has(i.id)).map(i => i.t)) });

export function restore(items, { sel, open }) {
  const it = sel && items.find(i => i.t === sel.it.t);
  return {
    sel: it ? { it, p: it.packets.find(q => q.t === sel.p?.t) || null, t: it.t } : null,
    expanded: new Set(items.filter(i => open.has(i.t)).map(i => i.id))
  };
}

// Where the row is now. If it has left, the first later row.
export function rowIndex(rows, row) {
  if (!row) return 0;
  const exact = rows.findIndex(r => r.it.t === row.it.t && r.p?.t === row.p?.t);
  return Math.max(0, exact >= 0 ? exact : rows.findIndex(r => (row.p || !r.p) && r.t >= row.t));
}
