import { openBtt, readLtks, isBtt } from './lib/btt.js';
import { openExport } from './lib/export.js';
import { buildModel, keyKinds, keyList } from './lib/model.js';
import { hex, PHY } from './lib/ble.js';
import { itemDetails } from './lib/details.js';
import { chOf, fmtT } from './lib/format.js';
import { audioStreams, frameReport, lc3File, presetExtension, resolveCodec, routeTracks, streamFrames, streamKind, wav } from './lib/audio.js';
import { CONCEALED, IDLE, MUTED, RECEIVED, loadLc3, markIdle } from './lib/lc3.js';
import extensions, { files as extFiles } from './ext/index.js';
import { loadExtension, TEMPLATE } from './lib/userext.js';
import { BANDS, livePacket, watchList, toTxt } from './lib/live.js';
import { Follow, remember, restore, rowIndex } from './lib/follow.js';
import { listRows, packetName, packetPayload, packetStatus } from './lib/rows.js';
import { isSnout, readSnout, writeSnout } from './lib/snout.js';
import { isPcap, readPcap, toPcap } from './lib/pcap.js';
import { FIRMWARE_URL, boardFirmware, fileStore, firmwareParts, usableVersions } from './lib/firmware.js';

const $ = id => document.getElementById(id);
const ROW = 22;
const esc = s => String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
const int = v => (Number.isInteger(v) ? v : -1);
const nextFrame = () => new Promise(r => requestAnimationFrame(() => setTimeout(r)));

const S = {
  model: null, rows: [], expanded: new Set(), sel: null, pktItem: [], streams: [], decoded: [],
  traceEnd: 0, cursorT: null, playT: 0, fileName: '', lc3: null, mute: new Set(), route: {},
  gapsSilent: localStorage.getItem('opensnout.plc') === 'silent',
};
const FRAME_STRIP_PX = 5;

const payloadText = u8 => (u8 && u8.length ? `${u8.length} byte${u8.length > 1 ? 's' : ''} (${hex(u8, 0, Math.min(8, u8.length))}${u8.length > 8 ? ' …' : ''})` : '');
const status = msg => { $('status').textContent = msg; };
const gainLin = () => 10 ** (+$('gain').value / 20);
let C = {};
const probe = document.createElement('i');
const loadColors = () => {
  document.body.append(probe);
  C = Object.fromEntries(['text2', 'text3', 'grid', 'sep', 'alt', 'pane', 'cursor', 'playhead', 'wave', 'wave-off', 'bad',
    'iso', 'periodic', 'adv', 'ctrl', 'conn', 'bg-item', 'accent', 'plc'].map(k => { probe.style.color = `var(--${k})`; return [k, getComputedStyle(probe).color]; }));
  probe.remove();
};
loadColors();
const traceState = () => {
  const audible = S.decoded.some(d => d.pcm.length);
  document.body.classList.toggle('has-trace', !!S.model);
  document.body.classList.toggle('has-audio', audible);
  $('audioControls').inert = !audible;
};
const setPlaying = on => { $('play').textContent = on ? 'Pause' : 'Play'; $('play').classList.toggle('on', on); };

const COLS = [
  ['Item', 'minmax(220px, 2.4fr)'], ['Status', '78px'], ['Payload', 'minmax(120px, 1.2fr)'], ['Time', '128px'],
  ['Time Delta', '112px'], ['Communication', 'minmax(160px, 1.6fr)'], ['Application', '76px'],
];
const MIN_COL_PX = 48;
// Widths the user has dragged, by column name. The other columns keep their default.
const colWidths = JSON.parse(localStorage.getItem('opensnout.cols') || '{}');
function sizeColumns() {
  const cols = COLS.map(([name, width]) => (colWidths[name] ? `${colWidths[name]}px` : width)), style = document.querySelector('.overview').style;
  style.setProperty('--cols', cols.join(' '));
  style.setProperty('--cols-min', `${cols.reduce((sum, c) => sum + +c.match(/\d+/)[0], 0)}px`);
}
sizeColumns();
$('head').innerHTML = COLS.map(c => `<div role="columnheader">${c[0]}<span class="split-col" title="Drag to resize"></span></div>`).join('');
$('head').querySelectorAll('.split-col').forEach((bar, i) => {
  const cells = [...$('head').children], save = () => { sizeColumns(); localStorage.setItem('opensnout.cols', JSON.stringify(colWidths)); };
  bar.addEventListener('pointerdown', e => {
    if (e.button) return;
    e.preventDefault();
    bar.setPointerCapture(e.pointerId);
    const widths = cells.map(c => c.offsetWidth);
    const move = ev => {
      // The columns before this one keep their width, so that its edge stays under the pointer.
      for (let k = 0; k < i; k++) colWidths[COLS[k][0]] = widths[k];
      colWidths[COLS[i][0]] = Math.max(MIN_COL_PX, Math.round(widths[i] + ev.clientX - e.clientX));
      save();
    };
    bar.addEventListener('pointermove', move);
    bar.addEventListener('lostpointercapture', () => bar.removeEventListener('pointermove', move), { once: true });
  });
  bar.addEventListener('dblclick', () => { delete colWidths[COLS[i][0]]; save(); });
});

// Whether the list shows every packet on its own row instead of items.
let packetView = false;

function rebuildRows(keep = true) {
  if (!S.model) return;
  const rows = listRows(S.model, { search: $('search').value, dev: $('device').value, filter: $('filter').value, expanded: S.expanded, packets: packetView });
  S.rows = rows;
  $('spacer').style.height = `${rows.length * ROW}px`;
  const n = rows.filter(r => packetView || !r.p).length;
  $('count').textContent = `${n.toLocaleString()} ${packetView ? 'packet' : 'item'}${n === 1 ? '' : 's'} displayed`;
  $('noRows').hidden = n > 0 || !S.model.packets.length;
  $('body').setAttribute('aria-rowcount', rows.length);
  if (keep) S.selIndex = S.sel ? findRow(S.sel.it, S.sel.p) : undefined;
  renderRows();
}

function findRow(it, p) {
  return S.rows.findIndex(r => r.it === it && (r.p || null) === (p || null));
}

function rowHtml(r, i) {
  const it = r.it, m = S.model;
  const cls = `row${r.p && !packetView ? ' child' : ''}${i % 2 ? ' odd' : ''}${i === S.selIndex ? ' sel' : ''}`;
  if (!r.p) {
    const open = S.expanded.has(it.id);
    const st = it.status === 'OK' ? 'OK' : `<span class="bad">${esc(it.status)}</span>`;
    return `<div class="${cls}" data-i="${i}" id="r${i}" role="row" aria-rowindex="${i + 1}" aria-selected="${i === S.selIndex}" aria-expanded="${open}" aria-level="1">
      <div role="gridcell"><span class="toggle${open ? ' open' : ''}" data-t="${i}"></span><span class="dot ${it.cat}"></span>${esc(it.title)}${it.sub ? ` <span class="sub">(${esc(it.sub)})</span>` : ''}</div>
      <div role="gridcell">${st}${it.retries ? ` <span class="sub">${it.retries} retr.</span>` : ''}</div>
      <div role="gridcell">${esc(payloadText(it.payload))}</div><div role="gridcell">${fmtT(r.t)}</div><div role="gridcell">${r.dt === null ? '' : fmtT(r.dt)}</div>
      <div role="gridcell" title="${esc(it.comm)}">${esc(it.comm)}</div><div role="gridcell">${esc(it.app)}</div></div>`;
  }
  const p = r.p, status = packetStatus(m, it, p), name = packetName(m, it, p);
  const len = p.air.length > 5 ? p.air[5] : 0;
  const statusCell = `<div role="gridcell">${status === 'OK' ? 'OK' : `<span class="bad">${esc(status)}</span>`}</div>`;
  if (packetView) return `<div class="${cls}" data-i="${i}" id="r${i}" role="row" aria-rowindex="${i + 1}" aria-selected="${i === S.selIndex}" aria-level="1">
    <div role="gridcell"><span class="dot ${it.cat}"></span>${esc(name)} <span class="sub">(ch ${chOf(p)}, ${esc(PHY[p.phy] || p.phy)})</span></div>
    ${statusCell}
    <div role="gridcell">${esc(payloadText(packetPayload(m, p)))}</div><div role="gridcell">${fmtT(p.t)}</div><div role="gridcell">${r.dt === null ? '' : fmtT(r.dt)}</div>
    <div role="gridcell" title="${esc(it.comm)}">${esc(it.comm)}</div><div role="gridcell">${esc(it.app)}</div></div>`;
  return `<div class="${cls}" data-i="${i}" id="r${i}" role="row" aria-rowindex="${i + 1}" aria-selected="${i === S.selIndex}" aria-level="2">
    <div role="gridcell" style="padding-left:34px"><span class="dot pkt"></span>${esc(name)} <span class="sub">(ch ${chOf(p)}, ${esc(PHY[p.phy] || p.phy)})</span></div>
    ${statusCell}
    <div role="gridcell">${len} bytes</div><div role="gridcell">${fmtT(p.t)}</div><div role="gridcell">${fmtT(r.dt)}</div>
    <div role="gridcell">AA 0x${esc(p.aa.toString(16).toUpperCase().padStart(8, '0'))}</div><div role="gridcell">LE-LL</div></div>`;
}

// The full text of a cell that is cut off.
$('body').addEventListener('mouseover', e => {
  const cell = e.target.closest('.row > div');
  if (cell) cell.title = cell.scrollWidth > cell.clientWidth ? cell.textContent.trim() : '';
});

function renderRows() {
  const body = $('body');
  const first = Math.max(0, Math.floor(body.scrollTop / ROW) - 4);
  const last = Math.min(S.rows.length, Math.ceil((body.scrollTop + body.clientHeight) / ROW) + 4);
  const rowsEl = $('rows');
  rowsEl.style.transform = `translateY(${first * ROW}px)`;
  let html = '';
  for (let i = first; i < last; i++) html += rowHtml(S.rows[i], i);
  rowsEl.innerHTML = html;
  showNewest();
}

const timingFollows = () => !timing.measure && timing.follow.follows(timing.origin + timing.span >= S.traceEnd - 1e9);
// During a capture, the way back to the newest packets once a view has stopped following them.
function showNewest() {
  $('newest').hidden = !cap.on || !S.model || (listFollow.follows(atListEnd()) && timingFollows());
}
$('newest').addEventListener('click', () => {
  listFollow.release(); timing.follow.release();
  timing.measure = null;
  // Zoomed in closer than this, there is mostly nothing to see at the end.
  timing.span = Math.max(timing.span, LIVE_SPAN_PS);
  timing.origin = S.traceEnd - timing.span;
  $('body').scrollTop = $('body').scrollHeight;
  timing.draw();
  renderRows();
});

function selectRow(i, { scroll = true, fromView = false } = {}) {
  if (i < 0 || i >= S.rows.length) return;
  S.selIndex = i;
  S.sel = S.rows[i];
  listFollow.hold(); timing.follow.hold();
  if (scroll) {
    const body = $('body'), y = i * ROW;
    if (y < body.scrollTop || y + ROW > body.scrollTop + body.clientHeight) body.scrollTop = Math.round((y - body.clientHeight / 2) / ROW) * ROW;
    listFollow.placed(body.scrollTop);
  }
  renderRows();
  $('body').setAttribute('aria-activedescendant', `r${i}`);
  showDetails(S.sel);
  S.cursorT = S.sel.t;
  if (!fromView) { timing.reveal(S.cursorT); audioView.reveal(S.cursorT); }
  timing.draw();
  audioView.draw();
  $('timingLanes').children[S.laneOf.get(S.sel.it)]?.scrollIntoView({ block: 'nearest' });
}

function selectItem(it, p = null) {
  if (packetView) p ??= it.primary;
  let i = findRow(it, p);
  if (i < 0 && p && !packetView) { S.expanded.add(it.id); rebuildRows(); i = findRow(it, p); }
  if (i < 0) {
    $('filter').value = 'all'; $('device').value = ''; $('search').value = '';
    rebuildRows(); i = findRow(it, p);
  }
  selectRow(i, { fromView: true });
}

function toggle(i) {
  const r = S.rows[i];
  if (!r || r.p) return;
  if (S.expanded.has(r.it.id)) S.expanded.delete(r.it.id); else S.expanded.add(r.it.id);
  listFollow.hold();
  rebuildRows();
}

const atListEnd = () => $('body').scrollTop + $('body').clientHeight >= $('body').scrollHeight - 2 * ROW;
const listFollow = new Follow();
$('body').addEventListener('scroll', () => {
  listFollow.scrolled($('body').scrollTop, atListEnd());
  renderRows();
  document.querySelector('.table-head').scrollLeft = $('body').scrollLeft;
});
// On press, like a native list: a live capture replaces the rows between press and release, which would lose a click.
$('body').addEventListener('mousedown', e => {
  const r = e.target.closest('.row');
  if (!r || e.button !== 0) return;
  e.preventDefault();
  $('body').focus({ preventScroll: true });
  const t = e.target.closest('[data-t]');
  if (t) { toggle(+t.dataset.t); return; }
  if (e.detail === 2) toggle(+r.dataset.i); else selectRow(+r.dataset.i, { scroll: false });
});
$('body').addEventListener('keydown', e => {
  if (S.selIndex === undefined) return;
  const page = Math.floor($('body').clientHeight / ROW);
  const k = { ArrowDown: 1, ArrowUp: -1, PageDown: page, PageUp: -page }[e.key];
  if (k) { e.preventDefault(); selectRow(Math.max(0, Math.min(S.rows.length - 1, S.selIndex + k))); }
  else if ((e.key === 'ArrowRight' && !S.expanded.has(S.sel.it.id)) || (e.key === 'ArrowLeft' && S.expanded.has(S.sel.it.id) && !S.sel.p) || e.key === 'Enter') { e.preventDefault(); toggle(S.selIndex); }
});
for (const b of document.querySelectorAll('[data-list]')) b.addEventListener('click', () => {
  const packets = b.dataset.list === 'packets', body = $('body'), top = S.rows[Math.floor(body.scrollTop / ROW)], atEnd = atListEnd();
  if (packets === packetView) return;
  packetView = packets;
  for (const x of document.querySelectorAll('[data-list]')) { x.classList.toggle('active', x === b); x.setAttribute('aria-pressed', x === b); }
  if (S.sel) S.sel = packets ? { ...S.sel, p: S.sel.p || S.sel.it.primary } : { ...S.sel, p: null };
  rebuildRows();
  if (S.selIndex >= 0) { selectRow(S.selIndex); return; }
  // Nothing selected: stay at the same time, or at the end of a live capture.
  body.scrollTop = atEnd ? body.scrollHeight : rowIndex(S.rows, top) * ROW;
  listFollow.placed(body.scrollTop);
  renderRows();
});
for (const id of ['filter', 'device']) $(id).addEventListener('change', () => rebuildRows());
let searchTimer;
$('search').addEventListener('input', () => { clearTimeout(searchTimer); searchTimer = setTimeout(() => rebuildRows(), 200); });

