import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { existsSync, mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import assert from 'node:assert/strict';
import { toPcap } from '../app/lib/pcap.js';

const dir = process.argv[2] || `${process.env.HOME}/Downloads`;
const out = mkdtempSync(`${tmpdir()}/opensnout-mcp-`);
const srv = spawn(process.execPath, [new URL('../mcp/opensnout-mcp.mjs', import.meta.url).pathname], {
  stdio: ['pipe', 'pipe', 'inherit'], env: { ...process.env, OPENSNOUT_ROOTS: `${dir}:${out}`, OPENSNOUT_CAPTURE: '' },
});
const pending = new Map();
let next = 0;
createInterface({ input: srv.stdout }).on('line', l => { const m = JSON.parse(l); pending.get(m.id)?.(m); });
const rpc = (method, params) => new Promise(r => { const id = ++next; pending.set(id, r); srv.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`); });
const tool = async (name, args = {}) => {
  const { result } = await rpc('tools/call', { name, arguments: args });
  const text = result.content[0].text;
  return result.isError ? { error: text } : JSON.parse(text);
};

const init = await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '0' } });
assert.equal(init.result.protocolVersion, '2025-06-18');
assert.ok(init.result.capabilities.tools);
srv.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
const { tools } = (await rpc('tools/list')).result;
assert.ok(tools.every(t => t.inputSchema.type === 'object' && t.description));
assert.equal((await rpc('nope')).error.code, -32601);
assert.match((await tool('summary')).error, /No trace is open/);
assert.match((await tool('open_trace', { path: '/etc/hosts' })).error, /outside the allowed folders/);
assert.match((await tool('capture_start', { boards: ['127.0.0.1'] })).error, /OPENSNOUT_CAPTURE=1/);

const adv = Uint8Array.of(0xd6, 0xbe, 0x89, 0x8e, 0x00, 0x06, 0x11, 0x22, 0x33, 0x44, 0x55, 0x66, 0xa1, 0xb2, 0xc3);
writeFileSync(`${out}/small.pcap`, toPcap([{ t: 1_000_000, rf: 0, aa: 0x8e89bed6, phy: 0, air: adv }]));
assert.equal((await tool('open_trace', { path: `${out}/small.pcap` })).packets, 1);
const outside = `${mkdtempSync(`${tmpdir()}/opensnout-outside-`)}/target.pcap`;
symlinkSync(outside, `${out}/link.pcap`);
assert.match((await tool('save_trace', { path: `${out}/link.pcap` })).error, /outside the allowed folders|ENOENT/);
assert.ok(!existsSync(outside));

if (existsSync(`${dir}/BIS.btt`)) {
  const s = await tool('open_trace', { path: `${dir}/BIS.btt` });
  assert.equal(s.audio_streams.length, 2);
  const iso = await tool('list_items', { filter: 'iso', limit: 1 });
  assert.equal(iso.items[0].category, 'iso');
  const d = await tool('details', { item_id: iso.items[0].id });
  assert.equal(d.details[0].name, 'Link-Layer Information');
  const p = await tool('packets', { item_id: iso.items[0].id });
  assert.equal(p.total, iso.items[0].packets);
  assert.ok(p.packets.every(x => x.end_s > x.t_s));
  const w = await tool('export_wav', { path: `${out}/bis.wav` });
  assert.ok(w.seconds > 40 && statSync(w.path).size > 1e6);
  assert.match((await tool('set_keys', { kind: 'nope', keys: [] })).error, /Unknown key kind/);
  await tool('save_trace', { path: `${out}/bis.pcap` });
  const reopened = await tool('open_trace', { path: `${out}/bis.pcap` });
  assert.equal(reopened.packets, s.packets);
  assert.equal(reopened.audio_streams.length, s.audio_streams.length);
  console.log('ok', s.packets, 'packets,', tools.length, 'tools');
} else console.log('ok (no BIS.btt sample, trace tools skipped)');
srv.stdin.end();
rmSync(out, { recursive: true, force: true });
