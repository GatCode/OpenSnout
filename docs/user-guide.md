# User guide

## Desktop app (Tauri)

Needs Rust (`rustup`) and Node. On Windows also WebView2 (preinstalled on Windows 11); on Linux the WebKitGTK packages listed at https://tauri.app/start/prerequisites/.

```bash
npm install
```

```bash
npm run build
```

On macOS the app lands in `src-tauri/target/release/bundle/macos/OpenSnout.app`. Build the Windows and Linux versions on those systems or in CI. Use `npm run dev` to run without bundling.

## In a browser

```bash
python3 -m http.server 8770 -d app
```

Open http://localhost:8770 in any browser on macOS, Windows or Linux. The page has to be served over http: browsers do not load WebAssembly from `file://`.

Either way, drop a trace file on the window or use **Open trace…**. OpenSnout opens `.snout`, Ellisys `.btt`, and `.pcap` or `.pcapng` captures with Bluetooth LE link type 256. Captures with an absolute clock start at 0 s.

## Packet exports (CSV, XML, TXT)

OpenSnout also opens packet lists exported as text: CSV (`"Depth","Time","Name","Data"`), XML (`<Item time name data>`, base64) and TXT (`time; name; bytes;`). These exports carry no access address, so OpenSnout rebuilds it by CRC from what the trace announces: advertising, SyncInfo, BIGInfo (BIS addresses from the seed) and `CONNECT_IND`. TXT holds the whitened on-air bytes, which also gives the channel. CSV and XML carry no channel; Details then says "Not in the export" and the overview shows `ch ?`. CIS packets in exports stay unassigned, because their address is set up inside the encrypted connection.

## What it shows