function toggleNode(li) {
  li.classList.toggle('closed');
  li.setAttribute('aria-expanded', !li.classList.contains('closed'));
}

function treeHtml(nodes, depth = 0) {
  return `<ul class="tree" role="${depth ? 'group' : 'tree'}"${depth ? '' : ' aria-label="Details"'}>${nodes.map(n => {
    const kids = n.kids && n.kids.length;
    const closed = kids && depth > 0 && n.kids.length > 12;
    return `<li class="node${kids ? ' has-kids' : ''}${closed ? ' closed' : ''}${depth === 0 ? ' section' : ''}" role="treeitem" aria-level="${depth + 1}"${kids ? ` aria-expanded="${!closed}"` : ''}>
      <div class="line" data-off="${int(n.off)}" data-len="${int(n.len)}"><span class="name">${esc(n.name)}</span><span class="value">${esc(n.value)}</span></div>
      ${kids ? treeHtml(n.kids, depth + 1) : ''}</li>`;
  }).join('')}</ul>`;
}

function showDetails(r) {
  const it = r.it;
  const silent = stream => S.decoded.find(x => x.stream === stream)?.silent;
  const { nodes, note } = itemDetails(S.model, it, r.p, { streams: S.streams, codecFor, silent });
  $('details').innerHTML = `${note ? `<div class="note">${esc(note)}</div>` : ''}${treeHtml(nodes)}`;
  showHex(r.p || it.primary);
}

function showHex(p) {
  const dec = S.model?.plain?.get(p.index), air = dec || p.air;
  let html = '';
  for (let o = 0; o < air.length; o += 16) {
    html += `<span class="off">${o.toString(16).padStart(4, '0')}  </span>`;
    for (let k = o; k < Math.min(o + 16, air.length); k++) html += `<span class="b" data-o="${k}">${air[k].toString(16).padStart(2, '0').toUpperCase()}</span>${k % 16 === 7 ? '  ' : ' '}`;
    html += '\n';
  }
  $('hex').innerHTML = `<span class="caption">Access address at 0x0000, PDU header at 0x0004${dec ? ', payload shown decrypted' : ''}</span>${html}`;
}

function highlight(off, len) {
  for (const b of $('hex').querySelectorAll('.b.on')) b.classList.remove('on');
  if (off < 0 || !len) return;
  for (let k = off; k < off + len; k++) $('hex').querySelector(`.b[data-o="${k}"]`)?.classList.add('on');
}

$('details').addEventListener('click', e => {
  const line = e.target.closest('.line');
  if (!line) return;
  if (e.target.classList.contains('name') && line.parentElement.classList.contains('has-kids') && e.offsetX < 14) {
    toggleNode(line.parentElement);
    return;
  }
  for (const l of $('details').querySelectorAll('.line.on')) l.classList.remove('on');
  line.classList.add('on');
  highlight(+line.dataset.off, +line.dataset.len);
});
$('details').addEventListener('dblclick', e => { const n = e.target.closest('.has-kids'); if (n) toggleNode(n); });

const TICK_PX = 70, WHEEL_LINE_PX = 16, WHEEL_NOTCH_PX = 50, SWIPE_GAP_MS = 150;

class TimeView {
  constructor(canvas, lanesEl, drawFn, onPick) {
    Object.assign(this, { canvas, lanesEl, drawFn, onPick, origin: 0, span: 5e11, follow: new Follow() });
    let drag = null, pinch = 0, swipe = { x: 0, y: 0, sideways: false, last: -Infinity };
    const frac = e => { const r = canvas.getBoundingClientRect(); return (e.clientX - r.left) / r.width; };
    canvas.addEventListener('wheel', e => {
      e.preventDefault();
      if (pinch) return;
      const unit = e.deltaMode ? WHEEL_LINE_PX : 1, pinching = e.ctrlKey || e.metaKey;
      // Shift turns a mouse wheel sideways. macOS does this itself, other systems do not.
      const [dx, dy] = (e.shiftKey && !e.deltaX ? [e.deltaY, 0] : [e.deltaX, e.deltaY]).map(d => d * unit);
      // Chromium reports a pinch as small wheel steps with Ctrl.
      if (pinching) { this.zoom(Math.exp(Math.max(-WHEEL_NOTCH_PX, Math.min(WHEEL_NOTCH_PX, dy)) * (Math.abs(dy) < WHEEL_NOTCH_PX ? 0.01 : 0.002)), frac(e)); return; }
      // A swipe is never quite straight: keep to its main direction, and change only when the fingers clearly do.
      if (e.timeStamp - swipe.last > SWIPE_GAP_MS) swipe = { x: 0, y: 0, sideways: Math.abs(dx) > Math.abs(dy) };
      Object.assign(swipe, { last: e.timeStamp, x: swipe.x * 0.8 + Math.abs(dx), y: swipe.y * 0.8 + Math.abs(dy) });
      if (swipe.sideways ? swipe.y > 3 * swipe.x : swipe.x > 3 * swipe.y) swipe.sideways = !swipe.sideways;
      if (swipe.sideways) { this.origin += (dx / canvas.clientWidth) * this.span; this.redraw(); }
      else lanesEl.scrollTop += dy;
    }, { passive: false });
    // WebKit, and so the macOS app, reports a pinch as gesture events.
    canvas.addEventListener('gesturestart', e => { e.preventDefault(); pinch = e.scale || 1; });
    canvas.addEventListener('gesturechange', e => { e.preventDefault(); if (pinch && e.scale > 0) { this.zoom(pinch / e.scale, frac(e)); pinch = e.scale; } });
    canvas.addEventListener('gestureend', e => { e.preventDefault(); pinch = 0; });
    const at = e => { const r = canvas.getBoundingClientRect(); return this.origin + ((e.clientX - r.left) / r.width) * this.span; };
    const edgeAt = e => {
      if (!this.measure) return null;
      const px = e.clientX - canvas.getBoundingClientRect().left;
      const d = k => Math.abs(this.x(this.measure[k]) - px);
      const k = d('a') <= d('b') ? 'a' : 'b';
      return d(k) <= 5 ? k : null;
    };
    canvas.addEventListener('mousedown', e => {
      if (e.button > 1 || !S.model) return;
      // Pan: Ctrl- or Option/Alt-drag, or the middle button.
      const pan = e.button === 1 || e.altKey || e.ctrlKey, edge = !pan && edgeAt(e);
      drag = { x: e.clientX, o: this.origin, moved: false, pan, edge, start: pan || edge ? 0 : this.snapAt(at(e)) };
      if (pan) { e.preventDefault(); canvas.style.cursor = 'grabbing'; }
    });
    // On macOS Ctrl-click also opens the context menu: keep it closed while Ctrl pans.
    canvas.addEventListener('contextmenu', e => { if (e.ctrlKey) { e.preventDefault(); e.stopPropagation(); } });
    window.addEventListener('mousemove', e => {
      if (!drag) { if (e.target === canvas) canvas.style.cursor = e.ctrlKey || e.altKey ? 'grab' : edgeAt(e) ? 'ew-resize' : ''; return; }
      const dx = e.clientX - drag.x;
      if (Math.abs(dx) > 3) drag.moved = true;
      if (!drag.moved) return;
      if (drag.pan) this.origin = drag.o - (dx / canvas.clientWidth) * this.span;
      else if (drag.edge) this.measure[drag.edge] = this.snapAt(at(e));
      else this.measure = { a: drag.start, b: this.snapAt(at(e)) };
      this.redraw();
    });
    window.addEventListener('mouseup', e => {
      if (drag && !drag.moved && !drag.pan && !drag.edge && e.target === canvas) {
        // A plain click removes the time measurement.
        if (this.measure) { this.measure = null; this.draw(); }
        const r = canvas.getBoundingClientRect();
        this.onPick(this.origin + ((e.clientX - r.left) / r.width) * this.span, (e.clientY - r.top) / r.height, e);
      }
      if (drag?.moved && this.measure?.a === this.measure?.b) { this.measure = null; this.draw(); }
      if (drag?.pan) canvas.style.cursor = '';
      drag = null;
    });
    lanesEl.addEventListener('scroll', () => this.draw());
    new ResizeObserver(() => this.draw()).observe(canvas);
  }
  x(t) { return ((t - this.origin) / this.span) * this.w; }
  // One draw per frame, however many events the trackpad sends.
  redraw() { this.follow.release(); this.frame ||= requestAnimationFrame(() => { this.frame = 0; this.draw(); }); }
  // k below 1 zooms in. The time at x (0 to 1 across the view) stays where it is.
  zoom(k, x = 0.5) {
    // While it follows a capture, the newest packets stay in view.
    if (this === timing && cap.on && timingFollows()) x = 1;
    const t = this.origin + x * this.span, start = S.model?.packets[0]?.t ?? 0;
    this.span = Math.max(2e6, Math.min((S.traceEnd - start) * 1.1 || 1e12, this.span * k));
    this.origin = t - x * this.span;
    this.redraw();
  }
  fit() {
    const start = S.model?.packets[0]?.t ?? 0, length = S.traceEnd - start;
    if (!(length > 0)) return;
    this.span = length * 1.04; this.origin = start - length * 0.02;
    this.redraw();
  }
  // Keeps the trace in view: at most a small margin before its start and after its end.
  keepInView() {
    const start = S.model.packets[0]?.t ?? 0, margin = this.span * 0.05, first = start - margin, last = S.traceEnd + margin - this.span;
    this.origin = Math.max(Math.min(first, last), Math.min(Math.max(first, last), this.origin));
  }
  snapAt(t) {
    const tol = (8 / this.w) * this.span;
    let best = t, d = tol;
    for (const e of this.edges?.(t - tol, t + tol) || []) if (Math.abs(e - t) < d) { d = Math.abs(e - t); best = e; }
    return best;
  }
  drawMeasure(g) {
    const { a, b } = this.measure, x0 = Math.round(this.x(Math.min(a, b))), x1 = Math.round(this.x(Math.max(a, b))), h = this.h - 16;
    g.save();
    g.fillStyle = C.accent; g.globalAlpha = .1; g.fillRect(x0, 0, x1 - x0, h);
    g.globalAlpha = 1; g.fillRect(x0, 0, 1, h); g.fillRect(x1 - 1, 0, 1, h);
    if (x1 - x0 > 1) {
      const y = 14;
      g.fillRect(x0, y, x1 - x0, 1);
      for (const [x, s] of [[x0, 1], [x1, -1]]) { g.beginPath(); g.moveTo(x, y); g.lineTo(x + 5 * s, y - 3.5); g.lineTo(x + 5 * s, y + 3.5); g.fill(); }
    }
    const text = `${fmtSpan(Math.abs(b - a))}`;
    g.font = '600 11px -apple-system, system-ui';
    const tw = g.measureText(text).width + 14, cx = Math.min(Math.max((x0 + x1) / 2, tw / 2 + 2), this.w - tw / 2 - 2);
    g.fillStyle = C.accent; g.beginPath(); g.roundRect(cx - tw / 2, 24, tw, 18, 9); g.fill();
    g.fillStyle = '#fff'; g.textAlign = 'center'; g.fillText(text, cx, 37);
    g.restore();
  }
  reveal(t) {
    if (t === null || t === undefined) return;
    if (t < this.origin || t > this.origin + this.span) this.origin = t - this.span / 2;
  }
  draw() {
    const c = this.canvas, dpr = devicePixelRatio || 1;
    if (c.offsetParent === null) return;
    c.width = Math.max(1, c.clientWidth * dpr); c.height = Math.max(1, c.clientHeight * dpr);
    const g = c.getContext('2d');
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    this.w = c.clientWidth; this.h = c.clientHeight;
    g.clearRect(0, 0, this.w, this.h);
    if (!S.model) return;
    this.keepInView();
    this.drawFn(g, this);
    if (this.measure) this.drawMeasure(g);
    g.fillStyle = C.text2; g.font = '10px -apple-system, system-ui';
    const closest = (this.span / this.w) * TICK_PX, step = 10 ** Math.floor(Math.log10(closest));
    const st = [1, 2, 5].map(k => k * step).find(x => x >= closest) ?? 10 * step;
    for (let t = Math.ceil(this.origin / st) * st; t < this.origin + this.span; t += st) {
      const x = this.x(t);
      g.fillRect(x, this.h - 4, 1, 4);
      g.fillText(`${(t / 1e12).toFixed(Math.max(0, -Math.floor(Math.log10(st / 1e12))))} s`, x + 2, this.h - 6);
    }
    for (const [t, col] of [[S.cursorT, C.cursor], [audio.playing || audio.offset ? S.playT : null, C.playhead]]) {
      if (t === null || t === undefined) continue;
      g.fillStyle = col; g.fillRect(Math.round(this.x(t)) - 1, 0, 2, this.h);
    }
    const digits = Math.max(3, 2 - Math.floor(Math.log10(this.span / 1e12)));
    $('viewInfo').textContent = `${(this.origin / 1e12).toFixed(digits)} – ${((this.origin + this.span) / 1e12).toFixed(digits)} s`;
  }
}

const fmtSpan = ps => ps >= 1e12 ? `${(ps / 1e12).toFixed(6)} s` : ps >= 1e9 ? `${(ps / 1e9).toFixed(3)} ms` : ps >= 1e6 ? `${(ps / 1e6).toFixed(3)} µs` : `${(ps / 1e3).toFixed(0)} ns`;

