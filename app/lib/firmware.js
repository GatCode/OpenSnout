// Board firmware is not part of the app: it is listed in firmware/index.json of the repository and downloaded when needed.
export const FIRMWARE_URL = 'https://raw.githubusercontent.com/GatCode/OpenSnout/main/firmware/';
export const PROTOCOL = 2;

/** Negative when version a is older than b. */
export function compareVersions(a, b) {
  const x = a.split('.').map(Number), y = b.split('.').map(Number);
  return x[0] - y[0] || x[1] - y[1] || x[2] - y[2];
}

/** The versions this app can talk to, newest first. */
export function usableVersions(index) {
  return index.versions.filter(v => /^\d+\.\d+\.\d+$/.test(v.version) && v.protocol === PROTOCOL).sort((a, b) => compareVersions(b.version, a.version));
}

/** What to show for a board: its version, and whether a newer one can be installed. */
export function boardFirmware(installed, versions) {
  const known = /^\d+\.\d+\.\d+$/.test(installed || '');
  return { text: known ? `Firmware ${installed}` : 'Firmware version unknown', update: !!versions.length && (!known || compareVersions(installed, versions[0].version) < 0) };
}

/** The checked files of one version as [offset, bytes]. store keeps them, so a version can be installed again without internet. */
export async function firmwareParts(v, store, get = fetch) {
  const parts = [];
  for (const p of v.parts) {
    let b = await store.get(p.sha256);
    if (!b) {
      const r = await get(`${FIRMWARE_URL}${v.version}/${p.name}`).catch(() => { throw new Error(`firmware ${v.version} could not be downloaded. Check your internet connection.`); });
      if (!r.ok) throw new Error(`${p.name} could not be downloaded (HTTP ${r.status})`);
      b = new Uint8Array(await r.arrayBuffer());
    }
    const sha = [...new Uint8Array(await crypto.subtle.digest('SHA-256', b))].map(x => x.toString(16).padStart(2, '0')).join('');
    if (b.length !== p.size || sha !== p.sha256) { await store.delete(p.sha256); throw new Error(`${p.name} is damaged. Try again.`); }
    await store.set(p.sha256, b);
    parts.push([p.offset, b]);
  }
  return parts;
}

/** Keeps firmware files on this computer. */
export function fileStore() {
  const open = new Promise((resolve, reject) => {
    const r = indexedDB.open('opensnout.firmware', 1);
    r.onupgradeneeded = () => r.result.createObjectStore('files');
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
  // Without a store, firmware can still be installed: it is downloaded each time.
  const run = (mode, f) => open.then(db => new Promise((resolve, reject) => {
    const r = f(db.transaction('files', mode).objectStore('files'));
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  })).catch(() => undefined);
  return { get: k => run('readonly', s => s.get(k)), set: (k, v) => run('readwrite', s => s.put(v, k)), delete: k => run('readwrite', s => s.delete(k)) };
}
