# AI agents and headless use (MCP)


`mcp/opensnout-mcp.mjs` is a [Model Context Protocol](https://modelcontextprotocol.io) server. It lets an AI agent such as Claude Code, Claude Desktop or Cursor open traces, read them and capture live, without the window. It runs the same decoding code as the app (`app/lib`, `app/ext`) in Node 20 or later and needs no npm packages. It talks MCP over stdio (newline-delimited JSON-RPC, protocol versions 2024-11-05 to 2025-06-18).

Add it to Claude Code:

```bash
claude mcp add opensnout -- node /path/to/OpenSnout/mcp/opensnout-mcp.mjs
```

For Claude Desktop, Cursor and other clients, add this to the client's MCP configuration:

```json
{ "mcpServers": { "opensnout": { "command": "node", "args": ["/path/to/OpenSnout/mcp/opensnout-mcp.mjs"] } } }
```

Tools:

| Tool | What it does |
| --- | --- |
| `open_trace` | Opens a `.snout`, `.btt`, `.pcap` or `.pcapng` trace, or a CSV, XML or TXT export, and returns the summary. The extensions in a `.snout` file run only with `run_extensions: true`. |
| `summary` | Packet and item counts, devices, links, timing lanes, audio streams, key kinds and their status, extension warnings |
| `list_items` | The Low Energy Overview: filter (`all`, `nobg`, `iso`, `conn`, `adv`), device, search words, time range, paging |
| `details` | The Details tree of an item or packet, with byte ranges, the air bytes, the decrypted bytes and the item's packets |
| `packets` | Packets with start, end, duration, channel, PHY, access address, CRC and RSSI, for timing questions |
| `audio_streams` | Audio streams with the codec chosen, where it came from, and concealed frames |
| `export_wav` | Decodes streams with LC3 into a stereo WAV, routed by audio location as in the app |
| `set_keys` | Enters keys of one kind (`ltk`, `broadcastCode`, or a kind an extension declares) and decodes again |
| `list_extensions`, `add_extension` | Lists extensions and loads a user extension from a `.js` file |
| `save_trace` | Saves the open packets as `.snout` (with the extensions the trace uses and its keys, unless `include_extensions` or `include_keys` is false), `.pcap` or `.txt`, picked by the file extension |
| `capture_find_boards`, `capture_start`, `capture_status`, `capture_stop` | Live capture from one or two boards, as in the app |

Times are seconds from the start of the trace; durations are microseconds. Lists return at most 500 entries per call, with `offset` for the next page.

Safety settings (environment variables of the server):

- `OPENSNOUT_ROOTS`: folders the server may read traces and extensions from and write files to, separated by `:`. Folders that do not exist are skipped. Default: your home folder.
- `OPENSNOUT_CAPTURE=1`: allows the capture tools. They are off by default, because they contact devices on the network. Firmware install is not offered over MCP.
- `OPENSNOUT_BIN`: the OpenSnout binary for live capture. Default: `src-tauri/target/release/opensnout`, then `/Applications/OpenSnout.app/Contents/MacOS/opensnout`.

Live capture runs the app binary as `opensnout --capture-server`: no window, one JSON command per line on stdin (`discover`, `status`, `start`, `poll`, `watch`, `stop`), one JSON reply per line on stdout. The MCP server polls it once a second and tells it which new links to follow, like the app does. Example with Claude Code and capture allowed:

```bash
claude mcp add opensnout -e OPENSNOUT_CAPTURE=1 -- node /path/to/OpenSnout/mcp/opensnout-mcp.mjs
```

## Use the sniffer from another computer

The boards send 40 MSa/s of samples each, so the computer that runs the capture must be on their wired network. Another computer, for example a small dev server, can still use them: it runs the MCP server on the capture computer over SSH. An SSH key with a forced command can only start the MCP server. It gets no shell and no port forwarding, and the tools open and save files only in `OPENSNOUT_ROOTS`. This holds only while that folder contains no scripts (see step 2).

On the capture computer (a Mac in this example):

1. Turn on Remote Login: System Settings > General > Sharing > Remote Login. Allow only your user.
2. Make a folder for traces, for example `mkdir ~/OpenSnoutRemote`. Put nothing but traces in it. The remote side can read and write traces there, and `add_extension` runs any file in it as JavaScript with your user's rights, whatever its extension. A script in that folder gives the remote side full access to your computer.
3. Add the other computer's public key to `~/.ssh/authorized_keys` as one line, with absolute paths (`which node` gives the node path):

```text
command="OPENSNOUT_CAPTURE=1 OPENSNOUT_ROOTS=/Users/you/OpenSnoutRemote /opt/homebrew/bin/node /Users/you/OpenSnout/mcp/opensnout-mcp.mjs",restrict ssh-ed25519 AAAA... devserver
```

To accept the key only over Tailscale, put `from="100.64.0.0/10",` before `command=`. Never add the key without `command="…",restrict`: that gives the other computer a shell.

On the other computer, add the server to Claude Code. SSH runs the forced command whatever command the client asks for:

```bash
claude mcp add opensnout -- ssh -T -i ~/.ssh/opensnout you@capture-mac
```

Use the capture computer's Tailscale name or its LAN address for `capture-mac`. The agent then calls `capture_find_boards`, `capture_start`, `capture_status`, `list_items`, `capture_stop` and `save_trace` as on the capture computer. `save_trace` paths are paths on the capture computer, inside `OPENSNOUT_ROOTS`. Closing the MCP connection stops a running capture.
