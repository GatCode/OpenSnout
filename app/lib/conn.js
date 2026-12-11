import { F } from './ble.js';

export const PS_PER_US = 1e6;
const T_IFS_US = 150;
export const NEW_EVENT_GAP_PS = 2 * T_IFS_US * PS_PER_US;
export const NEW_SUBEVENT_GAP_PS = T_IFS_US * PS_PER_US;
export const INTERVAL_UNIT_US = 1250;
export const DATA_HEADER_AAD_MASK = 0xe3;
export const MIC_LENGTH = 4;

const hexByte = x => `0x${x.toString(16).padStart(2, '0')}`;
export const aaHex = aa => aa.toString(16).toUpperCase().padStart(8, '0');
export const dirText = d => (d === 'C' ? 'Central to Peripheral' : 'Peripheral to Central');
const encWhy = c => (!c.encReq || !c.encRsp ? 'Encrypted: LL_ENC_REQ / LL_ENC_RSP not captured, so the session key cannot be derived'
  : !c.keys?.length ? 'Encrypted: no key (add the LTK with Keys…)' : 'Encrypted: none of the keys matches this connection');

export const linkTracking = () => ({ lastEnd: -Infinity, lastDir: 'P', sn: {}, ctr: {}, prevPlain: {} });

export function nextDirection(link, p, newEventGapPs) {
  const dir = p.t - link.lastEnd > newEventGapPs ? 'C' : link.lastDir === 'C' ? 'P' : 'C';
  link.lastEnd = p.t + p.dur;
  link.lastDir = dir;
  return dir;
}

export function decodeLinkPacket(p, ci, conn, header, emptyTitle, api) {
  const h = p.air[4], len = p.air[5];
  const fields = [F('Direction', dirText(ci.dir), -1, 0), F('Header', `${hexByte(h)} ${hexByte(len)}`, 4, 2, header)];
  if (ci.retrans) fields.push(F('Retransmission', 'Same SN as the previous packet in this direction', -1, 0));
  if (ci.encrypted) fields.push(F('Encryption', ci.plain ? 'Decrypted (MIC OK)' : encWhy(conn), 6 + len - MIC_LENGTH, MIC_LENGTH));
  if (ci.plain && ci.encrypted) { const decrypted = Uint8Array.from(p.air); decrypted.set(ci.plain, 6); api.plain(p, decrypted); }
  if (ci.result) fields.push(...ci.result.fields);
  else if (ci.plain && ci.plain.length) fields.push(F('Payload', `${ci.plain.length} bytes`, 6, ci.plain.length));
  api.decoded(p, { title: ci.result?.title || emptyTitle, fields });
}

export function linkItems(p, ci, conn, key, api) {
  const { linkState } = api.state;
  const st = linkState.get(key) || {};
  linkState.set(key, st);
  const base = { conn, cis: ci.cis, devs: [conn.central, conn.peripheral], comm: `Central: ${api.label(conn.central)} <-> Peripheral: ${api.label(conn.peripheral)}`, app: 'LE-LL', status: 'OK' };
  const group = (kind, title) => {
    if (st.group?.kind !== kind) st.group = api.item(p, { ...base, cat: 'conn', title, kind, count: 0, retr: 0 });
    else api.add(st.group, p);
    st.group.count++;
    if (ci.retrans) st.group.retr++;
  };
  return { st, base, group };
}

export function finishGroup(it) {
  it.sub = `x ${it.count}${it.retr ? `, ${it.retr} retries` : ''}, ${((it.end - it.t) / 1e12).toFixed(it.end - it.t > 1e12 ? 1 : 3)} s`;
}
