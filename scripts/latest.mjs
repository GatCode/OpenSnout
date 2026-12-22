// Writes latest.json, which installed apps read to find an update: node scripts/latest.mjs <folder with the installers and .sig files> ["What changed"]
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const [dir, notes = ''] = process.argv.slice(2);
if (!dir) throw new Error('usage: node scripts/latest.mjs <folder> ["What changed"]');
const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const conf = JSON.parse(readFileSync(new URL('../src-tauri/tauri.conf.json', import.meta.url), 'utf8'));
// Key and signature are base64 of a minisign file, whose second line holds 2 bytes of algorithm and 8 bytes of key number.
const keyNumber = b64 => Buffer.from(Buffer.from(b64, 'base64').toString().split('\n')[1] || '', 'base64').toString('hex', 2, 10);
const files = readdirSync(dir);
const platforms = {};
for (const [platform, end] of [['darwin-aarch64', '.app.tar.gz'], ['windows-x86_64', `_${version}_x64-setup.exe`], ['linux-x86_64', `_${version}_amd64.deb`]]) {
  const found = files.filter(f => f.endsWith(end));
  if (found.length !== 1) throw new Error(`need one *${end} in ${dir}, found ${found.length}`);
  const signature = readFileSync(join(dir, `${found[0]}.sig`), 'utf8').trim();
  if (keyNumber(signature) !== keyNumber(conf.plugins.updater.pubkey)) throw new Error(`${found[0]} is signed with another key: installed apps would refuse it`);
  platforms[platform] = {
    signature,
    url: `https://github.com/GatCode/OpenSnout/releases/download/v${version}/${encodeURIComponent(found[0])}`,
  };
}
writeFileSync(join(dir, 'latest.json'), `${JSON.stringify({ version, notes, pub_date: new Date().toISOString(), platforms }, null, 2)}\n`);
