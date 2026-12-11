/* WASM glue: decode a whole LC3 / LC3plus stream in one call.
 * JS writes the frames back to back into one buffer plus a length per frame.
 * A length of 0 means the frame is missing: the decoder runs packet loss concealment. */
#include <stdint.h>
#include <stdbool.h>
#include <lc3.h>

extern unsigned char __heap_base;
static uintptr_t brk;

#define WASM_EXPORT(name) __attribute__((export_name(#name)))

WASM_EXPORT(reset) void reset(void) { brk = (uintptr_t)&__heap_base; }

WASM_EXPORT(alloc) void *alloc(unsigned n)
{
    if (!brk) reset();
    uintptr_t p = (brk + 15) & ~(uintptr_t)15;
    uintptr_t end = p + n;
    uintptr_t have = __builtin_wasm_memory_size(0) * 65536u;
    if (end > have &&
        __builtin_wasm_memory_grow(0, (end - have + 65535) / 65536) == (unsigned)-1)
        return 0;
    brk = end;
    return (void *)p;
}

WASM_EXPORT(frame_samples) int frame_samples(int hr, int dt_us, int sr_hz)
{
    return lc3_hr_frame_samples(hr, dt_us, sr_hz);
}

/* Returns the number of frames that failed to decode (decoded by PLC instead),
 * or -1 when the configuration is not valid. */
WASM_EXPORT(decode_stream) int decode_stream(int hr, int dt_us, int sr_hz,
    const uint8_t *data, const uint16_t *lens, int nframes, float *out)
{
    int ns = lc3_hr_frame_samples(hr, dt_us, sr_hz);
    unsigned size = lc3_hr_decoder_size(hr, dt_us, sr_hz);
    if (ns <= 0 || !size) return -1;
    void *mem = alloc(size);
    if (!mem) return -1;
    lc3_decoder_t dec = lc3_hr_setup_decoder(hr, dt_us, sr_hz, 0, mem);
    if (!dec) return -1;

    int bad = 0;
    for (int i = 0; i < nframes; i++) {
        const uint8_t *in = lens[i] ? data : 0;
        int r = lc3_decode(dec, in, lens[i], LC3_PCM_FORMAT_FLOAT, out + (long)i * ns, 1);
        if (r != 0) bad++;
        data += lens[i];
    }
    return bad;
}