- **Overview:** one row per ISO SDU (with its retransmissions), advertising event, or periodic advertising event. Expand a row to see the packets it groups, or choose **Packets** above the list to see every packet on its own row, in time order (in the app also **View > Items** and **View > Packets**). Drag the right edge of a column title to resize the column; double-click it to reset. Filter by category or device, and search text, PDU types (such as `ADV_EXT_IND`), addresses or payload hex. By default the "Hide Background" filter hides packets with CRC errors and unknown access addresses.
- **Connections and CIS:** connections are followed from their `CONNECT_IND`. OpenSnout finds the direction and retransmissions of each packet, and decodes LL control, L2CAP, ATT (with a GATT handle map per server), SMP and ASCS (ASE Control Point operations and ASE states). Empty packets are grouped. When a `.btt` trace stores LE long-term keys (security settings), OpenSnout decrypts the connection with AES-CCM, then the CIS that `LL_CIS_REQ` / `LL_CIS_IND` set up. CIS audio uses the codec that ASCS configured for that CIS. Without a key, connections still show their unencrypted start, and CIS are recognised by their CRC seed but stay encrypted. **Keys…** takes LTKs typed by hand. When one side of an LE Secure Connections pairing used the SMP debug key, OpenSnout derives the LTK itself (ECDH with the published debug private key, then f5), so no key is needed.
- **Encrypted BIS:** BIGInfo shows GIV, GSKD and the payload count. Enter the broadcast code (for example `test`) under **Keys…** to decrypt the BIG. Traces do not store broadcast codes. Encrypted streams are muted; the **Encrypted** checkbox decodes the ciphertext anyway (noise).
- **Details:** link-layer data (channel, PHY, access address, CRC, retransmissions), the decoded PDU, BIGInfo, BASE, and the codec settings used for decoding. Click a field to highlight its bytes in **Data**. Drag the line between the two to resize them.
- **Audio:** one lane per BIS, and per CIS direction that carries audio, with its waveform; play, seek by clicking, scroll, zoom and pan as in Timing, mute lanes, remove DC, set gain. Each lane has a speaker menu (Auto, Both, Left, Right). Auto plays a single track on both speakers, plays left and right tracks as stereo when both sides are present, and otherwise plays every track on both speakers. The **Codec** menu shows what each choice resolves to (Auto, From traffic, From BASE or ASCS) and offers Manual (sample rate, frame duration, High-Resolution). Each audio lane says where its settings came from and why. The decoder includes everything liblc3 supports: LC3 (7.5/10 ms), LC3plus 2.5/5 ms and LC3plus High-Resolution (48/96 kHz, frames up to 625 bytes). Auto picks High-Resolution only at 96 kHz or for frames over 400 bytes, because a 48 kHz HR stream looks like plain LC3 from its settings alone.
- **Missing frames:** When a frame is missing, the decoder fills in the first 100 ms of the gap (packet-loss concealment, PLC) and plays the rest as silence. Turn on **Frame status** (off by default) to see them: each lane counts frames received, concealed and muted, a strip under each waveform marks concealed frames in amber and muted ones in red, muted stretches get a red tint, and zoomed in, concealed samples are drawn in amber. Hover a gap to see its frames and length. Set **PLC** to **Gaps silent** to hear and see the audio with no concealment.
- **Save:** **WAV** saves the mix as you hear it. **WAV, gaps silent** saves one channel per stream with every missing frame as silence. **LC3 frames** saves each stream's encoded frames as captured, as a liblc3 `.lc3` file in which a lost frame is a zero-length record. **Frame report** saves a CSV with one row per frame: stream, time, status and size.
- **Output device (desktop app):** playback runs natively (`src-tauri/src/player.rs`, cpal). The **Output** list is scanned again each time you point at or open it. If the chosen device disconnects (AirPods taken out), playback moves to the system default. When the device comes back, playback moves back to it. "System default" follows macOS when the default changes. The browser version always plays on the browser's default device.
- **Timing:** packets on a time axis, with one lane per broadcaster, BIS, connection, CIS, advertiser (those with a name first) and undetermined packets. Scroll up and down to reach all lanes. Drag the line beside the lane names to make them wider or narrower; double-click it to reset. Pinch, or hold Ctrl or Command and turn the mouse wheel, to zoom around the pointer; the magnifier buttons at the top right zoom too. Swipe sideways, or hold Shift and turn the mouse wheel, to pan. In the app, **View > Zoom In**, **Zoom Out** and **Zoom to Fit** do the same from the keyboard. Drag to measure the time between two points; the ends snap to packet edges, and you can drag them to adjust the measurement. Click anywhere or press Esc to remove it. A click also moves the white cursor there (to the packet's start when it hits a packet), and audio plays from it: press Space to start, or click while playing to jump. Ctrl-drag, Option/Alt-drag or middle-drag also pans. Every retransmission is drawn in a lighter tint of the first copy's color, and a packet with a CRC error is gray. Click a packet to select it.

When the BASE does not match the traffic (for example, LC3 10 ms / 40 bytes declared but 20-byte SDUs every 5 ms), the details show a note. "Auto" then decodes with the observed timing (LC3plus 5 ms).

## Live capture (ESP32-S31)

The desktop app captures live from one or two ESP32-S31 Function-CoreBoards running the `esp32s31-stream` firmware from [esp-sdr](https://github.com/ESPARGOS/esp-sdr). Each board streams 40 MSa/s of I/Q over gigabit Ethernet. One board covers 2402–2440 MHz, which includes advertising channels 37 and 38. A second board covers 2442–2480 MHz, so two boards cover all 40 channels at once and need no channel hopping.

1. **Install the firmware.** Click **Live Capture…** and open **Set up or update a board**. Connect the board's UART USB port and pick it from the list, choose a version, then click **Install Firmware**. OpenSnout downloads the [firmware](../firmware/README.md), checks its SHA-256, and writes it with espflash. It keeps the files, so you need internet only the first time you install a version. Repeat this for the second board.
2. **Connect Ethernet.** Connect each board to a router or switch, or straight to a gigabit Ethernet adapter on your computer. Every link on the path must be gigabit. A USB Ethernet adapter also needs USB 3 all the way: port, hub and cable.
3. **Find the boards.** **Find Boards** checks every address in the /24 networks this Mac is on. You can also type an address, which the board prints in its UART log. OpenSnout remembers the boards for the next capture. **Find Boards** also refreshes the list: it drops saved boards that no longer answer.
4. **Capture.** Click **Start Capture**. The list and the Timing view follow new packets. They stop when you select something or move away from the end; click **Newest** at the bottom of the list, or scroll back to the end, to follow again. Zooming the timeline keeps the newest packets in view. **Stop Capture** keeps your place and decodes the capture, audio included, like an opened trace. **Save Trace…** keeps it (see [Saving and sharing](#saving-and-sharing)).

### Boards plugged straight into your computer

A board first asks for an address by DHCP. If nobody answers within 10 seconds, it takes an address such as `10.123.95.1` and gives your computer one in the same network. This takes about 30 seconds after the board starts. Each board has its own network, and your internet connection stays as it is.

This needs firmware from OpenSnout 0.1.1 or later. If you installed a board before, update it.

### Updating the firmware

The list of boards shows the firmware version of each board, and **Update available** if there is a newer one. To update, connect the board's UART USB port and install the new version like on a new board. Firmware from OpenSnout 0.1.2 and earlier does not report a version, so it shows as unknown.

Use gigabit adapters: each board streams about 670 Mbit/s. The status bar shows, per board, the share of samples lost on the network and the share this computer had to drop because it fell behind; with both boards it should stay at "streaming". While you capture, the list, the timing view and the Audio tab show the last minute, so a long capture stays responsive. Stop Capture opens all of it, and Save during a capture saves everything so far. If a board stops sending samples, the status bar says so. If the decoder fails, it starts afresh and the status bar counts the restarts. Details go to `~/Library/Logs/OpenSnout.log`.

Each board counts samples on its own crystal. OpenSnout maps every board's sample count to the computer's clock through the earliest-arriving datagrams, so packets from the two boards line up within a few microseconds. A board hears what reaches its antenna: 2.4 GHz Wi-Fi near the boards collides with packets, and a frame with no good copy is concealed. Two copies per event (NSE = 2) hide most single losses. The boards run at a fixed gain of 50: their AGC watches all 40 MHz and steps the gain when any packet starts, which corrupts the tail of a packet already on air. If a strong transmitter sits right next to a board, set `OPENSNOUT_GAIN` (0 to 71) before starting OpenSnout.

The receiver (`src-tauri/src/sniff.rs`) splits each 40 MHz stream into 1 MHz bins with a polyphase filter bank. It demodulates LE 1M and LE 2M on every channel and checks the CRC. A packet that fails is kept and marked **CRC error**. A packet whose signal ends before its length byte says so is marked **Truncated**, and may end in a byte of noise. Strong packets also leave faint copies with a bad CRC on other channels; OpenSnout drops these copies. Each board needs 40 MSa/s. One thread reads each board's datagrams and two decode them. An Intel N150, a small quad-core, manages about 75 MSa/s per board with both boards' streams, measured with simulated office Wi-Fi and a sustained power limit of 15 W. The decoder up to OpenSnout 0.1.3 used four decoding threads per board and managed about 17 MSa/s in the same test. That older decoder was also measured on an Apple M3 Pro: busy 2.4 GHz Wi-Fi halves what one core manages, to about 30 MSa/s, and four threads decode about 75 MSa/s per board with both boards running. The current decoder has not been measured on an M3 Pro yet. It listens for advertising and starts following a connection as soon as it sees the CONNECT_IND. Periodic advertising, BIS and CIS are added once the model finds them: SyncInfo, BIGInfo, or an LL_CIS_IND that can be decrypted with your keys.

Limits:
- LE Coded PHY is not decoded.
- A connection that was already running when the capture started stays unseen. OpenSnout learns the access address and the CRC start value from the CONNECT_IND, and does not work them out from later packets yet.
- With one board, a strong packet from the other half of the band can show up as a CRC error 40 MHz away. With two boards, OpenSnout recognizes and drops it.
- The two boards share no clock. OpenSnout aligns them in software, to within a few microseconds.
- The firmware is marked experimental upstream, and its control interface has no authentication. Use it only on a network you trust.

To try it without hardware, run a fake board and add `127.0.0.1:8081` in the dialog. It sends noise plus an ADV_IND on each advertising channel in its band, ten times a second:

```bash
cd src-tauri && cargo run --release --example fakeboard -- 8081
```

## Saving and sharing

**File → Save Trace…** (⌘S) or **Save** in the toolbar saves the open trace or capture in one of three formats:

| Format | Use it for |
| --- | --- |
| OpenSnout trace (`.snout`) | Sharing with colleagues. It holds all packets, and you choose what else goes in: your extensions that this trace uses, and the encryption keys. About 8 times smaller than the `.btt` file. |
| Wireshark (`.pcap`) | Other tools. Link type `LINKTYPE_BLUETOOTH_LE_LL_WITH_PHDR` (256), with nanosecond timestamps. OpenSnout opens it again, with the extensions and keys left out. |
| Packet list (`.txt`) | A plain text list of packets that OpenSnout can open again. |

**Opening a `.snout` file.** Double-click it, drop it on the window, or use **Open Trace…**. When the file contains extensions, OpenSnout lists them and asks before it runs them:

- **Run Extensions:** the extensions decode this trace. They are not added to your own extensions, and they stop when you open another trace.
- **Don't Run:** OpenSnout opens the trace with its built-in decoders only.

**Important:** an extension is code. Run the extensions in a trace only if you trust the person who sent it. The person who receives a `.snout` file can also read the extension source.

Keys in a `.snout` file let anyone with the file decrypt the trace. Clear **Include encryption keys** when you share a trace outside your team.

## Presets (vendor audio without code)

For a stream OpenSnout cannot decode, choose **Codec → Manual** and adjust sample rate, frame duration, HR and **bytes** (where the codec frame sits in each SDU: first byte and length). Changes decode at once, and the lane says "Silent" while the settings are wrong. When it sounds right, name it and click **Save preset**. The preset applies to every stream with the same codec ID and SDU size and interval, in this and later traces, and Auto then uses it ("from preset …"). **Forget preset** removes it. Presets are stored in the app's local storage and take priority over extensions. **Extensions…** lists presets and extensions and the streams each one decodes; **Delete** removes a preset.
