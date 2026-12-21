# Board firmware

The `esp32s31-stream` firmware from [esp-sdr](https://github.com/ESPARGOS/esp-sdr) by ESPARGOS, licensed under the [GPL-3.0](LICENSE). OpenSnout writes these files to the board unchanged.

Changed on 2026-12-21: when no DHCP server answers within 10 seconds, the board gives itself and the connected computer an address. The change is in [`direct-dhcp.patch`](direct-dhcp.patch).

To build it, use ESP-IDF at commit `c712a0dde385d659a1470a136251980d31a70bc1`:

```bash
git clone https://github.com/ESPARGOS/esp-sdr && cd esp-sdr
git checkout 3ab3b65bb62f2d9427ee33c2c3b627427e729294
git apply /path/to/OpenSnout/app/firmware/direct-dhcp.patch
idf.py --preview -B build-stream -DIDF_TARGET=esp32s31 \
  -DESP_SDR_STREAMING=ON -DSDKCONFIG=build-stream/sdkconfig \
  -DSDKCONFIG_DEFAULTS=sdkconfig.defaults.esp32s31-stream build
```

After a new build, update the sizes and SHA-256 values in `manifest.json`.