const TWO_LINE_LANE_PX = 38, MIN_LANE_PX = 18, AXIS_PX = 16;
let lanes = [];
const laneHeight = () => Math.max(MIN_LANE_PX, ($('timingLanes').clientHeight - AXIS_PX) / lanes.length);
function sizeLanes() {
  const lh = laneHeight();
  for (const el of $('timingLanes').children) { el.style.height = `${lh}px`; el.classList.toggle('compact', lh < TWO_LINE_LANE_PX); }
  return lh;
}
function setupLanes() {
  const m = S.model, el = $('timingLanes'), before = laneHeight(), scrolled = el.scrollTop, first = lanes[Math.floor(scrolled / before)]?.label;
  lanes = m.lanes;
  const laneOf = new Map();
  for (const it of m.items) laneOf.set(it, lanes.findIndex(l => l.test(it)));
  S.laneOf = laneOf;
  el.innerHTML = lanes.map(l => `<div class="lane" title="${esc(l.label)}${l.sub ? ` · ${esc(l.sub)}` : ''}"><label>${esc(l.label)}</label><small>${esc(l.sub)}</small></div>`).join('');
  const lh = sizeLanes(), i = lanes.findIndex(l => l.label === first);
  // Rows come and go during a live capture: keep the same one at the top.
  el.scrollTop = scrolled && i >= 0 ? i * lh + scrolled % before : scrolled;
}

function firstPacketAt(t) {
  const P = S.model.packets;
  let lo = 0, hi = P.length;
  while (lo < hi) { const mid = (lo + hi) >> 1; if (P[mid].t < t) lo = mid + 1; else hi = mid; }
  return lo;
}

// Packets that repeat an earlier PDU of their item (same access address and payload): drawn lighter in Timing.
const retxCache = new WeakMap(), tints = new Map();
// The color mixed 55% toward white. fillStyle reads back as #rrggbb or rgba(...).
function tint(c) {
  if (!tints.has(c)) {
    const v = c.startsWith('#') ? [1, 3, 5].map(k => parseInt(c.slice(k, k + 2), 16)) : c.match(/[\d.]+/g).slice(0, 3).map(Number);
    tints.set(c, `rgb(${v.map(x => Math.round(x + (255 - x) * 0.55)).join(', ')})`);
  }
  return tints.get(c);
}
function retransmissions(m) {
  if (retxCache.has(m)) return retxCache.get(m);
  const set = new Set();
  for (const it of m.items) {
    if (!it.retries || !it.packets) continue;
    // Empty PDUs count only in an item that is itself an empty PDU (a BIS Null PDU), not the empty acks in a CIS item.
    const seen = new Set(), empty = !it.primary?.air[5];
    for (const p of it.packets) {
      if (m.crc[p.index] !== 'ok' || (!p.air[5] && !empty)) continue;
      const key = `${p.aa}:${p.air.subarray(6, 6 + p.air[5]).join(',')}`;
      if (seen.has(key)) set.add(p.index); else seen.add(key);
    }
  }
  retxCache.set(m, set);
  return set;
}

const timing = new TimeView($('timingCanvas'), $('timingLanes'), (g, v) => {
  const m = S.model, lh = sizeLanes(), top = $('timingLanes').scrollTop, bottom = v.h - AXIS_PX;
  g.save();
  g.beginPath(); g.rect(0, 0, v.w, bottom); g.clip();
  g.strokeStyle = C.grid;
  for (let i = 1; i <= lanes.length; i++) { const y = Math.round(i * lh - top) + .5; g.beginPath(); g.moveTo(0, y); g.lineTo(v.w, y); g.stroke(); }
  const P = m.packets, end = v.origin + v.span, retx = retransmissions(m);
  const colors = { iso: C.iso, periodic: C.periodic, adv: C.adv, ctrl: C.ctrl, conn: C.conn, bg: C['bg-item'] };
  for (let i = Math.max(0, firstPacketAt(v.origin) - 1); i < P.length && P[i].t < end; i++) {
    const p = P[i], it = S.pktItem[i], lane = S.laneOf.get(it), y = lane * lh - top;
    if (y + lh < 0 || y > bottom) continue;
    const x = v.x(p.t), w = Math.max(1, v.x(p.t + p.dur) - x);
    g.fillStyle = m.crc[i] === 'ok' ? colors[it.cat] : C.text3; // CRC-failed copies greyed, not alarming red
    // Retransmission: the same pastel tint for every repeat, however many there are.
    if (retx.has(i)) g.fillStyle = tint(g.fillStyle);
    g.fillRect(x, y + 3, w, lh - 6);
  }
  if (S.sel) {
    const it = S.sel.it, lane = S.laneOf.get(it), p = packetView && S.sel.p, start = p ? p.t : it.t, end = p ? p.t + p.dur : it.end;
    g.strokeStyle = C.cursor; g.lineWidth = 2;
    const x = v.x(start), w = Math.max(3, v.x(end) - x);
    g.strokeRect(x - 2, lane * lh - top + 1, w + 4, lh - 2);
    g.lineWidth = 1;
  }
  g.restore();
  showNewest();
}, (t, y) => {
  const m = S.model, py = y * timing.h;
  const lane = py > timing.h - AXIS_PX ? -1 : Math.floor((py + $('timingLanes').scrollTop) / laneHeight());
  const tol = (6 / timing.w) * timing.span;
  let best = null;
  for (let i = Math.max(0, firstPacketAt(t - tol - 1e10)); i < m.packets.length && m.packets[i].t < t + tol; i++) {
    const p = m.packets[i], it = S.pktItem[i];
    if (S.laneOf.get(it) !== lane) continue;
    const d = t < p.t ? p.t - t : t > p.t + p.dur ? t - p.t - p.dur : 0;
    if (d <= tol && (!best || d < best.d)) best = { d, it, p };
  }
  if (best) selectItem(best.it, packetView ? best.p : null);
  else { S.cursorT = t; audioView.draw(); }
  // Audio plays from the white cursor: start there on Space, or jump there while playing.
  seek(S.cursorT);
  timing.draw();
});


timing.edges = (t0, t1) => {
  const P = S.model.packets, out = [];
  for (let i = Math.max(0, firstPacketAt(t0 - 2e10)); i < P.length && P[i].t <= t1; i++) out.push(P[i].t, P[i].t + P[i].dur);
  return out;
};
window.addEventListener('keydown', e => {
  if (e.key === 'Escape' && !document.querySelector('dialog[open]')) for (const v of [timing, audioView]) if (v.measure) { v.measure = null; v.draw(); }
});

const audio = { ctx: null, src: null, startedAt: 0, offset: 0, playing: false, sr: 16000, gen: 0 };

const MIN_AUDIO_LANE_PX = 64;
function sizeAudioLanes() {
  const lh = Math.max(MIN_AUDIO_LANE_PX, ($('audioLanes').clientHeight - AXIS_PX) / S.decoded.length);
  for (const el of $('audioLanes').children) el.style.height = `${lh}px`;
  return lh;
}

const audioView = new TimeView($('audioCanvas'), $('audioLanes'), (g, v) => {
  const n = S.decoded.length;
  if (!n) return;
  const lh = sizeAudioLanes(), top = $('audioLanes').scrollTop, bottom = v.h - AXIS_PX;
  g.save();
  g.beginPath(); g.rect(0, 0, v.w, bottom); g.clip();
  const gain = gainLin(), showStatus = $('frameStatus').checked;
  S.decoded.forEach((d, k) => {
    const y0 = k * lh - top;
    if (y0 + lh < 0 || y0 > bottom) return;
    g.fillStyle = k % 2 ? C.alt : C.pane; g.fillRect(0, y0, v.w, lh);
    const wave = S.mute.has(k) ? C['wave-off'] : C.wave;
    const sr = d.cfg.sampleRate, pcm = d.pcm, start = d.t0, st = d.status, ns = d.ns;
    const strip = showStatus && st ? FRAME_STRIP_PX : 0, wmid = y0 + (lh - strip) / 2, amp = (lh - strip) / 2 - 3;
    for (let x = 0; x < v.w; x++) {
      const t0 = v.origin + (x / v.w) * v.span, t1 = t0 + v.span / v.w;
      let a = Math.floor(((t0 - start) / 1e12) * sr), b = Math.ceil(((t1 - start) / 1e12) * sr);
      if (b <= 0 || a >= pcm.length) continue;
      a = Math.max(0, a); b = Math.min(pcm.length, Math.max(a + 1, b));
      let worst = RECEIVED, muted = 0, fa = 0, fb = 0;
      if (strip) {
        fa = Math.floor(a / ns); fb = Math.floor((b - 1) / ns);
        for (let f = fa; f <= fb; f++) { if (st[f] !== IDLE) worst = Math.max(worst, st[f]); if (st[f] === MUTED) muted++; }
        if (muted * 2 > fb - fa + 1) { g.fillStyle = C.bad; g.globalAlpha = 0.1; g.fillRect(x, y0, 1, lh - strip - 1); g.globalAlpha = 1; }
      }
      let lo = 1, hi = -1;
      for (let i = a; i < b; i += Math.max(1, ((b - a) / 64) | 0)) { const s = (pcm[i] - d.dc) * gain; if (s < lo) lo = s; if (s > hi) hi = s; }
      // PLC samples get their own colour only when zoomed in to a few frames per pixel; zoomed out, the strip carries it
      g.fillStyle = strip && worst === CONCEALED && fb - fa < 4 && !S.gapsSilent ? C.plc : wave;
      g.fillRect(x, wmid - Math.min(1, hi) * amp, 1, Math.max(1, (Math.min(1, hi) - Math.max(-1, lo)) * amp));
      if (worst !== RECEIVED) { g.fillStyle = worst === CONCEALED ? C.plc : C.bad; g.fillRect(x, y0 + lh - strip - 1, 1, strip - 1); }
    }
    g.fillStyle = C.grid; g.fillRect(0, y0 + lh - 1, v.w, 1);
  });
  g.restore();
}, (t, y) => {
  seek(t);
  const k = Math.min(S.decoded.length - 1, Math.floor((y * audioView.h + $('audioLanes').scrollTop) / sizeAudioLanes()));
  const d = S.decoded[k];
  if (!d) return;
  const iso = d.stream.isoIntervalUs * 1e6;
  const it = d.stream.items[Math.max(0, Math.min(d.stream.items.length - 1, Math.round((t - d.stream.items[0].t) / iso)))];
  let best = it;
  for (const c of d.stream.items) if (Math.abs(c.t - t) < Math.abs(best.t - t)) best = c;
  selectItem(best);
});

const manualCodec = () => ({ sampleRate: +$('mRate').value * 1000, frameUs: +$('mFrame').value * 1000, hr: $('mHr').checked, off: +$('mOff').value || 0, len: +$('mLen').value || 0 });
const codecFor = stream => resolveCodec(stream, $('codec').value, manualCodec());
const cfgText = c => `${c.codec} · ${c.sampleRate / 1000} kHz · ${c.frameUs / 1000} ms`;

function labelCodecMenu() {
  const s = S.streams[0];
  const from = s?.declaredFrom || 'stream declaration';
  const names = { auto: 'Auto', observed: 'From traffic', declared: `From ${from}`, manual: 'Manual' };
  for (const o of $('codec').options) {
    if (!s || o.value === 'manual') { o.textContent = names[o.value]; continue; }
    const c = resolveCodec(s, o.value);
    o.textContent = o.value === 'declared' && c.source === 'traffic' ? `${names.declared} (none in trace)` : `${names[o.value]}: ${cfgText(c)}${o.value === 'auto' ? `, from ${c.source}` : ''}`;
    o.disabled = o.value === 'declared' && c.source === 'traffic';
  }
}

function gapAt(st, f) {
  let a = f, b = f;
  while (a > 0 && st[a - 1] !== RECEIVED) a--;
  while (b + 1 < st.length && st[b + 1] !== RECEIVED) b++;
  return [a, b];
}

function frameSummary(d) {
  if (!d.status) return `${d.bad} of ${d.frames} frames concealed`;
  let conc = 0, muted = 0, idle = 0, longest = 0, run = 0;
  for (const s of d.status) { if (s === CONCEALED) conc++; else if (s === MUTED) muted++; else if (s === IDLE) idle++; run = s === RECEIVED || s === IDLE ? 0 : run + 1; longest = Math.max(longest, run); }
  const rejected = d.bad - conc - muted - idle;
  const gap = `Longest gap ${((longest * d.stream.isoIntervalUs) / 1e6).toFixed(2)} s`;
  return `<span title="${d.frames - d.missing} frames received, ${conc} concealed, ${muted} muted. ${gap}. PLC (packet-loss concealment): missing frames the decoder fills in, up to 100 ms into a gap. Muted: frames further into a gap, played as silence.${idle ? ` Idle: ${idle} frames in which nobody sent on this stream, played as silence and not counted as lost.` : ''}">${d.frames - d.missing} ok · <span class="plc">${conc} PLC</span> · <span class="bad">${muted} muted</span>${idle ? ` · ${idle} idle` : ''}${rejected > 0 ? ` · <span class="bad">${rejected} rejected</span>` : ''}</span>`;
}

