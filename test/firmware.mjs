// The board firmware list, the version picker's rules and the download check, plus latest.json for app updates.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FIRMWARE_URL, PROTOCOL, boardFirmware, compareVersions, firmwareParts, usableVersions } from '../app/lib/firmware.js';

const root = new URL('../firmware/', import.meta.url);
const index = JSON.parse(readFileSync(new URL('index.json', root), 'utf8'));
const usable = usableVersions(index);
assert(usable.length, 'this app can install at least one version');
for (const v of index.versions) for (const p of v.parts) {
  const b = readFileSync(new URL(`${v.version}/${p.name}`, root));
  assert.equal(b.length, p.size, `${v.version}/${p.name}`);
  assert.equal(createHash('sha256').update(b).digest('hex'), p.sha256, `${v.version}/${p.name}`);
}

assert(compareVersions('1.10.0', '1.9.3') > 0);
const listed = usableVersions({ versions: ['1.9.0', '1.10.0', 'x'].map(version => ({ version, protocol: PROTOCOL })).concat({ version: '2.0.0', protocol: PROTOCOL + 1 }) });
assert.deepEqual(listed.map(v => v.version), ['1.10.0', '1.9.0'], 'newest first, without a protocol this app does not know');
assert.deepEqual(boardFirmware('1.9.0', listed), { text: 'Firmware 1.9.0', update: true });
assert.equal(boardFirmware('1.10.0', listed).update, false);
assert.deepEqual(boardFirmware(undefined, listed), { text: 'Firmware version unknown', update: true });
assert.equal(boardFirmware(undefined, []).update, false, 'no hint without a list');

const memory = () => { const m = new Map(); return { get: async k => m.get(k), set: async (k, v) => { m.set(k, v); }, delete: async k => { m.delete(k); }, m }; };
const fromRepo = async url => new Response(readFileSync(new URL(url.slice(FIRMWARE_URL.length), root)));
const offline = async () => { throw new TypeError('Load failed'); };
const store = memory(), v = usable[0];
const parts = await firmwareParts(v, store, fromRepo);
assert.deepEqual(parts.map(([o, b]) => [o, b.length]), v.parts.map(p => [p.offset, p.size]));
assert.equal((await firmwareParts(v, store, offline)).length, v.parts.length, 'a downloaded version installs again without internet');
await assert.rejects(firmwareParts(v, memory(), offline), /internet/);
await assert.rejects(firmwareParts(v, memory(), async () => new Response('', { status: 404 })), /HTTP 404/);
const bad = memory();
await assert.rejects(firmwareParts(v, bad, async () => new Response(new Uint8Array(v.parts[0].size))), /damaged/);
assert.equal(bad.m.size, 0, 'a damaged file is not kept');

const conf = JSON.parse(readFileSync(new URL('../src-tauri/tauri.conf.json', import.meta.url), 'utf8'));
assert(conf.app.security.csp.includes(new URL(FIRMWARE_URL).origin), 'the app may load the firmware');
const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const dir = mkdtempSync(join(tmpdir(), 'opensnout-latest-'));
// Not a real signature: only the key number is checked here.
const sigBy = b64 => Buffer.from(`untrusted comment: test\n${Buffer.from(b64, 'base64').toString().split('\n')[1]}\n`).toString('base64');
const sig = sigBy(conf.plugins.updater.pubkey);
try {
  for (const f of ['OpenSnout.app.tar.gz', `OpenSnout_${version}_x64-setup.exe`, `OpenSnout_${version}_amd64.deb`]) { writeFileSync(join(dir, f), ''); writeFileSync(join(dir, `${f}.sig`), `${sig}\n`); }
  execFileSync('node', [new URL('../scripts/latest.mjs', import.meta.url).pathname, dir]);
  const latest = JSON.parse(readFileSync(join(dir, 'latest.json'), 'utf8'));
  assert.equal(latest.version, version);
  assert.deepEqual(Object.keys(latest.platforms), ['darwin-aarch64', 'windows-x86_64', 'linux-x86_64']);
  assert.equal(latest.platforms['linux-x86_64'].signature, sig);
  assert(latest.platforms['darwin-aarch64'].url.endsWith(`/v${version}/OpenSnout.app.tar.gz`));
  writeFileSync(join(dir, `OpenSnout_${version}_amd64.deb.sig`), Buffer.from(`c\n${Buffer.alloc(74).toString('base64')}\n`).toString('base64'));
  assert.throws(() => execFileSync('node', [new URL('../scripts/latest.mjs', import.meta.url).pathname, dir], { stdio: 'pipe' }), /another key/);
} finally { rmSync(dir, { recursive: true }); }
console.log('ok');
