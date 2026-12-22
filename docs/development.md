# Development

## Layout

| Path | Content |
| --- | --- |
| `app/index.html`, `app/main.js`, `app/style.css` | UI |
| `app/lib/btt.js` | `.btt` reader: block container, streams, records, air packets |
| `app/lib/pcap.js` | `.pcap` and `.pcapng` reader and `.pcap` writer for Bluetooth LE link type 256 |
| `app/lib/export.js` | CSV, XML and TXT packet exports: dewhitening, access addresses by CRC, BIS addresses from the BIG seed, links claimed by extensions |
| `app/lib/ble.js` | LE decoding: CRC (8 to 32 bits), advertising, extended/periodic advertising, AD structures, BIS PDUs |
| `app/lib/model.js` | Runs the extensions over a trace: links, list items, Details, lanes |
| `app/lib/conn.js` | Shared by the Connection and CIS extensions: direction, link-layer Details, list items |
| `app/lib/details.js`, `app/lib/format.js` | The Details pane: Link-Layer Information, the extensions' `details`, audio decoding nodes |
| `app/lib/crypto.js` | AES-128, AES-CMAC and the AES-CCM decryption the link layer uses |
| `app/lib/audio.js` | Audio streams from the extensions, codec selection, WAV writer |
| `app/lib/lc3.js`, `app/wasm/lc3.wasm` | LC3 / LC3plus decoder (google/liblc3 v1.1.3, Apache 2.0, in `vendor/liblc3`) |
| `wasm/` | Decoder glue and build script |
| `src-tauri/` | Tauri desktop shell (serves `app/` in a native window, saves files, plays audio on a chosen device) |
| `test/check.mjs` | Self-check against a trace, with expected values from a reference analyzer |
| `test/cis.mjs` | Self-check for AES-CCM, connection decryption and CIS audio |
| `test/bis-enc.mjs` | Self-check for broadcast-code decryption of an encrypted BIG |
| `test/debug-key.mjs` | Self-check for LTK derivation from an SMP debug-key pairing |
| `app/ext/builtin/` | Built-in protocols as extensions: advertising, BIG, connection (ACL, LLCP, L2CAP), CIS, GATT, SMP, ASCS |
| `app/ext/` | Example extensions: `grptlk.js` (group-talk audio) |
| `test/grptlk.mjs` | Self-check for the extension hooks with the GRPTLK extension |
| `app/lib/userext.js` | Loads extensions written in the in-app editor, with every call guarded |
| `test/userext.mjs` | Self-check for editor extensions: template, syntax errors, throwing `match` |
| `test/hooks.mjs` | Self-check for every protocol hook, the observe rule, details, keys, replace, per-link CRC and whitening, live packets, and links recovered from CSV, XML and TXT exports |
| `test/rows.mjs` | Self-check for the list: items or single packets, filters, search |
| `test/follow.mjs` | Self-check for following a live capture: holding still on a selection, keeping the list's place |
| `test/route.mjs` | Self-check for the speaker routing rules |
| `test/reframe.mjs` | Self-check against a trace: BIS packets with a wrong length are reframed, pass their CRC and match the copies received directly |
| `test/trace.mjs` | Helper: finds a sample trace or skips the test |
| `test/export.mjs` | Self-check for CSV, XML and TXT exports against the same trace as `.btt` |
| `test/pcap.mjs` | Self-check for `.pcap` and `.pcapng` reading: both byte orders, timestamp resolutions, whitening, signal, link-type errors, and the round trip of a `.btt` trace |
| `test/robust.mjs` | Self-check for hostile input: a `.btt` block loop, audio gaps and ISO interval 0, decoders that throw, and non-numeric `.snout` columns |
| `app/lib/live.js` | Live capture: receiver packets to OpenSnout packets, access addresses to listen for, TXT saving |
| `test/live.mjs` | Self-check for live capture: a trace replayed as the receivers report it, with its CRC errors and truncated packets, and the TXT round trip |
| `src-tauri/src/sniff.rs` | BLE receiver for 40 MSa/s I/Q: channelizer, GFSK demodulator, CRC (`cargo test` covers it) |
| `src-tauri/src/board.rs` | ESP32-S31 board control, discovery and UDP streaming |
| `app/lib/firmware.js` | Finds, downloads and checks board firmware |
| `src-tauri/src/flash.rs` | Firmware install over the UART port (espflash) |
| `src-tauri/examples/fakeboard.rs` | Stand-in board for testing live capture without hardware |
| `mcp/opensnout-mcp.mjs` | MCP server for AI agents: traces, Details, timing, audio, keys, extensions and live capture without the window |
| `test/firmware.mjs` | Self-check for the firmware list, the download check and `latest.json` |
| `test/mcp.mjs` | Self-check for the MCP server: handshake, tools, folder limits, a trace opened and decoded |

