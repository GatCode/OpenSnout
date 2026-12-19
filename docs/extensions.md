# Extensions


Every protocol OpenSnout decodes is an extension in `app/ext/builtin/`: advertising, BIGs and BIS (`big.js`), connections with LLCP and L2CAP (`acl.js`), CIS (`cis.js`), ATT and L2CAP signaling (`gatt.js`), SMP (`smp.js`) and ASCS. They talk to each other only through the hooks below, so your own extensions can do everything a built-in one does: add vendor audio on top of LE Audio, or a complete protocol of your own.

**In the app:** **Extensions…** → **+ New extension** opens an editor with a template that lists every hook and the `api` object. **Save and apply** decodes the open trace again at once; the editor shows which streams the extension took over, or the error (syntax errors, and exceptions thrown by any hook, which never break the trace). Below the editor, **Streams in the open trace** lists each stream's codec, SDU size and interval, the values `match` tests. Extensions written here are stored in the app's local storage and apply to every trace. Built-in extensions are read-only; **Copy to new extension** starts from an audio or example extension. **Delete** removes any extension or preset (asks for a second click). A deleted built-in extension stays in the app files and comes back with **Restore deleted**.

**Vendor audio on an LE Audio stream:** `match` decides which BIS or CIS streams the extension takes. Auto then uses `codec`, and Manual keeps `frame`. `fields` adds rows in Details under each SDU. `app/ext/grptlk.js` is a complete example: group-talk SDUs are a 20-byte LC3plus 16 kHz, 5 ms frame plus a 4-byte vendor trailer. When a stream decodes without errors but to silence, the audio lane says so: the settings or the frame layout are probably wrong.

**Your own audio codec:** OpenSnout has LC3, LC3plus and LC3plus High-Resolution built in. For another codec, add a `decode` hook. Give `codec` any name you want:

```js
const { instance } = await WebAssembly.instantiate(Uint8Array.from(atob(WASM_BASE64), c => c.charCodeAt(0)));

export default {
  name: 'My codec',
  match: s => s.big?.base?.subgroups.some(g => g.codecName?.includes('company 0x1234')),
  codec: () => ({ codec: 'MYC', sampleRate: 48000, frameUs: 10000, octets: 60, reason: 'Vendor codec of company 0x1234.' }),
  decode: (frames, cfg) => ({ pcm: myDecode(instance, frames), bad: 0 }),
};
```

- `frames` has one `Uint8Array` per frame, after `frame()`. A lost frame is `null`.
- Return `pcm` as a mono `Float32Array` with samples from -1 to 1, and `bad` as the number of concealed frames.
- `codec` can return `decode` too. Then the extension picks the decoder for each stream: return `decode` for streams in your codec, and leave it out for LC3 streams.
- The extension is an ES module. Top-level `await` works, so you can load a WebAssembly decoder before the first trace opens. Put the WebAssembly bytes in the file as Base64.

**Private extensions:** extensions do not have to be in this repository. Keep the `.js` file where you want, for example in a private repository. Drop it on the OpenSnout window to add it. Drop a new version to replace the old one with the same `name`. The MCP server loads it with `add_extension`.

**A protocol of your own:** an extension can read its own structures from advertising and ACAD, claim access addresses with their own CRC and whitening, and make audio streams of its own. `big.js` and `cis.js` show the whole path. The hooks:

| Hook | Called | Returns |
| --- | --- | --- |
| `keys` (a list, not a function) | when the Keys dialog opens and when a trace is decoded | `{ kind, label, placeholder, about, parse(text), status(model) }` for each kind of key; `parse` returns a `Uint8Array` or `null` |
| `deriveKeys` | once after the first decode of a file | keys found in the trace itself, `[{ kind, key, note }]`; the trace is decoded again with them (SMP uses it for debug-key pairings) |
| `advPdu` | for each PDU on the advertising access address, before the built-in decoding | `{ title, fields, advA }` for a PDU type of your own |
| `ad` | for each AD structure in advertising, periodic advertising and ACAD | Details rows and `info`, kept in `model.ads` |
| `llcp`, `l2cap`, `att` | for each LL control PDU, L2CAP SDU and ATT value in a connection | Details rows and a title |
| `discover` | once per trace, after the built-in protocols | claims access addresses with `api.link({ aa, crcInit, crc, whitening })` |
| `released` | after every `discover`, once per link taken over with `replace`, in every extension (built-in first) | nothing; `released(link, model, api)` gets the old link and drops the state that belongs to it |
| `packet` | for each packet on an access address the extension claimed | a list item with Details rows and payload |
| `finish` | after all packets | |
| `details` | when one of the extension's items or packets is selected | Details nodes after Link-Layer Information, or `null` for the decoded fields |
| `streams`, `lanes` | when the trace is shown | audio streams from the extension's items, rows in Timing. A stream with `idleUs` treats a run of at least that many µs without frames as idle (silence, not a loss), for a stream that is sent only while someone talks |

Hook offsets are relative to the data the hook gets; OpenSnout moves them to the packet so the hex view highlights the right bytes.

Every `advPdu`, `ad`, `llcp`, `l2cap` and `att` hook sees every PDU, in this order: your extensions, then the built-in ones. The first result is shown and later results are ignored. A hook that only needs to see a PDU (to learn parameters, as CIS does with `LL_CIS_IND`) returns `null` or `undefined`. A decoded PDU still reaches every later hook, so a built-in extension keeps its state when your extension shows its own decoding.

`details(item, packet, api)` gets the selected packet, or `null` when the item row is selected. OpenSnout always shows Link-Layer Information first (time, channel, PHY, signal, access address and the CRC as the link's CRC defines it). For an item in an audio stream, OpenSnout adds the codec and decoding rows to the node marked `audio: true`, or to a new node.

`api.link(spec)` fails when another extension owns the access address. `api.link(spec, { replace: true })` takes it over: the previous owner gets no more packets from it, and the Extensions dialog shows a warning under your extension (`model.warnings`). After all `discover` hooks, every extension's `released(link, model, api)` runs for each taken-over link: Connection then removes the connection from `model.conns`, and CIS drops its CIS and their links, so lanes, keys and streams no longer show it. `api.link` only works in `discover`; in any other hook it returns `null` and records an error. `api.unlink(aa)` drops a link the extension owns, in `discover` or `released`.

Keys that the user enters with **Keys…** reach the hooks as `api.keys[kind]`, a list of `Uint8Array`. The built-in kinds are `ltk` (Connection, together with the keys stored in a `.btt` trace and keys derived from SMP debug-key pairing) and `broadcastCode` (BIG). A user extension cannot declare a built-in kind again, and when two user extensions declare the same kind the first wins; the other gets an error. Values that are not a `Uint8Array` are dropped. Keys stay in memory only. A link's `crc` (`poly`, `bits`: 8, 16, 24 or 32) and `whitening` (`'channel'`, `'none'` or a 7-bit seed) default to Bluetooth LE. Live capture follows every claimed link with its own CRC and whitening. The radio stays Bluetooth LE: GFSK at 1M or 2M, a 4-byte access address and a 2-byte header with the payload length in the second byte. Packets on your own access addresses come from `.btt` traces, exports and live capture. An export does not name the access address of a packet: OpenSnout decodes the export, adds the links that the extensions claimed with a CRC of at least 16 bits, and matches the packets again by CRC (and whitening seed) until no new link is found. A claimed link is kept only when at least 2 packets match it.

**As a file** (to ship with OpenSnout): write `app/ext/<name>.js` that exports the object, then import it in `app/ext/index.js` and add it to the list and to `files`.
