# Board firmware

The `esp32s31-stream` firmware from [esp-sdr](https://github.com/ESPARGOS/esp-sdr) by ESPARGOS, licensed under the [GPL-3.0](LICENSE). OpenSnout reads [`index.json`](index.json) from the `main` branch, downloads the version you choose and writes its files to the board unchanged.

Each version has its own folder with the files and `opensnout.patch`, which holds the changes to esp-sdr:

- 2026-12-21: when no DHCP server answers within 10 seconds, the board gives itself and the connected computer an address.
- 2026-12-22: the board reports its firmware version.
- Not released yet, in [`next/opensnout.patch`](next/opensnout.patch): the sample loopback uses GPIO45/46 instead of GPIO33/34, so the USB Serial/JTAG port stays available while the firmware runs. It includes all changes above.

## Build

Use ESP-IDF at commit `c712a0dde385d659a1470a136251980d31a70bc1`:

```bash
git clone https://github.com/ESPARGOS/esp-sdr && cd esp-sdr
git checkout 3ab3b65bb62f2d9427ee33c2c3b627427e729294
git apply /path/to/OpenSnout/firmware/1.0.0/opensnout.patch
idf.py --preview -B build-stream -DIDF_TARGET=esp32s31 \
  -DESP_SDR_STREAMING=ON -DPROJECT_VER=1.0.0 -DSDKCONFIG=build-stream/sdkconfig \
  -DSDKCONFIG_DEFAULTS=sdkconfig.defaults.esp32s31-stream build
```

## Publish a new version

1. Build it with the new number in `-DPROJECT_VER`. If there is a `next/opensnout.patch`, apply that one.
2. Copy `bootloader/bootloader.bin`, `partition_table/partition-table.bin`, `esp_sdr.bin` and the patch to a new folder, such as `firmware/1.1.0`, and delete `next`.
3. Add it to the list: `node scripts/add-firmware.mjs 1.1.0 "What changed"`
4. Run `node test/firmware.mjs`, commit, and push to `main`. OpenSnout offers it a few minutes later.

Never change a version that is published. If the new firmware needs a newer app, raise `protocol` in its entry and `PROTOCOL` in `app/lib/firmware.js`: older apps then do not offer it.