## Release

1. Raise the version in `package.json`, `package-lock.json`, `src-tauri/Cargo.toml`, `src-tauri/Cargo.lock`, `src-tauri/tauri.conf.json` and `mcp/opensnout-mcp.mjs`, commit, and push.
2. Push a tag with that version:

   ```bash
   git tag v0.1.3 && git push origin v0.1.3
   ```

3. GitHub Actions tests, builds and signs everything and creates a draft release ([release.yml](../.github/workflows/release.yml)). To only build, start the workflow by hand on the Actions page.
4. Check the draft on the Releases page and click **Publish release**. Installed apps then offer the update.

An installed app finds an update through `latest.json` in the newest release, and installs it only if it is signed with the project's key. The public key is in `src-tauri/tauri.conf.json`. The private key is the Actions secret `TAURI_SIGNING_PRIVATE_KEY`. GitHub never shows a secret again, so keep a copy somewhere safe: without the key, installed apps can no longer update themselves.

Firmware for the boards has its own versions and needs no release: see [firmware](../firmware/README.md).

## Build and test

The sample traces are not in this repository. The tests look for them in `~/Downloads` or in the folder you give. A test skips its trace checks when the trace is missing.

Rebuild the decoder (needs clang and `wasm-ld`, `brew install lld`):

```bash
./wasm/build.sh
```

Run every self-check, and the Rust tests, lints and formatting check:

```bash
npm test
cd src-tauri && cargo test --release && cargo clippy --release --all-targets && cargo fmt --check
```

Check the reader and decoder against a trace:

```bash
node test/check.mjs ~/Downloads/LC3PLUS.btt
```

```bash
node test/cis.mjs ~/Downloads/nRF5340_audio_CIS_1GW_2HS_link-key.btt
```

```bash
node test/bis-enc.mjs ~/Downloads/BIS_enc.btt
```

```bash
node test/export.mjs ~/Downloads
```

```bash
node test/live.mjs ~/Downloads/BIS.btt
```

```bash
node test/mcp.mjs ~/Downloads
```

```bash
cd src-tauri && cargo test --release
```

## The .btt format (as far as known)

`app/lib/btt.js` documents the layout found so far. The file holds 1 KiB of header, then linked blocks: a 12-byte header, the payload and a 16-byte trailer. The blocks chain into GUID-named streams. The capture stream holds records of the form `[kind u8][len u32][time u64 ps]`. Kind numbers are assigned per file (the air packet is kind 5 in some traces, kind 2 in others), so the reader detects the air-packet kind. It is an air packet: duration, RF channel, signal, access address, PHY, then the PDU as received. Kind 3 is a JSON descriptor of the data sources. Kind 4 (per-packet RF measurements) and kinds 0, 1, 2 (analyzer state) are read but not decoded yet. Security settings (including LE long-term keys) sit in separate streams as deflate-compressed XML. The two signal bytes of air packets are shown raw: their mapping to dBm is not known yet.