function decodeAll(live = false) {
  if (!S.lc3) return;
  S.decoded = S.streams.map(stream => {
    const cfg = codecFor(stream);
    const { t0, frames } = streamFrames(stream, $('rawEnc').checked);
    let pcm = new Float32Array(0), bad = frames.length, error = null, ns = 0, status = null;
    try { ({ pcm, bad, frameSamples: ns, status } = S.lc3.decode(cfg, frames)); } catch (e) { error = e.message; }
    if (status && stream.idleUs) markIdle(status, pcm, ns, cfg.frameUs, stream.idleUs);
    if (S.gapsSilent && status) status.forEach((s, i) => { if (s !== RECEIVED) pcm.fill(0, i * ns, (i + 1) * ns); });
    let sum = 0, peak = 0;
    for (const v of pcm) { sum += v; peak = Math.max(peak, Math.abs(v)); }
    const dc = pcm.length ? sum / pcm.length : 0;
    const present = frames.filter(Boolean).length;
    const rejected = !error && !stream.encrypted && present > 0 && bad >= present;
    const silent = !error && !stream.encrypted && present > 0 && peak < 1e-4;
    return { stream, cfg, t0, pcm, bad, ns, status, frameList: frames, frames: frames.length, missing: frames.length - present, dc, error, silent, rejected };
  });
  const scrolled = $('audioLanes').scrollTop;
  $('audioLanes').innerHTML = S.decoded.map((d, k) => `<div class="lane">
    <div class="lanehead"><label title="${esc(d.stream.label)}"><input type="checkbox" data-k="${k}" ${S.mute.has(k) ? '' : 'checked'}> ${esc(d.stream.label)}</label>
    <select data-route="${k}" title="Speakers for this track. Auto: one track on both; left and right tracks as stereo; otherwise all on both.">${[['auto', 'Auto'], ['both', 'Both'], ['left', 'Left'], ['right', 'Right']].map(([v, t]) => `<option value="${v}" ${(S.route[k] || 'auto') === v ? 'selected' : ''}>${t}</option>`).join('')}</select></div>
    <small title="${esc(`${d.stream.source}\n${d.cfg.reason}`)}">${esc(cfgText(d.cfg))} · ${esc(d.cfg.octets)} B · from ${esc(d.cfg.source)}</small>
    <small>${esc(d.stream.location)}${d.error || d.rejected || d.silent || d.stream.encrypted ? ' · ' : ''}${d.error ? `<span class="bad">${esc(d.error)}</span>` : d.rejected ? '<span class="bad">No frame decodes: frame size or bytes are wrong</span>' : d.silent ? '<span class="bad">Silent: settings may be wrong</span>' : d.stream.encrypted ? `<span class="bad">${$('rawEnc').checked ? 'Encrypted: playing ciphertext (noise)' : `Encrypted: muted, add the ${d.stream.big ? 'broadcast code' : 'LTK'} with Keys…`}</span>` : ''}</small>${d.error || d.rejected || d.silent || d.stream.encrypted ? '' : `<small class="frames">${frameSummary(d)}</small>`}</div>`).join('');
  sizeAudioLanes();
  $('audioLanes').scrollTop = scrolled;
  const ok = S.decoded.some(d => d.pcm.length);
  for (const id of ['play', 'stop', 'saveWav', 'saveKind']) $(id).disabled = !ok;
  traceState();
  // While capturing, the mix is built when Play is pressed, not on every poll.
  if (live) { if (!audio.playing) audio.channels = null; } else buildBuffer();
  audioView.draw();
}

const mixRate = () => Math.max(...S.decoded.map(d => d.cfg.sampleRate), 8000);
const mixLength = sr => Math.ceil((S.traceEnd / 1e12) * sr) + sr;

// One stream's samples placed on the trace timeline at rate sr
function onTimeline(d, sr, len, pcm = d.pcm) {
  const out = new Float32Array(len), off = Math.round((d.t0 / 1e12) * sr), step = d.cfg.sampleRate / sr;
  for (let i = 0; i + off < len; i++) {
    const s = pcm[Math.floor(i * step)];
    if (s === undefined) break;
    out[i + off] = s;
  }
  return out;
}

function mixChannels() {
  const sr = mixRate();
  audio.sr = sr;
  const len = mixLength(sr);
  const L = new Float32Array(len), R = new Float32Array(len);
  const on = S.decoded.map((d, k) => k).filter(k => !S.mute.has(k) && S.decoded[k].pcm.length);
  const routes = routeTracks(on.map(k => ({ allocation: S.decoded[k].stream.allocation, route: S.route[k] })));
  const sel = Object.fromEntries(on.map((k, j) => [k, routes[j]]));
  for (const el of $('audioLanes').querySelectorAll('select[data-route]')) {
    const r = sel[el.dataset.route];
    el.options[0].text = `Auto: ${!r ? 'off' : r[0] && r[1] ? 'both' : r[0] ? 'left' : 'right'}`;
  }
  on.forEach(k => {
    const x = onTimeline(S.decoded[k], sr, len), [left, right] = sel[k];
    for (let i = 0; i < len; i++) { if (left) L[i] += x[i]; if (right) R[i] += x[i]; }
  });
  return [L, R];
}

const native = window.__TAURI__?.core;
window.__TAURI__?.app?.getVersion().then(v => { $('appVersion').textContent = `OpenSnout ${v}`; }, () => {});

function buildBuffer() {
  if (!S.decoded.length) return;
  const wasPlaying = audio.playing;
  if (wasPlaying) pause();
  audio.channels = mixChannels();
  audio.buffer = null;
  if (native) {
    const [L, R] = audio.channels, x = new Float32Array(L.length * 2);
    for (let i = 0; i < L.length; i++) { x[2 * i] = L[i]; x[2 * i + 1] = R[i]; }
    audio.loaded = native.invoke('audio_load', new Uint8Array(x.buffer), { headers: { rate: String(audio.sr) } }).catch(e => status(`Audio: ${e}`));
  }
  if (wasPlaying) play();
}

function currentTime() {
  if (native) return audio.playing ? (performance.now() / 1000 - audio.startedAt) * 1e12 : audio.offset * 1e12;
  return audio.playing ? (audio.ctx.currentTime - audio.startedAt) * 1e12 : audio.offset * 1e12;
}

async function play() {
  if (!audio.channels) buildBuffer();
  if (!audio.channels) return;
  if (native) {
    audio.playing = true;
    audio.startedAt = performance.now() / 1000 - audio.offset;
    setPlaying(true);
    const gen = ++audio.gen;
    await audio.loaded;
    if (gen !== audio.gen) return;
    native.invoke('audio_set', { gain: gainLin(), highpass: $('dc').checked });
    native.invoke('audio_play', { device: $('outDev').value || null, pos: audio.offset });
    audio.started = gen;
    startTick();
    return;
  }
  audio.ctx ||= new AudioContext();
  if (!audio.buffer) {
    audio.buffer = audio.ctx.createBuffer(2, audio.channels[0].length, audio.sr);
    audio.buffer.copyToChannel(audio.channels[0], 0);
    audio.buffer.copyToChannel(audio.channels[1], 1);
  }
  const src = audio.ctx.createBufferSource();
  src.buffer = audio.buffer;
  let node = src;
  if ($('dc').checked) {
    const hp = audio.ctx.createBiquadFilter();
    hp.type = 'highpass'; hp.frequency.value = 30;
    node.connect(hp); node = hp;
  }
  audio.gain = audio.ctx.createGain();
  audio.gain.gain.value = gainLin();
  node.connect(audio.gain).connect(audio.ctx.destination);
  audio.ctx.resume();
  src.start(0, audio.offset);
  src.onended = () => { if (audio.src === src) { audio.playing = false; audio.src = null; audio.offset = 0; setPlaying(false); } };
  audio.src = src;
  audio.startedAt = audio.ctx.currentTime - audio.offset;
  audio.playing = true;
  setPlaying(true);
  startTick();
}

function pause() {
  if (!audio.playing) return;
  if (native) {
    audio.offset = currentTime() / 1e12;
    audio.playing = false;
    audio.gen++;
    native.invoke('audio_pause');
    setPlaying(false);
    return;
  }
  audio.offset = audio.ctx.currentTime - audio.startedAt;
  audio.playing = false;
  const s = audio.src; audio.src = null; s.stop();
  setPlaying(false);
}

function seek(t) {
  if (native && audio.playing) {
    audio.offset = Math.max(0, t / 1e12);
    audio.startedAt = performance.now() / 1000 - audio.offset;
    audio.seekAt = performance.now();
    S.playT = t;
    native.invoke('audio_seek', { pos: audio.offset });
    audioView.draw();
    return;
  }
  const playing = audio.playing;
  if (playing) pause();
  audio.offset = Math.max(0, t / 1e12);
  S.playT = t;
  if (playing) play();
  audioView.draw();
}

let lastPoll = 0;
let polling = false;
async function pollNative() {
  if (polling || audio.started !== audio.gen) return;
  polling = true;
  const gen = audio.gen, asked = performance.now();
  let st;
  try { st = await native.invoke('audio_state'); } catch { return; } finally { polling = false; }
  const [pos, playing, device, error] = st;
  if (!audio.playing || gen !== audio.gen || asked < (audio.seekAt || 0)) return;
  $('outDevNow').textContent = error || (device && $('outDev').value && device !== $('outDev').value ? `on ${device}` : '');
  $('outDevNow').title = $('outDevNow').textContent;
  if (device !== audio.device) { audio.device = device; scanDevices(); }
  if (!playing && !error) { audio.playing = false; audio.offset = 0; setPlaying(false); return; }
  if (playing) audio.startedAt = performance.now() / 1000 - pos;
}

let tickId = 0;
function startTick() { if (!tickId) tickId = requestAnimationFrame(tick); }
function tick() {
  tickId = 0;
  if (!audio.playing) return;
  if (native && performance.now() - lastPoll > 250) { lastPoll = performance.now(); pollNative(); }
  S.playT = currentTime();
  const v = audioView;
  if (S.playT > v.origin + v.span * 0.95 || S.playT < v.origin) v.origin = S.playT - v.span * 0.05;
  audioView.draw();
  if (!$('timingView').classList.contains('hidden')) { timing.reveal(S.playT); timing.draw(); }
  tickId = requestAnimationFrame(tick);
}

$('play').addEventListener('click', () => (audio.playing ? pause() : play()));
const spaceForPlay = e => e.code === 'Space' && !e.target.matches('input[type=search], input[type=text], textarea, [contenteditable]');
document.addEventListener('keydown', e => {
  if (!spaceForPlay(e)) return;
  e.preventDefault();
  if (!e.repeat && !$('play').disabled) $('play').click();
}, true);
document.addEventListener('keyup', e => { if (spaceForPlay(e)) e.preventDefault(); }, true);
$('stop').addEventListener('click', () => { pause(); seek(0); });
function codecChanged() {
  const manual = $('codec').value === 'manual';
  if (manual && $('manualCodec').hidden && S.streams[0]) {
    const c = resolveCodec(S.streams[0], 'auto');
    $('mRate').value = String(c.sampleRate / 1000);
    $('mFrame').value = String(c.frameUs / 1000);
    $('mHr').checked = c.hr;
    const n = S.streams[0].observed.sduBytes, f = c.frame ? c.frame(Uint8Array.from({ length: n }, (_, i) => i)) : null;
    $('mOff').value = f?.length ? f[0] : 0;
    $('mLen').value = f ? f.length : n;
  }
  const n = S.streams[0]?.observed.sduBytes || 0;
  $('mOff').max = Math.max(0, n - 1);
  if (+$('mOff').value > n - 1) $('mOff').value = Math.max(0, n - 1);
  $('mLen').max = n - +$('mOff').value;
  if (+$('mLen').value > n - +$('mOff').value || !+$('mLen').value) $('mLen').value = n - +$('mOff').value;
  const len = +$('mLen').value;
  $('mInfo').textContent = n ? `of ${n} per SDU${n > len ? `, ${n - len} skipped` : ''}` : '';
  $('manualCodec').hidden = !manual;
  decodeAll();
  if (S.sel) showDetails(S.sel);
}
$('codec').addEventListener('change', codecChanged);
for (const id of ['mRate', 'mFrame', 'mHr', 'mOff', 'mLen', 'rawEnc']) $(id).addEventListener('change', codecChanged);
for (const id of ['mOff', 'mLen']) $(id).addEventListener('input', codecChanged);

S.presets = JSON.parse(localStorage.getItem('opensnout.presets') || '[]');
function showForgetPreset() {
  const used = S.streams.find(s => s.ext?.preset);
  $('forgetPreset').hidden = !used;
  if (used) { $('forgetPreset').textContent = `Forget ${used.ext.name}`; $('forgetPreset').title = used.ext.preset.kind; }
}
function applyPresets() {
  localStorage.setItem('opensnout.presets', JSON.stringify(S.presets));
  if (!S.model) return;
  S.streams = audioStreams(S.model, extraExtensions(), builtins());
  showForgetPreset();
  labelCodecMenu();
  codecChanged();
}
$('savePreset').addEventListener('click', () => {
  const name = $('presetName').value.trim() || `Preset ${S.presets.length + 1}`;
  const m = manualCodec(), n = S.streams[0].observed.sduBytes;
  const kinds = [...new Set(S.streams.map(streamKind))];
  S.presets = S.presets.filter(p => !kinds.includes(p.kind));
  for (const kind of kinds) S.presets.push({ name, kind, sampleRate: m.sampleRate, frameUs: m.frameUs, hr: m.hr, off: m.off, len: m.len || n - m.off });
  $('codec').value = 'auto';
  applyPresets();
  status(`Saved preset "${name}" for ${kinds.join('; ')}`);
});
$('forgetPreset').addEventListener('click', () => {
  const kinds = S.streams.filter(s => s.ext?.preset).map(s => s.ext.preset.kind);
  S.presets = S.presets.filter(p => !kinds.includes(p.kind));
  applyPresets();
});
S.userExt = JSON.parse(localStorage.getItem('opensnout.extensions') || '[]');
const loadUser = e => loadExtension(e.source).then(x => { e.x = x; e.error = null; }, err => { e.x = null; e.error = err.message; });
const userReady = Promise.all(S.userExt.map(loadUser));
const saveUser = () => localStorage.setItem('opensnout.extensions', JSON.stringify(S.userExt.map(e => ({ source: e.source }))));
const userExtensions = () => [...(S.bundle?.ext || []).map(e => e.x), ...S.userExt.filter(e => e.x).map(e => e.x)];
const extraExtensions = () => [...[...S.presets, ...(S.bundle?.presets || [])].map(presetExtension), ...userExtensions()];
const isProtocolBuiltin = i => extFiles[i].startsWith('builtin/');
S.hiddenExt = new Set(JSON.parse(localStorage.getItem('opensnout.hiddenExtensions') || '[]'));
const saveHidden = () => localStorage.setItem('opensnout.hiddenExtensions', JSON.stringify([...S.hiddenExt]));
const builtins = () => extensions.filter(x => !S.hiddenExt.has(x.name));
const activeExtensions = () => [...userExtensions(), ...builtins()];

