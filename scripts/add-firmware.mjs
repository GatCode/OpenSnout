// Lists a firmware build in firmware/index.json: node scripts/add-firmware.mjs 1.1.0 "What changed"
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';

const [version, notes = ''] = process.argv.slice(2);
if (!/^\d+\.\d+\.\d+$/.test(version || '')) throw new Error('usage: node scripts/add-firmware.mjs <x.y.z> "What changed"');
const root = new URL('../firmware/', import.meta.url);
const parts = [['bootloader.bin', 0x2000], ['partition-table.bin', 0x8000], ['esp_sdr.bin', 0x10000]].map(([name, offset]) => {
  const b = readFileSync(new URL(`${version}/${name}`, root));
  return { name, offset, size: b.length, sha256: createHash('sha256').update(b).digest('hex') };
});
const file = new URL('index.json', root);
let versions = [];
try { ({ versions } = JSON.parse(readFileSync(file, 'utf8'))); } catch (e) { if (e.code !== 'ENOENT') throw e; }
if (versions.some(v => v.version === version)) throw new Error(`${version} is already listed. Give a changed build a new version: apps keep the files of a version.`);
versions.unshift({ version, date: new Date().toISOString().slice(0, 10), protocol: 2, notes, parts });
writeFileSync(file, `${JSON.stringify({ versions }, null, 2)}\n`);