let extSel = null;
const userName = e => e.x?.name || (e.source.match(/name:\s*['"`]([^'"`]+)/) || [])[1] || 'Unnamed extension';
function extUsers(test, ext) {
  if (!S.model) return '';
  const streams = (S.streams || []).filter(test).map(s => s.label);
  const links = ext ? [...S.model.links.values()].filter(l => l.ext === ext).length : 0;
  const decodes = links ? `Decodes ${links} access address${links > 1 ? 'es' : ''}` : S.model.used.has(ext) && 'Decodes data in the open trace';
  const warnings = S.model.warnings.filter(w => w.ext === ext).map(w => `Warning: ${w.message}`);
  const parts = [decodes, streams.length && `Plays ${streams.join(', ')}`, ...warnings].filter(Boolean);
  return parts.length ? parts.join(' · ') : 'Not used by the open trace';
}
function renderExtList() {
  const item = (kind, i, name, sub) => `<button type="button" class="ext-item${extSel?.kind === kind && extSel.i === i ? ' sel' : ''}" data-kind="${kind}" data-i="${i}">${esc(name)}${sub ? `<small>${esc(sub)}</small>` : ''}</button>`;
  $('extList').innerHTML =
    `<div class="ext-head"><h4>Yours</h4><button type="button" class="plus" data-new title="New Extension" aria-label="New Extension"><svg viewBox="0 0 10 10"><path d="M5 1v8M1 5h8"/></svg></button></div>${S.userExt.map((e, i) => item('user', i, userName(e), e.error ? 'Error' : extUsers(s => s.ext === e.x, e.x))).join('') || '<button type="button" class="link" data-new>Write an Extension…</button>'}` +
    `<div class="ext-head"><h4>Built In</h4></div>${extensions.map((x, i) => S.hiddenExt.has(x.name) ? '' : item('builtin', i, x.name, extUsers(s => s.ext === x, x))).join('') || '<p class="muted">All deleted.</p>'}${S.hiddenExt.size ? `<button type="button" class="link" id="extRestore">Restore Deleted (${S.hiddenExt.size})</button>` : ''}` +
    `<div class="ext-head"><h4>Presets</h4></div>${S.presets.map((p, i) => item('preset', i, p.name, extUsers(s => s.ext?.preset === p))).join('') || '<p class="muted">None saved.</p>'}`;
  $('extWarnings').textContent = (S.model?.warnings || []).map(w => `${w.ext.name}: ${w.message}`).join('\n');
  $('extStreams').innerHTML = (S.streams || []).map(s => `<li>${esc(s.label)}: ${esc(streamKind(s))}${s.codecId !== undefined ? `, codec ID 0x${s.codecId.toString(16)}` : ''} · from ${esc(codecFor(s).source)}</li>`).join('') || '<li class="muted">Open a trace to see its audio streams.</li>';
}
async function selectExt(kind, i) {
  extSel = { kind, i };
  const src = $('extSrc'), msg = $('extMsg');
  msg.className = ''; msg.textContent = '';
  $('extSave').hidden = kind === 'builtin';
  $('extDel').hidden = kind === 'builtin' && isProtocolBuiltin(i);
  $('extCopy').hidden = kind !== 'builtin' || isProtocolBuiltin(i);
  src.hidden = kind === 'preset';
  if (kind === 'user') {
    const e = S.userExt[i];
    $('extHead').innerHTML = `<b>${esc(userName(e))}</b> <span class="muted">· saved in OpenSnout</span>`;
    src.readOnly = false; src.value = e.source;
    showExtState(e);
  } else if (kind === 'builtin') {
    const x = extensions[i];
    $('extHead').innerHTML = `<b>${esc(x.name)}</b> <span class="muted">· built in, read-only. ${isProtocolBuiltin(i) ? 'To change it, write an extension that claims the same access addresses with replace.' : 'Duplicate it to change it.'}</span>`;
    src.readOnly = true; src.value = 'Loading…';
    src.value = await fetch(`ext/${extFiles[i]}`).then(r => r.text()).catch(err => `Could not load the source: ${err.message}`);
    msg.textContent = [x.about, extUsers(s => s.ext === x, x)].filter(Boolean).join('\n');
  } else {
    const p = S.presets[i];
    $('extHead').innerHTML = `<b>${esc(p.name)}</b> <span class="muted">· preset for ${esc(p.kind)}</span>`;
    msg.textContent = `${p.hr ? 'LC3plus HR' : p.frameUs === 7500 || p.frameUs === 10000 ? 'LC3' : 'LC3plus'}, ${p.sampleRate / 1000} kHz, ${p.frameUs / 1000} ms, bytes ${p.off}–${p.off + p.len - 1} of each SDU.\n${extUsers(s => s.ext?.preset === p)}\nChange it with Codec → Manual and Save preset again.`;
  }
  renderExtList();
}
function showExtState(e) {
  const msg = $('extMsg');
  const errs = e.error ? [e.error] : e.x?.errors || [];
  msg.className = errs.length ? 'bad' : '';
  msg.textContent = errs.length ? errs.join('\n') : extUsers(s => s.ext === e.x, e.x);
}
function selectFirstExt() {
  const b = extensions.findIndex(x => !S.hiddenExt.has(x.name));
  if (S.userExt.length) selectExt('user', 0);
  else if (b >= 0) selectExt('builtin', b);
  else if (S.presets.length) selectExt('preset', 0);
  else { extSel = null; $('extHead').textContent = ''; $('extSrc').hidden = true; $('extMsg').textContent = 'No extensions yet. Click + next to Yours to write one.'; for (const id of ['extSave', 'extCopy', 'extDel']) $(id).hidden = true; renderExtList(); }
}
$('extBtn').addEventListener('click', async () => {
  await userReady;
  $('extDlg').showModal();
  const list = extSel && [S.userExt, extensions, S.presets][['user', 'builtin', 'preset'].indexOf(extSel.kind)];
  if (extSel && extSel.i < list.length && !(extSel.kind === 'builtin' && S.hiddenExt.has(extensions[extSel.i].name))) selectExt(extSel.kind, extSel.i);
  else selectFirstExt();
});
$('extList').addEventListener('click', e => {
  if (e.target.closest('[data-new]')) { addUser(TEMPLATE); return; }
  if (e.target.id === 'extRestore') { S.hiddenExt.clear(); saveHidden(); applyPresets(); selectFirstExt(); return; }
  const b = e.target.closest('.ext-item');
  if (b) selectExt(b.dataset.kind, +b.dataset.i);
});
async function importExtension(source) {
  await userReady;
  if (!$('extDlg').open) $('extDlg').showModal();
  const name = (await loadExtension(source).catch(() => null))?.name;
  const i = name ? S.userExt.findIndex(e => e.x?.name === name) : -1;
  if (i < 0) return addUser(source);
  S.userExt[i] = { source };
  await loadUser(S.userExt[i]); saveUser(); await reopenTrace(); selectExt('user', i);
}
const addUser = async source => { const e = { source }; S.userExt.push(e); await loadUser(e); saveUser(); await reopenTrace(); selectExt('user', S.userExt.length - 1); };
$('extCopy').addEventListener('click', () => addUser($('extSrc').value.replace(/name:\s*(['"`])([^'"`]+)\1/, (m, q, n) => `name: ${q}${n} (copy)${q}`)));
$('extSave').addEventListener('click', async () => {
  const e = S.userExt[extSel.i];
  e.source = $('extSrc').value;
  await loadUser(e);
  saveUser();
  await reopenTrace();
  selectExt('user', extSel.i);
});
$('extDel').addEventListener('click', async () => {
  const btn = $('extDel');
  if (!btn.dataset.armed) {
    btn.dataset.armed = '1'; btn.textContent = 'Click again to delete';
    setTimeout(() => { delete btn.dataset.armed; btn.textContent = 'Delete'; }, 3000);
    return;
  }
  delete btn.dataset.armed; btn.textContent = 'Delete';
  if (extSel.kind === 'preset') S.presets.splice(extSel.i, 1);
  else if (extSel.kind === 'builtin') { S.hiddenExt.add(extensions[extSel.i].name); saveHidden(); }
  else { S.userExt.splice(extSel.i, 1); saveUser(); await reopenTrace(); }
  applyPresets();
  extSel = null;
  selectFirstExt();
});
$('extSrc').addEventListener('keydown', e => {
  if (e.key !== 'Tab' || e.target.readOnly) return;
  e.preventDefault();
  document.execCommand('insertText', false, '  ');
});
$('dc').addEventListener('change', () => { if (native) native.invoke('audio_set', { gain: gainLin(), highpass: $('dc').checked }); else if (audio.playing) { pause(); play(); } });
$('gain').addEventListener('input', () => {
  $('gainVal').textContent = `${+$('gain').value > 0 ? '+' : ''}${$('gain').value} dB`;
  if (native) native.invoke('audio_set', { gain: gainLin(), highpass: $('dc').checked });
  else if (audio.gain) audio.gain.gain.value = gainLin();
  audioView.draw();
});
async function scanDevices() {
  const [names, def] = await native.invoke('audio_devices');
  const sel = $('outDev'), cur = sel.value;
  sel.innerHTML = `<option value="">System default${def ? ` (${esc(def)})` : ''}</option>` +
    [...new Set([...names, ...(cur ? [cur] : [])])].map(n => `<option value="${esc(n)}"${names.includes(n) ? '' : ' disabled'}>${esc(n)}${names.includes(n) ? '' : ' (not connected)'}</option>`).join('');
  sel.value = cur;
}
if (native) {
  $('outDevWrap').hidden = false;
  scanDevices();
  for (const ev of ['pointerenter', 'focus', 'mousedown']) $('outDev').addEventListener(ev, scanDevices);
  $('outDevScan').addEventListener('click', scanDevices);
  $('outDev').addEventListener('change', () => { if (audio.playing) native.invoke('audio_play', { device: $('outDev').value || null, pos: currentTime() / 1e12 }); });
}
$('audioLanes').addEventListener('change', e => {
  if (e.target.dataset.route !== undefined) { S.route[e.target.dataset.route] = e.target.value; buildBuffer(); return; }
  const k = e.target.dataset.k;
  if (k === undefined) return;
  if (e.target.checked) S.mute.delete(+k); else S.mute.add(+k);
  buildBuffer(); audioView.draw();
});
$('saveWav').addEventListener('click', async () => {
  const base = S.fileName.replace(/\.(btt|csv|xml|txt|snout|pcapng?)$/i, '') || 'trace';
  const usable = S.decoded.filter(d => d.pcm.length && d.status);
  const kind = $('saveKind').value;
  if (kind === 'wav') {
    if (!audio.channels) buildBuffer();
    const [L, R] = audio.channels;
    const gain = gainLin();
    const finish = x => {
      const dc = $('dc').checked && x.length ? x.reduce((a, v) => a + v, 0) / x.length : 0;
      return x.map(v => (v - dc) * gain);
    };
    await saveBytes(`${base}.wav`, new Uint8Array(wav([finish(L), finish(R)], audio.sr)), 'audio/wav');
  } else if (kind === 'silent') {
    const sr = mixRate(), len = mixLength(sr);
    const channels = usable.map(d => onTimeline(d, sr, len, d.pcm.map((v, i) => (d.status[Math.floor(i / d.ns)] === RECEIVED ? v : 0))));
    await saveBytes(`${base} gaps silent.wav`, new Uint8Array(wav(channels, sr)), 'audio/wav');
  } else if (kind === 'lc3') {
    for (const d of usable) {
      const frames = d.cfg.frame ? d.frameList.map(f => f && d.cfg.frame(f)) : d.frameList;
      if (!(await saveBytes(`${base} ${d.stream.label}.lc3`.replace(/[\\/:]/g, '-'), lc3File(frames, d.cfg, d.ns)))) break;
    }
  } else if (kind === 'csv') {
    await saveBytes(`${base} frames.csv`, new TextEncoder().encode(frameReport(usable)), 'text/csv');
  }
});
$('plcMode').value = S.gapsSilent ? 'silent' : 'conceal';
$('plcMode').addEventListener('change', () => {
  S.gapsSilent = $('plcMode').value === 'silent';
  localStorage.setItem('opensnout.plc', $('plcMode').value);
  decodeAll();
});
// Off by default; when off, the per-lane frame counts are hidden too.
$('frameStatus').checked = localStorage.getItem('opensnout.frameStatus') === 'on';
document.body.classList.toggle('no-frame-status', !$('frameStatus').checked);
$('frameStatus').addEventListener('change', () => {
  localStorage.setItem('opensnout.frameStatus', $('frameStatus').checked ? 'on' : 'off');
  document.body.classList.toggle('no-frame-status', !$('frameStatus').checked);
  audioView.draw();
});
$('audioCanvas').addEventListener('mousemove', e => {
  const n = S.decoded.length, r = e.target.getBoundingClientRect();
  const lh = (r.height - 16) / n, d = S.decoded[Math.floor((e.clientY - r.top) / lh)];
  let tip = '';
  if (d?.status && $('frameStatus').checked) {
    const t = audioView.origin + ((e.clientX - r.left) / r.width) * audioView.span;
    const iso = d.stream.isoIntervalUs, f = Math.floor((t - d.t0) / (iso * 1e6));
    if (d.status[f] === IDLE) tip = 'Idle: nobody sent on this stream';
    else if (d.status[f] !== undefined && d.status[f] !== RECEIVED) {
      const [a, b] = gapAt(d.status, f);
      let conc = 0;
      for (let i = a; i <= b; i++) if (d.status[i] === CONCEALED) conc++;
      tip = `Frames ${a}–${b} lost (${(((b - a + 1) * iso) / 1e6).toFixed(3)} s): ${conc} concealed, ${b - a + 1 - conc} muted`;
    }
  }
  e.target.title = tip;
});

for (const b of document.querySelectorAll('[data-tab]')) {
  b.addEventListener('click', () => {
    for (const x of document.querySelectorAll('[data-tab]')) { x.classList.toggle('active', x === b); x.setAttribute('aria-selected', x === b); }
    const tab = b.dataset.tab;
    $('audioView').classList.toggle('hidden', tab !== 'audio');
    $('timingView').classList.toggle('hidden', tab !== 'timing');
    $('audioControls').classList.toggle('hidden', tab !== 'audio');
    (tab === 'audio' ? audioView : timing).draw();
  });
}

function closeTrace() {
  timing.measure = audioView.measure = null;
  listFollow.release(); timing.follow.release();
  pause();
  Object.assign(S, { model: null, rows: [], expanded: new Set(), sel: null, selIndex: undefined, pktItem: [], streams: [], decoded: [],
    traceEnd: 0, cursorT: null, playT: 0, fileName: '', mute: new Set(), route: {} });
  Object.assign(audio, { offset: 0, channels: null, buffer: null });
  $('fileName').textContent = '';
  $('saveBtn').disabled = true;
  $('search').value = '';
  $('device').innerHTML = '<option value="">All Devices</option>';
  $('codec').value = 'auto';
  $('manualCodec').hidden = true;
  $('rows').innerHTML = '';
  $('spacer').style.height = '0px';
  $('count').textContent = '';
  $('details').innerHTML = '<p class="placeholder">No Selection</p>';
  $('hex').innerHTML = '<p class="placeholder">No Selection</p>';
  $('audioLanes').innerHTML = '';
  $('timingLanes').innerHTML = '';
  for (const id of ['play', 'stop', 'saveWav']) $(id).disabled = true;
  for (const c of ['audioCanvas', 'timingCanvas']) { const el = $(c); el.getContext('2d').clearRect(0, 0, el.width, el.height); }
  traceState();
}

function keyText(model) {
  const status = k => { try { return k.status?.(model); } catch { return null; } };
  return keyKinds(userExtensions(), builtins()).map(status).filter(t => typeof t === 'string' && t).map(t => ` · ${t}`).join('');
}

async function derivedKeys(model) {
  const lists = await Promise.all(activeExtensions().map(x => Promise.resolve().then(() => x.deriveKeys?.(model)).catch(() => [])));
  return lists.flatMap(l => (Array.isArray(l) ? l : [])).filter(k => typeof k?.kind === 'string' && k.key instanceof Uint8Array);
}

S.keyText = {};
const keyLines = kind => (S.keyText[kind] || '').split('\n').map(l => l.trim()).filter(Boolean);
const keyValues = kinds => Object.fromEntries(kinds.map(k => [k.kind, keyList(keyLines(k.kind).map(l => k.parse(l)))]));
const addTraceKeys = list => { for (const k of list) if (!S.traceKeys.some(t => t.kind === k.kind && hex(t.key) === hex(k.key))) S.traceKeys.push(k); };

$('keysBtn').addEventListener('click', () => {
  const tk = S.traceKeys || [];
  const seen = new Set();
  const rows = tk.filter(k => { const h = `${k.kind}:${hex(k.key)}`; if (seen.has(h)) return false; seen.add(h); return true; })
    .map(k => `<li><code>${hex(k.key.slice().reverse()).replace(/ /g, '')}</code> <span class="muted">${esc(k.note || k.kind)}</span></li>`);
  $('traceKeys').innerHTML = S.model ? (rows.length ? `<p>From this trace (shown most-significant byte first):</p><ul>${rows.join('')}</ul>` : '<p class="muted">This trace stores no keys.</p>') : '';
  $('keyKinds').innerHTML = keyKinds(userExtensions(), builtins()).map(k => `<h3>${esc(k.label || k.kind)}</h3>${k.about ? `<p class="muted">${esc(k.about)}</p>` : ''}
    <textarea data-kind="${esc(k.kind)}" rows="4" cols="52" spellcheck="false" placeholder="${esc(k.placeholder || '')}">${esc(keyLines(k.kind).join('\n'))}</textarea>`).join('');
  $('keysErr').textContent = '';
  $('keysDlg').showModal();
});
$('keysApply').addEventListener('click', e => {
  const entered = {};
  for (const k of keyKinds(userExtensions(), builtins())) {
    const text = [...$('keyKinds').querySelectorAll('textarea')].find(t => t.dataset.kind === k.kind).value;
    const bad = text.split('\n').map(l => l.trim()).find(l => l && !k.parse(l));
    if (bad !== undefined) { e.preventDefault(); $('keysErr').textContent = `${k.label || k.kind}: "${bad}" is not valid`; return; }
    entered[k.kind] = text;
  }
  S.keyText = { ...S.keyText, ...entered };
  reopenTrace();
});

const bundledName = source => source.match(/name\s*:\s*(['"`])([^'"`]+)\1/)?.[2] || 'unnamed extension';
function runBundled(name, sources) {
  if (!sources.length) return [];
  const d = $('bundleDlg');
  $('bundleMsg').textContent = `${name} includes ${sources.length === 1 ? 'an extension' : `${sources.length} extensions`}:`;
  $('bundleList').innerHTML = sources.map(s => `<li>${esc(bundledName(s))}</li>`).join('');
  d.returnValue = '';
  d.showModal();
  return new Promise(resolve => d.addEventListener('close', async () => {
    if (d.returnValue !== 'yes') { resolve([]); return; }
    const loaded = await Promise.all(sources.map(source => loadExtension(source).then(x => ({ source, x }), e => { status(`${bundledName(source)}: ${e.message}`); return null; })));
    resolve(loaded.filter(Boolean));
  }, { once: true }));
}

function allKeys() {
  const out = [...(S.traceKeys || [])];
  for (const [kind, list] of Object.entries(keyValues(keyKinds(userExtensions(), builtins())))) for (const key of list) out.push({ kind, key, note: 'entered by hand' });
  const seen = new Set();
  return out.filter(k => { const h = `${k.kind}:${hex(k.key)}`; return !seen.has(h) && seen.add(h); });
}

function saveableExtensions() {
  const used = x => S.model?.used?.has(x) || S.streams.some(s => s.ext === x);
  return [...(S.bundle?.ext || []), ...S.userExt.filter(e => e.x)].map(e => ({ source: e.source, name: e.x.name, used: used(e.x) }));
}

$('saveBtn').addEventListener('click', () => {
  if (!S.packets?.length) return;
  const list = saveableExtensions();
  $('saveExt').innerHTML = list.length ? list.map((e, i) => `<li><label><input type="checkbox" data-i="${i}" ${e.used ? 'checked' : ''}> ${esc(e.name)}${e.used ? '' : ' <span class="muted">(not used by this trace)</span>'}</label></li>`).join('') : '<li class="muted">You have no extensions of your own.</li>';
  const keys = allKeys().length;
  $('saveKeys').closest('p').hidden = !keys;
  $('saveKeysLabel').textContent = `Include ${keys} encryption key${keys === 1 ? '' : 's'}`;
  $('saveFmt').dispatchEvent(new Event('change'));
  $('saveDlg').showModal();
});
$('saveFmt').addEventListener('change', () => { $('saveOpts').hidden = $('saveFmt').value !== 'snout'; });
$('saveDlg').addEventListener('close', async () => {
  if ($('saveDlg').returnValue !== 'save') return;
  const fmt = $('saveFmt').value, base = (S.fileName || 'trace').replace(/[:/]/g, '.').replace(/\.(btt|csv|xml|txt|snout|pcapng|pcap)$/i, '');
  const list = saveableExtensions();
  // While capturing, the view holds only the last minute: save everything captured so far.
  const packets = cap.on ? cap.packets.slice() : S.packets;
  const data = fmt === 'pcap' ? toPcap(packets)
    : fmt === 'txt' ? new TextEncoder().encode(toTxt(packets, S.model?.links))
    : await writeSnout({
      packets,
      extensions: [...$('saveExt').querySelectorAll('input:checked')].map(c => list[+c.dataset.i].source),
      presets: [...new Set(S.streams.map(s => s.ext?.preset).filter(Boolean))],
      keys: $('saveKeys').checked ? allKeys() : [],
    });
  if (await saveBytes(`${base}.${fmt}`, data) && packets === S.live) packets.saved = true;
});

async function saveBytes(name, data, type = 'application/octet-stream') {
  if (native) {
    try { const path = await native.invoke('save_file', data, { headers: { name: encodeURIComponent(name) } }); if (path) status(`Saved ${path}`); return !!path; } catch (e) { status(`Could not save: ${e}`); return false; }
  }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([data], { type }));
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  return true;
}

async function reopenTrace() {
  if (S.buf) await openTrace(S.fileName || 'trace', S.buf);
  else if (S.live && !cap.on) { const name = S.fileName; closeTrace(); S.traceKeys = []; await showPackets(name, S.live, performance.now()); }
}

async function openTrace(name, buf) {
  if (cap.on) await stopCapture();
  closeTrace();
  status(`Opening ${name}…`);
  await nextFrame();
  let t0 = performance.now();
  await userReady;
  try {
    const u8 = new Uint8Array(buf), btt = isBtt(u8), snout = !btt && isSnout(u8) ? await readSnout(u8) : null;
    if (!snout) S.bundle = null;
    else if (S.bundle?.buf !== buf) { S.bundle = { buf, presets: snout.presets, ext: await runBundled(name, snout.extensions) }; t0 = performance.now(); }
    const trace = snout || (btt ? openBtt(buf) : isPcap(u8) ? readPcap(u8) : openExport(buf, { extensions: userExtensions() }));
    S.buf = buf;
    S.live = null;
    S.traceKeys = snout ? snout.keys : btt ? (await readLtks(buf).catch(() => [])).map(k => ({ kind: 'ltk', key: k.ltk, note: `${k.a} ↔ ${k.b}` })) : [];
    await showPackets(name, trace.packets, t0);
  } catch (e) {
    console.error(e);
    status(`Could not open ${name}: ${e.message}`);
  }
}

// mode: 'live' for each update of a capture, 'stopped' for the whole capture after it. Both keep the view where it was.
async function showPackets(name, packets, t0, mode = '') {
  const live = mode === 'live';
  const extensions = userExtensions(), entered = keyValues(keyKinds(userExtensions(), builtins()));
  const keys = more => {
    const out = {};
    for (const k of [...S.traceKeys, ...more]) (out[k.kind] ||= []).push(k.key);
    for (const [kind, list] of Object.entries(entered)) out[kind] = [...(out[kind] || []), ...list];
    return out;
  };
  S.packets = packets;
  $('saveBtn').disabled = false;
  let model = buildModel(packets, { keys: keys([]), extensions });
  if (live && cap.on) await followLinks(model);
  if (!live) {
    const derived = await derivedKeys(model);
    if (derived.length) { model = buildModel(packets, { keys: keys(derived), extensions }); addTraceKeys(derived); }
  }
  const keep = mode && S.model ? { dev: $('device').value,
    ...remember(S.model.items, { sel: S.sel, expanded: S.expanded, topRow: S.rows[Math.floor($('body').scrollTop / ROW)] }) } : null;
  Object.assign(S, { model, fileName: name });
  if (!keep) Object.assign(S, { expanded: new Set(), sel: null, selIndex: undefined, cursorT: null, playT: 0, mute: new Set(), route: {} });
  S.pktItem = new Array(packets.length);
  for (const it of model.items) for (const p of it.packets) S.pktItem[p.index] = it;
  const last = packets[packets.length - 1];
  const followTiming = !keep || timingFollows();
  S.traceEnd = last.t + last.dur;
  const devs = [...model.devices.values()].filter(d => d.name || d.listed).sort((a, b) => b.packets - a.packets);
  $('device').innerHTML = `<option value="">All Devices</option>${devs.map(d => `<option value="${d.addr}">${esc(d.label)}</option>`).join('')}`;
  $('fileName').textContent = name;
  if (live || keep) {
    if (keep) $('device').value = keep.dev;
    // Audio while capturing: decode again with every poll (cheap next to the model). The view keeps following the end unless moved.
    const followAudio = !keep || audioView.origin + audioView.span >= S.liveAudioEnd - 1e9;
    S.streams = audioStreams(model, extraExtensions(), builtins());
    if (followAudio) { audioView.origin = packets[0].t; audioView.span = S.traceEnd - packets[0].t; }
    S.liveAudioEnd = S.traceEnd;
    if (!keep || !live) labelCodecMenu();
    decodeAll(live);
    const body = $('body');
    const follow = !keep || listFollow.follows(atListEnd());
    if (keep) Object.assign(S, restore(model.items, keep));
    setupLanes();
    traceState();
    rebuildRows(true);
    if (follow) body.scrollTop = body.scrollHeight;
    else {
      body.scrollTop = rowIndex(S.rows, keep.topRow) * ROW + body.scrollTop % ROW;
      listFollow.placed(body.scrollTop);
    }
    renderRows();
    if (!keep) timing.span = LIVE_SPAN_PS;
    if (followTiming) timing.origin = Math.max(packets[0].t, S.traceEnd - timing.span);
    timing.draw();
    if (live) return;
    // The whole capture can hold keys that the last update did not have.
    if (S.sel) showDetails(S.sel);
  } else {
    S.streams = audioStreams(model, extraExtensions(), builtins());
    audio.offset = 0; audio.channels = null; audio.buffer = null;
    setupLanes();
    rebuildRows(false);
    timing.origin = packets[0].t; timing.span = 5e11;
    audioView.origin = 0; audioView.span = S.traceEnd;
    labelCodecMenu();
    decodeAll();
    const first = S.rows.findIndex(r => r.it.cat === 'iso');
    selectRow(first >= 0 ? first : 0);
  }
  showForgetPreset();
  const bad = model.items.filter(i => i.cat === 'bg').length;
  status(`${name} — ${packets.length.toLocaleString()} packets in ${(S.traceEnd / 1e12).toFixed(2)} s, ${model.items.length.toLocaleString()} items (${bad.toLocaleString()} background), ` +
    `${S.streams.length} audio stream${S.streams.length === 1 ? '' : 's'}${keyText(model)} · opened in ${Math.round(performance.now() - t0)} ms`);
}

$('file').addEventListener('change', async e => {
  const f = e.target.files[0];
  e.target.value = '';
  if (f) openTrace(f.name, await f.arrayBuffer());
});
let dragDepth = 0;
window.addEventListener('dragenter', e => { e.preventDefault(); dragDepth++; $('drop').classList.remove('hidden'); });
window.addEventListener('dragleave', () => { if (--dragDepth <= 0) $('drop').classList.add('hidden'); });
window.addEventListener('dragover', e => e.preventDefault());
window.addEventListener('drop', async e => {
  e.preventDefault(); dragDepth = 0; $('drop').classList.add('hidden');
  const f = e.dataTransfer.files[0];
  if (f && /\.m?js$/i.test(f.name)) importExtension(await f.text());
  else if (f) openTrace(f.name, await f.arrayBuffer());
});

const LIVE_WINDOW_PS = 60e12;
const LIVE_SPAN_PS = 2e12;
const cap = { on: false, boards: [], packets: [], sent: new Set(), stats: [], timer: 0, name: '', lastN: 0, lastT: 0, firmware: [], flashing: false };
S.live = null;
const USB2_HINT = 'USB 2 connection, too slow: use a USB 3 port, hub and cable';
const capMsg = t => { $('capMsg').textContent = t; };

async function checkBoard(addr) {
  try { return { ...(await native.invoke('board_status', { addr })), addr, ok: true }; } catch (e) { return { addr, ok: false, error: String(e).replace(/ \(os error \d+\)$/, '') }; }
}

function renderBoards() {
  const ok = cap.boards.filter(b => b.ok);
  const row = (b, i) => {
    const band = BANDS[i];
    const role = !b.ok ? (b.error === 'Checking…' ? 'Checking…' : `<span class="bad">Not answering (${esc(b.error)})</span>`)
      : band ? `${band.name}: ${band.range}, ${band.channels}` : 'Not used: two boards already hear the whole band';
    const link = !b.ok ? '' : b.ethernet_mbps >= 1000 ? ` · ${esc(b.ethernet_mbps)} Mbit/s` : ` · <span class="bad">${esc(b.ethernet_mbps || 'no')} Mbit/s link, needs gigabit</span>`;
    const usb = b.ok && b.usb2 ? ` · <span class="bad">${USB2_HINT}</span>` : '';
    const fw = b.ok ? boardFirmware(b.firmware, cap.firmware) : null;
    const version = fw ? ` · ${esc(fw.text)}${fw.update ? ` · <button type="button" class="link" data-update>Update available</button>` : ''}` : '';
    return `<div class="cap-board"><div><b>${esc(b.addr)}</b>${b.fake ? ' <span class="muted">(test board)</span>' : ''}<small>${role}${link}${usb}${version}</small></div>` +
      `<button type="button" data-rm="${esc(b.addr)}">Remove</button></div>`;
  };
  $('capBoards').innerHTML = cap.boards.length ? [...ok, ...cap.boards.filter(b => !b.ok)].map(b => row(b, ok.indexOf(b))).join('') : '<p class="muted">No boards yet.</p>';
  $('capStart').disabled = !ok.length;
  localStorage.setItem('opensnout.boards', JSON.stringify(cap.boards.map(b => b.addr)));
}

function addBoards(list) {
  for (const b of list) {
    const i = cap.boards.findIndex(x => x.addr === b.addr);
    if (i >= 0) cap.boards[i] = b; else cap.boards.push(b);
  }
  renderBoards();
}

async function listPorts() {
  const ports = await native.invoke('serial_ports');
  const cur = $('capPort').value;
  $('capPort').innerHTML = ports.length ? ports.map(([p, d]) => `<option value="${esc(p)}">${esc(p.replace('/dev/cu.', ''))}: ${esc(d)}</option>`).join('')
    : '<option value="">No board connected over USB</option>';
  if (ports.some(([p]) => p === cur)) $('capPort').value = cur;
  flashReady();
}

const flashReady = () => { $('capFlash').disabled = cap.flashing || !$('capPort').value || !cap.firmware.length; };

/** Reads which firmware can be installed. Without internet, the list from last time still offers what is kept on this computer. */
async function listFirmware() {
  let index, note = '';
  try {
    const r = await fetch(`${FIRMWARE_URL}index.json`, { cache: 'no-cache', signal: AbortSignal.timeout(10000) });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    index = await r.json();
    cap.firmware = usableVersions(index);
    localStorage.setItem('opensnout.firmware', JSON.stringify(index));
  } catch (e) {
    cap.firmware = usableVersions(JSON.parse(localStorage.getItem('opensnout.firmware') || '{"versions":[]}'));
    note = cap.firmware.length ? 'No connection to the firmware list. A version you installed before still works.' : 'The firmware list could not be loaded. Check your internet connection and open this window again.';
  }
  const cur = $('capFw').value;
  $('capFw').innerHTML = cap.firmware.map((v, i) => `<option value="${esc(v.version)}">${esc(v.version)}${i ? '' : ' (recommended)'}</option>`).join('') || '<option value="">No firmware</option>';
  if (cap.firmware.some(v => v.version === cur)) $('capFw').value = cur;
  $('capFwNote').textContent = note;
  if (!note) firmwareNote();
  flashReady();
  renderBoards();
}

function firmwareNote() {
  const v = cap.firmware.find(x => x.version === $('capFw').value);
  $('capFwNote').textContent = v ? `${v.date}. ${v.notes}` : '';
}

async function installFirmware() {
  const port = $('capPort').value, msg = t => { $('capFlashMsg').textContent = t; };
  const v = cap.firmware.find(x => x.version === $('capFw').value);
  cap.flashing = true; flashReady();
  $('capProg').hidden = false; $('capProg').value = 0;
  let timer = 0;
  try {
    msg(`Getting firmware ${v.version}…`);
    const parts = await firmwareParts(v, fileStore());
    const body = new Uint8Array(parts.reduce((n, [, b]) => n + b.length, 0));
    let at = 0;
    for (const [, b] of parts) { body.set(b, at); at += b.length; }
    timer = setInterval(async () => { const [step, f] = await native.invoke('flash_progress'); msg(`${step}…`); $('capProg').value = f; }, 200);
    await native.invoke('flash_firmware', body, { headers: { port, parts: JSON.stringify(parts.map(([o, b]) => [o, b.length])) } });
    clearInterval(timer); timer = 0;
    $('capProg').value = 1;
    msg(`Firmware ${v.version} is installed. New board: go on with step 2. Updated board: click Find Boards in about 30 seconds.`);
  } catch (e) {
    msg(`Not installed: ${e.message || e}`);
  } finally {
    if (timer) clearInterval(timer);
    cap.flashing = false; flashReady();
  }
}

function addPackets(list) {
  if (!list.length) return false;
  const fresh = list.map(x => livePacket(x, 0));
  const ordered = !cap.packets.length || fresh[0].t >= cap.packets[cap.packets.length - 1].t;
  for (const p of fresh) cap.packets.push(p);
  if (!ordered || fresh.some((p, i) => i && p.t < fresh[i - 1].t)) cap.packets.sort((a, b) => a.t - b.t);
  return true;
}

function liveStatus() {
  const now = performance.now(), n = cap.packets.length;
  const rate = Math.round((n - cap.lastN) / Math.max(0.001, (now - cap.lastT) / 1000));
  cap.lastN = n; cap.lastT = now;
  const board = b => {
    if (b.error) return `${b.addr}: ${b.error}`;
    if (!b.datagrams) return `${b.addr}: no samples yet`;
    // A board whose sample count stands still is not streaming, whatever the totals say.
    const seen = (cap.seen[b.addr] ||= { datagrams: -1, at: now });
    if (b.datagrams !== seen.datagrams) Object.assign(seen, { datagrams: b.datagrams, at: now });
    if (now - seen.at > 3000) return `${b.addr}: NO SAMPLES for ${Math.round((now - seen.at) / 1000)} s`;
    const all = b.lost + b.overruns + b.datagrams, lost = b.lost / all, behind = b.overruns / all;
    const restarts = b.restarts ? `, decoder restarted ${b.restarts}×` : '';
    const state = [lost > 0.001 && `${(lost * 100).toFixed(1)}% of samples lost on the network${cap.boards.find(x => x.addr === b.addr)?.usb2 ? ` (${USB2_HINT})` : ''}`, behind > 0.001 && `${(behind * 100).toFixed(1)}% dropped, this computer is too slow`].filter(Boolean).join(', ');
    return `${b.addr}: ${state || 'streaming'}${restarts}`;
  };
  const span = n ? (cap.packets[n - 1].t - cap.packets[0].t) : 0;
  status(`Capturing · ${n.toLocaleString()} packets (${rate}/s)${span > LIVE_WINDOW_PS ? ` · showing the last ${LIVE_WINDOW_PS / 1e12} s` : ''} · ${[...cap.stats.map(board), cap.watchError].filter(Boolean).join(' · ')}`);
}

const watchKey = w => `${w.aa}:${w.crcInit}:${w.crcPoly}:${w.crcBits}:${w.whitening}`;
async function followLinks(model) {
  const list = watchList(model).filter(w => !cap.sent.has(watchKey(w)));
  if (!list.length) return;
  try {
    await native.invoke('capture_watch', { list });
    for (const w of list) cap.sent.add(watchKey(w));
    cap.watchError = '';
  } catch (e) { cap.watchError = `Cannot follow new links: ${e}`; }
}

async function pollCapture() {
  if (!cap.on) return;
  const t = performance.now();
  try {
    const r = await native.invoke('capture_poll').catch(() => null);
    if (r && cap.on) {
      cap.stats = r.boards;
      if (addPackets(r.packets)) {
        // Only the last LIVE_WINDOW_PS is rebuilt on each poll, so the work per poll stays flat on long captures. Stop opens all of it.
        const from = cap.packets.at(-1).t - LIVE_WINDOW_PS;
        let lo = 0, hi = cap.packets.length;
        while (lo < hi) { const mid = (lo + hi) >> 1; if (cap.packets[mid].t < from) lo = mid + 1; else hi = mid; }
        const shown = cap.packets.slice(lo);
        shown.forEach((p, i) => { p.index = i; });
        await showPackets(cap.name, shown, t, 'live');
      }
      liveStatus();
    }
  } catch (e) {
    status(`Capture display failed: ${e.message}`);
  } finally {
    // Each poll rebuilds the whole trace, which grows with the capture: wait three times as long, so the window stays responsive.
    if (cap.on) cap.timer = setTimeout(pollCapture, Math.max(500, 3 * (performance.now() - t)));
  }
}

async function startCapture() {
  const boards = cap.boards.filter(b => b.ok).slice(0, BANDS.length);
  capMsg('Starting…');
  $('capStart').disabled = true;
  try {
    await native.invoke('capture_start', { boards: boards.map((b, i) => [b.addr, BANDS[i].center]) });
  } catch (e) {
    capMsg(`Could not start: ${e}`);
    $('capStart').disabled = false;
    return;
  }
  $('capDlg').close();
  closeTrace();
  Object.assign(S, { buf: null, live: null, traceKeys: [] });
  Object.assign(cap, { on: true, packets: [], sent: new Set(), stats: [], seen: {}, lastN: 0, lastT: performance.now(), name: `Live capture ${new Date().toLocaleTimeString()}` });
  $('fileName').textContent = cap.name;
  $('capBtn').querySelector('span').textContent = 'Stop Capture';
  $('capBtn').classList.add('on');
  $('updateBar').hidden = true;
  status(`Capturing from ${boards.map(b => b.addr).join(' and ')}. Waiting for packets…`);
  cap.timer = setTimeout(pollCapture, 500);
}

async function stopCapture() {
  cap.on = false;
  clearTimeout(cap.timer);
  status('Stopping…');
  const r = await native.invoke('capture_poll').catch(() => null);
  if (r) addPackets(r.packets);
  await native.invoke('capture_stop').catch(() => {});
  $('capBtn').querySelector('span').textContent = 'Live Capture';
  $('capBtn').classList.remove('on');
  if (!cap.packets.length) { status('Capture stopped. No packets were received.'); return; }
  cap.packets.forEach((p, i) => { p.index = i; });
  S.live = cap.packets;
  cap.packets = [];
  pause();
  await showPackets(cap.name, S.live, performance.now(), 'stopped');
}

if (native) {
  $('capBtn').hidden = false;
  $('welcomeCap').hidden = false;
  $('welcomeCap').addEventListener('click', () => $('capBtn').click());
  $('capBtn').addEventListener('click', async () => {
    if (cap.on) { stopCapture(); return; }
    cap.boards = JSON.parse(localStorage.getItem('opensnout.boards') || '[]').map(addr => ({ addr, ok: false, error: 'Checking…' }));
    renderBoards();
    capMsg('');
    if (!cap.flashing) { $('capProg').hidden = true; $('capFlashMsg').textContent = ''; }
    $('capSetup').open = !cap.boards.length;
    $('capDlg').showModal();
    listPorts();
    listFirmware();
    cap.boards = await Promise.all(cap.boards.map(b => checkBoard(b.addr)));
    renderBoards();
  });
  $('capFind').addEventListener('click', async () => {
    $('capFind').disabled = true;
    capMsg('Looking on your networks…');
    // Find Boards also refreshes the list: saved boards that no longer answer are dropped.
    const [found, saved] = await Promise.all([native.invoke('boards_find').catch(() => []), Promise.all(cap.boards.map(b => checkBoard(b.addr)))]);
    const dropped = saved.filter(b => !b.ok).length;
    cap.boards = saved.filter(b => b.ok);
    addBoards(found.map(b => ({ ...b, ok: true })));
    const gone = dropped ? ` Removed ${dropped} that did not answer.` : '';
    capMsg(cap.boards.length ? `${cap.boards.length} board${cap.boards.length === 1 ? '' : 's'} ready.${gone}`
      : 'No boards found. Check that each board is on Ethernet and this Mac is on the same network, or type the address shown in the board\'s log. A board plugged straight into this computer needs about 30 seconds and the firmware from Set up or update a board.');
    $('capFind').disabled = false;
  });
  const addTyped = async () => {
    const addr = $('capAddr').value.trim();
    if (!addr) return;
    capMsg(`Asking ${addr}…`);
    const b = await checkBoard(addr);
    if (!b.ok) { capMsg(`No board answered at ${addr}: ${b.error}`); return; }
    $('capAddr').value = '';
    capMsg('');
    addBoards([b]);
  };
  $('capAdd').addEventListener('click', addTyped);
  $('capAddr').addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); addTyped(); } });
  $('capBoards').addEventListener('click', e => {
    if ('update' in e.target.dataset) { $('capSetup').open = true; $('capSetup').scrollIntoView({ block: 'nearest' }); return; }
    const a = e.target.dataset.rm;
    if (a === undefined) return;
    cap.boards = cap.boards.filter(b => b.addr !== a);
    renderBoards();
  });
  $('capPorts').addEventListener('click', listPorts);
  $('capSetup').addEventListener('toggle', () => { if ($('capSetup').open) listPorts(); });
  $('capFlash').addEventListener('click', installFirmware);
  $('capFw').addEventListener('change', firmwareNote);
  $('capPort').addEventListener('change', flashReady);
  $('capStart').addEventListener('click', startCapture);
}

const updater = window.__TAURI__?.updater;
let update = null;

/** asked: the user chose Check for Updates, so also say when there is none. */
async function checkForUpdate(asked) {
  if (!updater || update?.busy) return;
  if (asked) status('Checking for updates…');
  try {
    update = await updater.check({ timeout: 15000 });
  } catch (e) {
    if (asked) status(`Could not check for updates: ${e}`);
    return;
  }
  if (!update) { if (asked) status('OpenSnout is up to date.'); return; }
  if (asked) status('Ready');
  $('updateText').textContent = `OpenSnout ${update.version} is available. You have ${update.currentVersion}.`;
  $('updateNow').textContent = 'Update and Restart';
  $('updateBar').hidden = cap.on;
}

async function installUpdate() {
  const text = t => { $('updateText').textContent = t; };
  if (cap.on || cap.flashing) { text(cap.on ? 'Stop the capture before you update.' : 'Wait until the board firmware is installed.'); return; }
  if (S.live && !S.live.saved && !update.warned) {
    update.warned = true;
    text('Your capture is not saved. Updating closes it.');
    $('updateNow').textContent = 'Update Anyway';
    return;
  }
  update.busy = true;
  $('updateNow').disabled = $('updateLater').disabled = $('capBtn').disabled = true;
  try {
    let total = 0, got = 0;
    text('Downloading…');
    await update.downloadAndInstall(({ event, data }) => {
      if (event === 'Started') total = data.contentLength;
      else if (event === 'Progress') { got += data.chunkLength; if (total) text(`Downloading… ${Math.round(100 * got / total)}%`); }
      else text('Installing…');
    });
    await native.invoke('restart');
  } catch (e) {
    text(`Not updated: ${e}`);
    $('updateNow').textContent = 'Try Again';
    update.busy = false;
    $('updateNow').disabled = $('updateLater').disabled = $('capBtn').disabled = false;
  }
}
$('updateNow').addEventListener('click', installUpdate);
$('updateLater').addEventListener('click', () => { $('updateBar').hidden = true; });

(async () => {
  try {
    S.lc3 = await loadLc3(await (await fetch('wasm/lc3.wasm')).arrayBuffer());
  } catch (e) {
    status(`LC3 decoder not loaded (${e.message}). Serve the app over http, not file://.`);
  }
  if (native) {
    const openQueued = async () => {
      for (const path of await native.invoke('opened_files')) openTrace(path.split(/[\\/]/).pop(), await native.invoke('read_opened', { path }));
    };
    window.__TAURI__.event.listen('open-files', openQueued);
    openQueued();
    checkForUpdate();
  }
  const url = new URLSearchParams(location.search).get('trace');
  if (url) {
    const r = await fetch(url);
    if (r.ok) openTrace(url.split('/').pop(), await r.arrayBuffer());
    else status(`Could not fetch ${url}: HTTP ${r.status}`);
  }
})();

new ResizeObserver(() => { if (S.model) renderRows(); }).observe($('body'));

// size: how wide or high the panel is with the pointer there. Audio and Timing share the width of their lane names.
for (const [bars, prop, axis, min, max, size] of [
  ['#splitV', '--side', 'x', 380, 0.5, (e, r) => r.right - e.clientX - 2],
  ['#splitH', '--bottom', 'y', 150, 0.6, (e, r) => r.bottom - e.clientY - 2],
  ['#splitData', '--data', 'y', 60, 0.7, (e, r) => r.bottom - e.clientY - 2 - $('dataTitle').offsetHeight],
  ['.split-lanes', '--lanes', 'x', 100, 0.6, (e, r) => e.clientX - r.left],
]) for (const bar of document.querySelectorAll(bars)) {
  const layout = document.querySelector('.layout'), saved = +localStorage.getItem(`opensnout${prop}`);
  if (saved) layout.style.setProperty(prop, `${saved}px`);
  bar.addEventListener('pointerdown', e => {
    e.preventDefault();
    const r = layout.getBoundingClientRect();
    bar.setPointerCapture(e.pointerId);
    document.body.classList.add('resizing');
    document.body.style.cursor = axis === 'x' ? 'col-resize' : 'row-resize';
    const move = ev => {
      const px = Math.round(Math.max(min, Math.min((axis === 'x' ? r.width : r.height) * max, size(ev, r))));
      layout.style.setProperty(prop, `${px}px`);
      localStorage.setItem(`opensnout${prop}`, px);
    };
    const up = () => { bar.removeEventListener('pointermove', move); document.body.classList.remove('resizing'); document.body.style.cursor = ''; };
    bar.addEventListener('pointermove', move);
    bar.addEventListener('pointerup', up, { once: true });
  });
  bar.addEventListener('dblclick', () => { layout.style.removeProperty(prop); localStorage.removeItem(`opensnout${prop}`); });
}

document.body.classList.toggle('native', !!native);
traceState();
const THEME_KEY = 'opensnout.theme';
const THEME_PREFS = ['system', 'light', 'dark'];
const THEME_NAMES = { system: 'System', light: 'Light', dark: 'Dark' };
const systemDark = matchMedia('(prefers-color-scheme: dark)');
const nextTheme = pref => THEME_PREFS[(THEME_PREFS.indexOf(pref) + 1) % THEME_PREFS.length];
const themePref = () => (THEME_PREFS.includes(localStorage.getItem(THEME_KEY)) ? localStorage.getItem(THEME_KEY) : 'system');
function applyTheme() {
  const pref = themePref();
  document.documentElement.dataset.theme = pref === 'system' ? (systemDark.matches ? 'dark' : 'light') : pref;
  $('themeBtn').dataset.pref = pref;
  $('themeBtn').title = `Appearance: ${THEME_NAMES[pref]}. Click for ${THEME_NAMES[nextTheme(pref)]}.`;
  $('themeBtn').setAttribute('aria-label', `Appearance: ${THEME_NAMES[pref]}`);
  loadColors();
  timing.draw();
  audioView.draw();
}
$('themeBtn').addEventListener('click', () => {
  const next = nextTheme(themePref());
  if (next === 'system') localStorage.removeItem(THEME_KEY); else localStorage.setItem(THEME_KEY, next);
  applyTheme();
});
systemDark.addEventListener('change', applyTheme);
applyTheme();
$('welcomeOpen').addEventListener('click', () => $('file').click());

const showList = name => document.querySelector(`[data-list="${name}"]`).click();
const showTab = name => document.querySelector(`.tab[data-tab="${name}"]`).click();
const toggleDetails = () => {
  document.body.classList.toggle('no-side');
  localStorage.setItem('opensnout.details', document.body.classList.contains('no-side') ? 'hidden' : 'shown');
  timing.draw(); audioView.draw();
};
if (localStorage.getItem('opensnout.details') === 'hidden') document.body.classList.add('no-side');
const shortcuts = {
  o: () => $('file').click(), s: () => { if (!$('saveBtn').disabled) $('saveBtn').click(); }, f: () => $('search').focus(), 1: () => showTab('audio'), 2: () => showTab('timing'), 3: () => showList('items'), 4: () => showList('packets'),
  'shift+k': () => $('keysBtn').click(), 'shift+e': () => $('extBtn').click(), 'alt+i': toggleDetails,
};
if (!native) {
  document.addEventListener('keydown', e => {
    if (!(e.metaKey || e.ctrlKey)) return;
    const key = `${e.altKey ? 'alt+' : ''}${e.shiftKey ? 'shift+' : ''}${e.code.replace(/^(Key|Digit)/, '').toLowerCase()}`;
    if (shortcuts[key]) { e.preventDefault(); shortcuts[key](); }
  });
}

async function copyText(text) {
  try { await navigator.clipboard.writeText(text); }
  catch {
    const t = Object.assign(document.createElement('textarea'), { value: text });
    document.body.append(t); t.select(); document.execCommand('copy'); t.remove();
  }
  status(`Copied ${text.length > 60 ? `${text.slice(0, 57)}…` : text}`);
}

const shownView = () => ($('timingView').classList.contains('hidden') ? audioView : timing);
const zoomKey = /Mac/.test(navigator.platform) ? '⌘' : 'Ctrl';
for (const [id, k, name] of [['zoomIn', 0.5, 'Zoom in'], ['zoomOut', 2, 'Zoom out']]) {
  $(id).title = `${name} (pinch, or hold ${zoomKey} and scroll)`;
  $(id).addEventListener('click', () => shownView().zoom(k));
}
const menuApi = window.__TAURI__?.menu;
if (menuApi) {
  const item = (text, action, accelerator) => ({ text, action, accelerator });
  const sep = { item: 'Separator' };
  menuApi.Menu.new({ items: [
    { text: 'OpenSnout', items: [{ item: { About: { name: 'OpenSnout' } } }, item('Check for Updates…', () => checkForUpdate(true)), sep, { item: 'Services' }, sep, { item: 'Hide' }, { item: 'HideOthers' }, { item: 'ShowAll' }, sep, { item: 'Quit' }] },
    { text: 'File', items: [
      item('Open Trace…', shortcuts.o, 'CmdOrCtrl+O'),
      sep,
      item('Live Capture…', () => $('capBtn').click(), 'Shift+CmdOrCtrl+L'),
      item('Save Trace…', () => { if (!$('saveBtn').disabled) $('saveBtn').click(); }, 'CmdOrCtrl+S'),
      item('Save Audio as WAV…', () => { if (!$('saveWav').disabled) $('saveWav').click(); }, 'Shift+CmdOrCtrl+S'),
      sep, { item: 'CloseWindow' },
    ] },
    { text: 'Edit', items: [{ item: 'Undo' }, { item: 'Redo' }, sep, { item: 'Cut' }, { item: 'Copy' }, { item: 'Paste' }, { item: 'SelectAll' }, sep, item('Find…', shortcuts.f, 'CmdOrCtrl+F')] },
    { text: 'View', items: [
      item('Audio', shortcuts[1], 'CmdOrCtrl+1'), item('Timing', shortcuts[2], 'CmdOrCtrl+2'), sep,
      item('Items', shortcuts[3], 'CmdOrCtrl+3'), item('Packets', shortcuts[4], 'CmdOrCtrl+4'), sep,
      item('Zoom In', () => shownView().zoom(0.5), 'CmdOrCtrl+='), item('Zoom Out', () => shownView().zoom(2), 'CmdOrCtrl+-'), item('Zoom to Fit', () => shownView().fit(), 'CmdOrCtrl+0'), sep,
      item('Show or Hide Details', toggleDetails, 'Alt+CmdOrCtrl+I'), sep, { item: 'Fullscreen' },
    ] },
    { text: 'Trace', items: [
      item('Play or Pause', () => { if (!$('play').disabled) $('play').click(); }),
      item('Stop', () => { if (!$('stop').disabled) $('stop').click(); }), sep,
      item('Encryption Keys…', shortcuts['shift+k'], 'Shift+CmdOrCtrl+K'), item('Extensions…', shortcuts['shift+e'], 'Shift+CmdOrCtrl+E'),
    ] },
    { text: 'Window', items: [{ item: 'Minimize' }, { item: 'Maximize' }] },
  ] }).then(m => m.setAsAppMenu()).catch(e => status(`Menu: ${e}`));
}

function contextItems(e) {
  const hexOf = u8 => hex(u8).replace(/ /g, '');
  const row = e.target.closest('#body .row');
  if (row) {
    const r = S.rows[+row.dataset.i];
    if (!r) return [];
    selectRow(+row.dataset.i, { scroll: false });
    const p = r.p || r.it.primary, payload = r.p ? null : r.it.payload;
    return [
      { text: 'Copy Row', action: () => copyText([...row.children].map(c => c.textContent.trim()).join('\t')) },
      { text: 'Copy Packet Bytes', action: () => copyText(hexOf(S.model.plain?.get(p.index) || p.air)) },
      ...(payload?.length ? [{ text: 'Copy Payload', action: () => copyText(hexOf(payload)) }] : []),
      { text: 'Copy Time', action: () => copyText(fmtT(r.t)) },
      { text: 'Copy Access Address', action: () => copyText(`0x${p.aa.toString(16).toUpperCase().padStart(8, '0')}`) },
      ...(r.p ? [] : [{ item: 'Separator' }, { text: S.expanded.has(r.it.id) ? 'Collapse' : 'Expand', action: () => toggle(+row.dataset.i) }]),
    ];
  }
  const line = e.target.closest('#details .line');
  if (line) {
    const name = line.querySelector('.name').textContent, value = line.querySelector('.value').textContent;
    const off = +line.dataset.off, len = +line.dataset.len, p = S.sel && (S.sel.p || S.sel.it.primary);
    const bytes = p && off >= 0 && len > 0 ? (S.model.plain?.get(p.index) || p.air).subarray(off, off + len) : null;
    return [
      { text: 'Copy Value', action: () => copyText(value) },
      { text: 'Copy Name and Value', action: () => copyText(`${name}: ${value}`) },
      ...(bytes?.length ? [{ text: 'Copy Field Bytes', action: () => copyText(hexOf(bytes)) }] : []),
    ];
  }
  if (e.target.closest('#hex') && S.sel) {
    const p = S.sel.p || S.sel.it.primary, sel = String(getSelection());
    return [
      ...(sel ? [{ item: 'Copy' }] : []),
      { text: 'Copy All Bytes', action: () => copyText(hexOf(S.model.plain?.get(p.index) || p.air)) },
    ];
  }
  return [];
}

if (menuApi) {
  document.addEventListener('contextmenu', async e => {
    if (e.target.closest('input, textarea')) return;
    e.preventDefault();
    const items = contextItems(e);
    if (items.length) (await menuApi.Menu.new({ items })).popup().catch(() => {});
  });
}
window.addEventListener('focus', () => { loadColors(); timing.draw(); audioView.draw(); });
