use rustfft::num_complex::Complex32;
use std::collections::{HashMap, VecDeque};
use std::f64::consts::PI;
use std::ops::Range;
use std::sync::{Arc, Condvar, Mutex, MutexGuard, PoisonError, RwLock};
use std::thread::JoinHandle;

pub const FS: f64 = 40e6;
pub const ADV_AA: u32 = 0x8e89_bed6;
pub const ADV_CRC_INIT: u32 = 0x55_5555;
pub const PHY_1M: u8 = 0;
pub const PHY_2M: u8 = 1;

const BINS: usize = 40;
const DECIMATION: usize = 10;
const TAPS_PER_BRANCH: usize = 4;
const PROTOTYPE_TAPS: usize = BINS * TAPS_PER_BRANCH;
const CUTOFF_HZ: f64 = 1.5e6;
const BIN_FS: f64 = FS / DECIMATION as f64;
/// Only every other bin is a BLE channel, so the FFT computes this many.
const HALF: usize = BINS / 2;
/// Frames the FFT handles at once, so that the compiler can use vector instructions.
const LANES: usize = 8;
/// Frames per chunk. A chunk stays in the CPU's cache from the filter to the detector.
const CHUNK_FRAMES: usize = 256;
// Wi-Fi can keep most channels busy, so a large push is split across threads. Two boards then need four.
const THREADS: usize = 2;
const PARALLEL_MIN_FRAMES: usize = 1024;

const FIRST_RF_MHZ: i32 = 2402;
const LAST_RF_MHZ: i32 = 2480;
const RF_SPACING_MHZ: i32 = 2;
const MAX_BIN_OFFSET_MHZ: i32 = 19;

const TRIGGER_OVER_NOISE: f32 = 3.0;
const POWER_SMOOTHING: f32 = 0.25;
const NOISE_SMOOTHING: f32 = 1.0 / 4096.0;
const HOLD_SAMPLES_16_US: i32 = 64;
const MAX_BUSY_SAMPLES_4_MS: i32 = 16_000;

const SAMPLES_PER_SYMBOL_1M: u64 = 4;
const SAMPLES_PER_SYMBOL_2M: u64 = 2;
const PREAMBLE_BITS: usize = 8;
const AA_BITS: usize = 32;
const SYNC_SYMBOLS: usize = PREAMBLE_BITS + AA_BITS;
const SKIPPED_PREAMBLE_SYMBOLS: usize = 2;
const CLEAN_PREAMBLE_SYMBOLS: usize = PREAMBLE_BITS - SKIPPED_PREAMBLE_SYMBOLS;

const AA_LEN: usize = 4;
const HEADER_LEN: usize = 2;
const MAX_PDU_LEN: usize = 255;
const MAX_CRC_LEN: usize = 4;
const MAX_AIR_LEN: usize = AA_LEN + HEADER_LEN + MAX_PDU_LEN + MAX_CRC_LEN;

const PDU_TYPE_MASK: u8 = 0x0f;
const PDU_TYPE_CONNECT_IND: u8 = 5;
const CONNECT_IND_MIN_LEN: u8 = 34;
const INIT_ADDR_LEN: usize = 6;
const ADV_ADDR_LEN: usize = 6;
const CONNECT_IND_LL_DATA: usize = AA_LEN + HEADER_LEN + INIT_ADDR_LEN + ADV_ADDR_LEN;

const FULL_SCALE_POWER: f32 = 128.0 * 128.0 * 2.0;
const MIN_RELATIVE_POWER: f32 = 1e-12;

const CRC_POLY: u32 = 0x00_065b;
const BLE_CRC_BITS: u8 = 24;
const MAX_CRC_BITS: u8 = 32;
const CRC_STEP_BITS: u8 = 8;
const MAX_WHITEN_SEED: u8 = 0x7f;
const WHITENER_SEED_BIT: u8 = 0x40;
const WHITENER_TAPS: u8 = 0x44;

const SYNC_SEARCH_SYMBOLS: usize = SYNC_SYMBOLS + PREAMBLE_BITS;
const SYNC_SEARCH_SAMPLES: usize = SYNC_SEARCH_SYMBOLS * SAMPLES_PER_SYMBOL_1M as usize;
const RAW_BURST_SAMPLES: usize = (SYNC_SEARCH_SYMBOLS + MAX_AIR_LEN * 8) * SAMPLES_PER_SYMBOL_1M as usize;
const SOFT_SCALE: f32 = 31.0;
const SOFT_LIMIT: f32 = i8::MAX as f32;
const CATCH_UP_WINDOW_SAMPLES: u64 = 2 * FS as u64;
const CATCH_UP_MAX_BURSTS: usize = 8192;
const CATCH_UP_MAX_BYTES: usize = 16 << 20;

/// Wrong bits accepted in the access address of a known link. Such a packet counts only if its CRC is good.
const MAX_AA_ERRORS: u32 = 2;
const AA_PARTS: usize = MAX_AA_ERRORS as usize + 1;
const AA_PART_BITS: u32 = 11;
/// Samples kept per channel: a chunk, and before it the preamble and access address at 4 samples per symbol, with some room.
const IQ_HISTORY: usize = 2 * CHUNK_FRAMES;
/// The detector compares 3 symbols at a time. A Gaussian pulse also reaches in from the symbol before and after: 5 bits.
const DETECT_SYMBOLS: usize = 3;
const DETECT_PATTERNS: usize = 1 << (DETECT_SYMBOLS + 2);
const DETECT_MAX_POINTS: usize = DETECT_SYMBOLS * SAMPLES_PER_SYMBOL_1M as usize + 1;
const MIDDLE_BIT: usize = 2;
/// The low-pass filter and the slicer find an access address up to this many samples after its end in the raw samples.
const MAX_SYNC_DELAY: u64 = 4;
/// The access address is correlated in blocks of 2 symbols, joined 4 at a time.
const SYNC_SHORT_BLOCKS: usize = 16;
const SYNC_LONG: usize = 4;

const GAUSSIAN_BT: f64 = 0.5;
const DEVIATION_1M_HZ: f64 = 250e3;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct LinkSpec {
    pub crc_init: u32,
    pub crc_poly: u32,
    pub crc_bits: u8,
    pub whiten_seed: Option<u8>,
}

impl LinkSpec {
    pub fn ble(crc_init: u32) -> Self {
        LinkSpec { crc_init, crc_poly: CRC_POLY, crc_bits: BLE_CRC_BITS, whiten_seed: None }
    }

    pub fn validate(&self) -> Result<(), String> {
        let bits = self.crc_bits;
        if bits == 0 || bits > MAX_CRC_BITS || !bits.is_multiple_of(CRC_STEP_BITS) {
            return Err(format!("crcBits must be 8, 16, 24 or 32, got {bits}"));
        }
        if u64::from(self.crc_poly) >> bits != 0 {
            return Err(format!("crcPoly {:#x} does not fit in {bits} bits", self.crc_poly));
        }
        match self.whiten_seed {
            Some(seed) if seed > MAX_WHITEN_SEED => Err(format!("whitening must be at most {MAX_WHITEN_SEED}, got {seed}")),
            _ => Ok(()),
        }
    }

    fn crc_len(&self) -> usize {
        usize::from(self.crc_bits / CRC_STEP_BITS)
    }

    fn whitener(&self, channel: u8) -> Whitener {
        self.whiten_seed.map_or_else(|| Whitener::new(channel), Whitener)
    }
}

pub type Watch = Arc<RwLock<HashMap<u32, LinkSpec>>>;

pub fn new_watch() -> Watch {
    Arc::new(RwLock::new(HashMap::from([(ADV_AA, LinkSpec::ble(ADV_CRC_INIT))])))
}

#[derive(Debug, Clone)]
pub struct Packet {
    pub pos: u64,
    pub rf: u8,
    pub aa: u32,
    pub phy: u8,
    pub air: Vec<u8>,
    pub rssi_dbfs: f32,
    pub fo_khz: f32,
    /// False when the CRC failed, or when the carrier ended before the length byte said so.
    pub crc_ok: bool,
}

pub fn rf_to_channel(rf: u8) -> u8 {
    match rf {
        0 => 37,
        12 => 38,
        39 => 39,
        r if r < 12 => r - 1,
        r => r - 2,
    }
}

pub fn crc(data: &[u8], spec: &LinkSpec) -> u32 {
    let bits = u32::from(spec.crc_bits);
    let mask = u32::MAX >> (u32::BITS - bits);
    let mut c = spec.crc_init & mask;
    for &b in data {
        for k in 0..8 {
            let feedback = ((c >> (bits - 1)) & 1) ^ ((u32::from(b) >> k) & 1);
            c = (c << 1) & mask;
            if feedback != 0 {
                c ^= spec.crc_poly;
            }
        }
    }
    c.reverse_bits() >> (u32::BITS - bits)
}

pub fn crc24(data: &[u8], init: u32) -> u32 {
    crc(data, &LinkSpec::ble(init))
}

pub struct Whitener(pub u8);

impl Whitener {
    pub fn new(channel: u8) -> Self {
        Whitener(WHITENER_SEED_BIT | channel)
    }

    pub fn byte(&mut self, x: u8) -> u8 {
        let mut mask = 0;
        for k in 0..8 {
            let out = self.0 & 1;
            mask |= out << k;
            self.0 >>= 1;
            if out != 0 {
                self.0 ^= WHITENER_TAPS;
            }
        }
        x ^ mask
    }
}

fn crc_ok(air: &[u8], expected_len: usize, spec: &LinkSpec) -> bool {
    let crc_at = expected_len - spec.crc_len();
    air.len() == expected_len && crc(&air[AA_LEN..crc_at], spec) == le_value(&air[crc_at..])
}

fn u24_le(b: &[u8]) -> u32 {
    u32::from(b[0]) | u32::from(b[1]) << 8 | u32::from(b[2]) << 16
}

fn le_value(b: &[u8]) -> u32 {
    b.iter().rev().fold(0, |v, &x| v << 8 | u32::from(x))
}

fn rssi_dbfs(power_sum: f32, bits: f32) -> f32 {
    10.0 * (power_sum / bits / FULL_SCALE_POWER).max(MIN_RELATIVE_POWER).log10()
}

fn symbol_samples(phy: u8) -> u64 {
    samples_per_symbol(phy) * DECIMATION as u64
}

#[derive(Clone, Copy)]
struct Sync {
    aa: u32,
    phy: u8,
    at: usize,
    thresh: f32,
    eye: f32,
    pos: u64,
    fo_khz: f32,
}

#[derive(Clone)]
struct Burst {
    pos: u64,
    rf: u8,
    rssi_dbfs: f32,
    syncs: Vec<Sync>,
    soft: [Vec<i8>; 2],
    /// Samples in `soft` up to the last one with a carrier.
    on_air: usize,
}

impl Burst {
    fn bytes(&self) -> usize {
        std::mem::size_of::<Burst>()
            + self.syncs.capacity() * std::mem::size_of::<Sync>()
            + self.soft.iter().map(Vec::capacity).sum::<usize>()
    }

    fn watched(&self, watch: &HashMap<u32, LinkSpec>) -> Option<(Sync, LinkSpec)> {
        let best = self.syncs.iter().filter(|s| watch.contains_key(&s.aa)).max_by(|a, b| a.eye.total_cmp(&b.eye))?;
        Some((*best, watch[&best.aa]))
    }

    fn decode(&self, sync: &Sync, spec: &LinkSpec) -> Option<Packet> {
        let sps = samples_per_symbol(sync.phy) as usize;
        let mut whitener = spec.whitener(rf_to_channel(self.rf));
        let mut air = Vec::with_capacity(MAX_AIR_LEN);
        air.extend_from_slice(&sync.aa.to_le_bytes());
        let mut expected_len = usize::MAX;
        let (mut raw, mut bit) = (0u8, 0);
        let mut on_air_len = 0;
        for (i, &v) in self.soft[usize::from(sync.phy)].iter().enumerate().skip(sync.at + sps - 1).step_by(sps) {
            raw |= u8::from(f32::from(v) / SOFT_SCALE > sync.thresh) << bit;
            bit += 1;
            if bit < 8 {
                continue;
            }
            air.push(whitener.byte(raw));
            (raw, bit) = (0, 0);
            if i < self.on_air {
                on_air_len = air.len();
            }
            if air.len() == AA_LEN + HEADER_LEN {
                expected_len = AA_LEN + HEADER_LEN + usize::from(air[AA_LEN + 1]) + spec.crc_len();
            }
            if air.len() == expected_len {
                break;
            }
        }
        if air.len() != expected_len {
            air.truncate(on_air_len);
        }
        (air.len() >= AA_LEN + HEADER_LEN).then(|| Packet {
            pos: sync.pos,
            rf: self.rf,
            aa: sync.aa,
            phy: sync.phy,
            crc_ok: crc_ok(&air, expected_len, spec),
            air,
            rssi_dbfs: self.rssi_dbfs,
            fo_khz: sync.fo_khz,
        })
    }
}

/// The watched links as one push started, read without the lock; new connections still go to the shared watch.
struct Links {
    known: HashMap<u32, LinkSpec>,
    /// Which values the three parts of the known access addresses take. With up to 2 wrong bits, one part is still right.
    parts: [[bool; 1 << AA_PART_BITS]; AA_PARTS],
    /// The known links in the order of each part. A long capture knows many links, so only those that share a part are compared.
    by_part: [Vec<(u32, LinkSpec)>; AA_PARTS],
    /// Where the links with each value of a part start in `by_part`
    starts: [Vec<usize>; AA_PARTS],
    watch: Watch,
}

fn aa_parts(aa: u32) -> [usize; AA_PARTS] {
    std::array::from_fn(|i| (aa >> (i as u32 * AA_PART_BITS)) as usize & ((1 << AA_PART_BITS) - 1))
}

impl Links {
    fn new(known: HashMap<u32, LinkSpec>, watch: Watch) -> Self {
        let mut parts = [[false; 1 << AA_PART_BITS]; AA_PARTS];
        for aa in known.keys() {
            parts.iter_mut().zip(aa_parts(*aa)).for_each(|(seen, part)| seen[part] = true);
        }
        let by_part: [Vec<_>; AA_PARTS] = std::array::from_fn(|i| {
            let mut links: Vec<_> = known.iter().map(|(aa, spec)| (*aa, *spec)).collect();
            links.sort_unstable_by_key(|(aa, _)| (aa_parts(*aa)[i], *aa));
            links
        });
        let starts = std::array::from_fn(|i| {
            (0..=1 << AA_PART_BITS).map(|value| by_part[i].partition_point(|(aa, _)| aa_parts(*aa)[i] < value)).collect()
        });
        Links { known, parts, by_part, starts, watch }
    }

    #[inline(always)]
    fn may_be_near(&self, bits: u32) -> bool {
        self.parts.iter().zip(aa_parts(bits)).fold(false, |any, (seen, part)| any | seen[part])
    }

    fn exact(&self, aa: u32) -> Option<LinkSpec> {
        self.may_be_near(aa).then(|| self.known.get(&aa).copied()).flatten()
    }

    /// The known link closest to these access address bits.
    fn near(&self, bits: u32) -> Option<(u32, LinkSpec)> {
        if !self.may_be_near(bits) {
            return None;
        }
        let sharing = |(i, part): (usize, usize)| &self.by_part[i][self.starts[i][part]..self.starts[i][part + 1]];
        let errors = |link: &&(u32, LinkSpec)| (link.0 ^ bits).count_ones();
        aa_parts(bits).into_iter().enumerate().flat_map(sharing).min_by_key(errors).filter(|link| errors(link) <= MAX_AA_ERRORS).copied()
    }
}

struct Recorder {
    burst: Burst,
    power_sum: f32,
    on_air_samples: u32,
}

impl Recorder {
    fn new() -> Self {
        let soft = std::array::from_fn(|_| Vec::with_capacity(RAW_BURST_SAMPLES));
        Recorder { burst: Burst { pos: 0, rf: 0, rssi_dbfs: 0.0, syncs: vec![], soft, on_air: 0 }, power_sum: 0.0, on_air_samples: 0 }
    }

    /// Starts a new burst in the same memory.
    fn start(&mut self, pos: u64, rf: u8) {
        (self.power_sum, self.on_air_samples) = (0.0, 0);
        (self.burst.pos, self.burst.rf, self.burst.on_air) = (pos, rf, 0);
        self.burst.syncs.clear();
        self.burst.soft.iter_mut().for_each(Vec::clear);
    }
}

#[derive(Default)]
struct Bursts {
    ring: VecDeque<Burst>,
    bytes: usize,
}

impl Bursts {
    fn push(&mut self, b: Burst) {
        self.bytes += b.bytes();
        self.ring.push_back(b);
        while self.ring.len() > CATCH_UP_MAX_BURSTS || self.bytes > CATCH_UP_MAX_BYTES {
            self.pop_front();
        }
    }

    fn pop_front(&mut self) {
        if let Some(b) = self.ring.pop_front() {
            self.bytes -= b.bytes();
        }
    }

    fn retain(&mut self, keep: impl FnMut(&Burst) -> bool) {
        self.ring.retain(keep);
        self.bytes = self.ring.iter().map(Burst::bytes).sum();
    }
}

fn prototype_filter() -> Vec<f32> {
    let fc = CUTOFF_HZ / FS;
    let len = PROTOTYPE_TAPS as f64;
    (0..PROTOTYPE_TAPS)
        .map(|n| {
            let x = n as f64 - (len - 1.0) / 2.0;
            let sinc = if x == 0.0 { 2.0 * fc } else { (2.0 * PI * fc * x).sin() / (PI * x) };
            let a = 2.0 * PI * n as f64 / (len - 1.0);
            let blackman = 0.42 - 0.5 * a.cos() + 0.08 * (2.0 * a).cos();
            (sinc * blackman) as f32
        })
        .collect()
}

/// Room per row of a chunk. With CHUNK_FRAMES alone, all rows would fall on the same few places in the CPU's L1 cache.
const ROW: usize = CHUNK_FRAMES + 16;

/// The channels' samples for up to CHUNK_FRAMES frames. Row k belongs to bin 2k + parity.
#[repr(align(64))]
struct Chunk {
    /// Sample index of the newest sample of the first frame
    first_end: u64,
    frames: usize,
    re: [[f32; ROW]; HALF],
    im: [[f32; ROW]; HALF],
    /// Power per frame, in the order in which the groups decode the channels
    power: [[f32; COLUMNS]; CHUNK_FRAMES],
    /// Scratch space of the filter
    pairs: [SamplePair; PAIRS],
}

impl Chunk {
    fn new() -> Self {
        Chunk {
            first_end: 0,
            frames: 0,
            re: [[0.0; ROW]; HALF],
            im: [[0.0; ROW]; HALF],
            power: [[1.0; COLUMNS]; CHUNK_FRAMES],
            pairs: [[0; 4]; PAIRS],
        }
    }
}

type Lanes = [f32; LANES];
/// Real and imaginary parts of one value in LANES frames
type Pair = (Lanes, Lanes);

#[inline(always)]
fn lanes(f: impl Fn(usize) -> f32) -> Lanes {
    let mut out = [0.0; LANES];
    for (i, o) in out.iter_mut().enumerate() {
        *o = f(i);
    }
    out
}

#[inline(always)]
fn add(a: Pair, b: Pair) -> Pair {
    (lanes(|i| a.0[i] + b.0[i]), lanes(|i| a.1[i] + b.1[i]))
}

#[inline(always)]
fn sub(a: Pair, b: Pair) -> Pair {
    (lanes(|i| a.0[i] - b.0[i]), lanes(|i| a.1[i] - b.1[i]))
}

#[inline(always)]
fn times_i(a: Pair) -> Pair {
    (lanes(|i| -a.1[i]), a.0)
}

/// x * p + y * q
#[inline(always)]
fn mix<const FMA: bool>(x: Pair, p: f32, y: Pair, q: f32) -> Pair {
    (lanes(|i| mul_add::<FMA>(x.0[i], p, y.0[i] * q)), lanes(|i| mul_add::<FMA>(x.1[i], p, y.1[i] * q)))
}

#[inline(always)]
fn inverse_fft_4(x: [Pair; 4]) -> [Pair; 4] {
    let (a, b, c, d) = (add(x[0], x[2]), sub(x[0], x[2]), add(x[1], x[3]), times_i(sub(x[1], x[3])));
    [add(a, c), add(b, d), sub(a, c), sub(b, d)]
}

#[inline(always)]
fn inverse_fft_5<const FMA: bool>(x: [Pair; 5]) -> [Pair; 5] {
    const C1: f32 = 0.309_017;
    const C2: f32 = -0.809_017;
    const S1: f32 = 0.951_056_54;
    const S2: f32 = 0.587_785_24;
    let (a, b, c, d) = (add(x[1], x[4]), add(x[2], x[3]), sub(x[1], x[4]), sub(x[2], x[3]));
    let (p, q) = (add(x[0], mix::<FMA>(a, C1, b, C2)), add(x[0], mix::<FMA>(a, C2, b, C1)));
    let (r, s) = (times_i(mix::<FMA>(c, S1, d, S2)), times_i(mix::<FMA>(c, S2, d, -S1)));
    [add(x[0], add(a, b)), add(p, r), add(q, s), sub(q, s), sub(p, r)]
}

/// Taps folded into one 20-point FFT input: the filter's 8 rows of HALF taps
const ROWS: usize = 2 * TAPS_PER_BRANCH;
/// Largest filter tap as an integer
const TAP_SCALE: f32 = 32000.0;
/// Sample pairs that a chunk needs. The last HALF samples come in as the second of a pair.
const PAIRS: usize = PROTOTYPE_TAPS - HALF + (CHUNK_FRAMES - 1) * DECIMATION;

/// A sample and the one HALF later, real parts first. Next to each other for the CPU's multiply-and-add of 16-bit pairs.
type SamplePair = [i16; 4];
/// Per pair of rows, the two taps for the real parts and again for the imaginary parts
type Taps = [[[i16; 4]; HALF]; ROWS / 2];
/// Real and imaginary parts of each FFT input, in LANES frames
type Folded = [Lanes; 2 * HALF];

struct Channelizer {
    /// Samples as they came in: the last ones of the push before, and the new ones
    iq: Vec<u8>,
    next_sample: u64,
    /// Samples before this one have been used in frames, and where that was before this push
    framed: u64,
    first: u64,
    /// 1 if the wanted bins are the odd ones
    parity: usize,
    taps: Taps,
    /// The filter output's scale and, per frame position within BINS samples, how it turns the two kinds of bins (cos, sin).
    turns: [[(f32, f32); BINS / DECIMATION]; 2],
    /// The row of `Chunk::re` that each column of `Chunk::power` comes from
    rows: [Option<usize>; COLUMNS],
}

/// The FFT's inputs and outputs in the order of a 4 by 5 FFT without factors in between: 40 = 8 * 5 have no common factor.
/// Returns the position of input (a, b) among BINS samples.
const fn input_at(a: usize, b: usize) -> usize {
    (25 * a + 16 * b) % BINS
}

/// Bin of the output that the 5-point FFT calls `m` and the 4-point FFT `c`, with `parity`.
const fn bin_at(m: usize, c: usize, parity: usize) -> usize {
    let mut bin = parity;
    while (2 * bin) % 5 != m || (5 * bin) % 8 != 2 * c + parity {
        bin += 2;
    }
    bin
}

/// `bin_at` for both parities. Constant, so that the FFT is one piece of straight code.
const BINS_OUT: [[[usize; 4]; 5]; 2] = {
    let mut out = [[[0; 4]; 5]; 2];
    let mut i = 0;
    while i < 2 * 5 * 4 {
        out[i / 20][i / 4 % 5][i % 4] = bin_at(i / 4 % 5, i % 4, i / 20);
        i += 1;
    }
    out
};

impl Channelizer {
    fn new(parity: usize, rows: [Option<usize>; COLUMNS]) -> Self {
        let reversed: Vec<f32> = prototype_filter().into_iter().rev().collect();
        let scale = TAP_SCALE / reversed.iter().fold(0f32, |max, t| max.max(t.abs()));
        // Samples BINS / 2 apart differ in sign for the odd bins.
        let sign = |half: usize| if half % 2 == 1 && parity == 1 { -1.0 } else { 1.0 };
        let mut taps = [[[0i16; 4]; HALF]; ROWS / 2];
        for at in (0..HALF).map(|i| input_at(i / 5, i % 5)) {
            let (i, input_sign) = (at % HALF, sign(at / HALF));
            for (pair, taps) in taps.iter_mut().enumerate() {
                let tap = |row: usize| (reversed[(2 * pair + row) * HALF + i] * scale * input_sign * sign(row)).round() as i16;
                taps[i] = [tap(0), tap(1), tap(0), tap(1)];
            }
        }
        Channelizer {
            iq: vec![0; 2 * (PROTOTYPE_TAPS - 1)],
            next_sample: 0,
            framed: 0,
            first: 0,
            parity,
            taps,
            turns: std::array::from_fn(|kind| {
                std::array::from_fn(|q| {
                    let (cos, sin) = [(1.0, 0.0), (0.0, 1.0), (-1.0, 0.0), (0.0, -1.0)][(3 - q) * (2 * kind + parity) % 4];
                    (cos / scale, sin / scale)
                })
            }),
            rows,
        }
    }

    /// Starts again at sample `pos`, with silence before it.
    fn restart(&mut self, pos: u64) {
        (self.next_sample, self.framed) = (pos, pos);
        self.iq.clear();
        self.iq.resize(2 * (PROTOTYPE_TAPS - 1), 0);
    }

    /// Takes in samples. Returns the sample index of the first new frame's newest sample, and how many frames there are.
    /// Frames come in whole parts. Samples left over wait for the next push.
    fn load(&mut self, iq: &[u8]) -> (u64, usize) {
        let keep = 2 * (PROTOTYPE_TAPS - 1) + 2 * (self.next_sample - self.framed) as usize;
        let used = self.iq.len() - keep;
        self.iq.copy_within(used.., 0);
        self.iq.truncate(keep);
        self.iq.extend_from_slice(&iq[..iq.len() / 2 * 2]);
        self.next_sample += (iq.len() / 2) as u64;
        let d = DECIMATION as u64;
        let first_end = self.framed + (d - 1 - self.framed % d);
        self.first = self.framed;
        let frames = (self.next_sample.saturating_sub(first_end) as usize).div_ceil(DECIMATION) / PART_FRAMES * PART_FRAMES;
        self.framed += (frames * DECIMATION) as u64;
        (first_end, frames)
    }

    /// Fills the chunk with `frames` frames, the first of which ends at sample `first_end`.
    fn run(&self, first_end: u64, frames: usize, out: &mut Chunk) {
        #[cfg(target_arch = "x86_64")]
        if std::arch::is_x86_feature_detected!("avx2") && std::arch::is_x86_feature_detected!("fma") {
            // SAFETY: the CPU has AVX2 and FMA.
            return unsafe { self.run_avx2(first_end, frames, out) };
        }
        self.run_with::<false>(first_end, frames, out, pair_up, fold, transpose)
    }

    #[cfg(target_arch = "x86_64")]
    #[target_feature(enable = "avx2,fma")]
    unsafe fn run_avx2(&self, first_end: u64, frames: usize, out: &mut Chunk) {
        // SAFETY: the caller made sure that the CPU has AVX2.
        self.run_with::<true>(
            first_end,
            frames,
            out,
            #[inline(always)]
            |iq, pairs| unsafe { avx2::pair_up(iq, pairs) },
            #[inline(always)]
            |pairs, taps, out| unsafe { avx2::fold(pairs, taps, out) },
            #[inline(always)]
            |x| unsafe { avx2::transpose(x) },
        )
    }

    #[allow(clippy::too_many_arguments)]
    #[inline(always)]
    fn run_with<const FMA: bool>(
        &self,
        first_end: u64,
        frames: usize,
        out: &mut Chunk,
        pair_up: impl Fn(&[[u8; 2]], &mut [SamplePair]),
        fold: impl Fn(&[SamplePair], &Taps, &mut Folded),
        transpose: impl Fn(&mut [Lanes; LANES]),
    ) {
        out.first_end = first_end;
        out.frames = frames;
        // In `iq` the frame that ends at sample `self.first` starts at 0.
        let from = (first_end - self.first) as usize;
        let used = PROTOTYPE_TAPS - HALF + (frames - 1) * DECIMATION;
        pair_up(&self.iq.as_chunks::<2>().0[from..from + used + HALF], &mut out.pairs[..used]);
        let q = (first_end % BINS as u64) as usize / DECIMATION;
        let turns = self.turns.map(|t| (lanes(|i| t[(q + i) % 4].0), lanes(|i| t[(q + i) % 4].1)));
        let mut x: Folded = [[0.0; LANES]; 2 * HALF];
        for at in (0..frames).step_by(LANES) {
            let start = at * DECIMATION;
            fold(&out.pairs[start..start + PROTOTYPE_TAPS - HALF + (LANES - 1) * DECIMATION], &self.taps, &mut x);
            let mut power = [[1f32; LANES]; COLUMNS];
            let mut by_row = [[0f32; LANES]; HALF];
            if self.parity == 1 {
                self.fft::<FMA, 1>(&x, &turns, at, out, &mut by_row);
            } else {
                self.fft::<FMA, 0>(&x, &turns, at, out, &mut by_row);
            }
            for (power, row) in power.iter_mut().zip(&self.rows) {
                if let Some(row) = row {
                    *power = by_row[*row];
                }
            }
            for (block, power) in power.as_chunks_mut::<LANES>().0.iter_mut().enumerate() {
                transpose(power);
                for (out, power) in out.power[at..at + LANES].iter_mut().zip(power) {
                    out.as_chunks_mut::<LANES>().0[block] = *power;
                }
            }
        }
    }

    /// Writes LANES frames of all bins from frame `at` on, and their power.
    #[inline(always)]
    fn fft<const FMA: bool, const PARITY: usize>(
        &self,
        x: &Folded,
        turns: &[(Lanes, Lanes); 2],
        at: usize,
        out: &mut Chunk,
        power: &mut [Lanes; HALF],
    ) {
        // The samples are in reverse order, so this needs a forward FFT: an inverse one with real and imaginary parts swapped.
        let input = |a: usize, b: usize| {
            let i = input_at(a, b) % HALF;
            (x[2 * i + 1], x[2 * i])
        };
        let mut fives = [[([0f32; LANES], [0f32; LANES]); 5]; 4];
        for (a, five) in fives.iter_mut().enumerate() {
            *five = inverse_fft_5::<FMA>([input(a, 0), input(a, 1), input(a, 2), input(a, 3), input(a, 4)]);
        }
        for m in 0..5 {
            let mut four = [fives[0][m], fives[1][m], fives[2][m], fives[3][m]];
            if PARITY == 1 {
                const H: f32 = std::f32::consts::FRAC_1_SQRT_2;
                let (one, three) = (four[1], four[3]);
                four[1] = (lanes(|i| (one.0[i] - one.1[i]) * H), lanes(|i| (one.0[i] + one.1[i]) * H));
                four[2] = times_i(four[2]);
                four[3] = (lanes(|i| (three.0[i] + three.1[i]) * -H), lanes(|i| (three.0[i] - three.1[i]) * H));
            }
            for (c, (im, re)) in inverse_fft_4(four).into_iter().enumerate() {
                let bin = BINS_OUT[PARITY][m][c];
                let (row, (cos, sin)) = (bin / 2, &turns[bin / 2 % 2]);
                let turned_re = lanes(|i| mul_add::<FMA>(re[i], cos[i], -(im[i] * sin[i])));
                let turned_im = lanes(|i| mul_add::<FMA>(re[i], sin[i], im[i] * cos[i]));
                power[row] = lanes(|i| mul_add::<FMA>(turned_re[i], turned_re[i], turned_im[i] * turned_im[i]));
                out.re[row][at..at + LANES].copy_from_slice(&turned_re);
                out.im[row][at..at + LANES].copy_from_slice(&turned_im);
            }
        }
    }
}

/// Pairs each sample with the one HALF later.
fn pair_up(iq: &[[u8; 2]], out: &mut [SamplePair]) {
    for ((a, b), out) in iq.iter().zip(&iq[HALF..]).zip(out) {
        *out = [a[0], b[0], a[1], b[1]].map(|v| i16::from(v as i8));
    }
}

/// Filters LANES frames, which start DECIMATION samples apart, and adds up what falls on the same FFT input.
fn fold(pairs: &[SamplePair], taps: &Taps, out: &mut Folded) {
    for lane in 0..LANES {
        for i in 0..HALF {
            let (mut re, mut im) = (0i32, 0i32);
            for (row, taps) in taps.iter().enumerate() {
                let (x, t) = (pairs[lane * DECIMATION + row * BINS + i], taps[i]);
                re += i32::from(x[0]) * i32::from(t[0]) + i32::from(x[1]) * i32::from(t[1]);
                im += i32::from(x[2]) * i32::from(t[2]) + i32::from(x[3]) * i32::from(t[3]);
            }
            (out[2 * i][lane], out[2 * i + 1][lane]) = (re as f32, im as f32);
        }
    }
}

fn transpose(x: &mut [Lanes; LANES]) {
    for i in 0..LANES {
        for j in 0..i {
            (x[i][j], x[j][i]) = (x[j][i], x[i][j]);
        }
    }
}

/// The same as the functions above
#[cfg(target_arch = "x86_64")]
mod avx2 {
    use super::{
        Folded, Gate, Lanes, SamplePair, Sliced, Slicer, Taps, BINS, COLUMNS, DECIMATION, GROUP, HALF, HOLD_SAMPLES_16_US, LANES,
        NOISE_SMOOTHING, PART_FRAMES, POWER_SMOOTHING, PROTOTYPE_TAPS, ROWS, SOFT_LIMIT, SOFT_SCALE, STEP_HISTORY, SYNC_SYMBOLS,
        TRIGGER_OVER_NOISE,
    };
    use std::arch::x86_64::*;

    #[target_feature(enable = "avx2")]
    #[inline]
    pub unsafe fn pair_up(iq: &[[u8; 2]], out: &mut [SamplePair]) {
        const N: usize = 8;
        let n = out.len().min(iq.len().saturating_sub(HALF));
        let whole = n / N * N;
        for i in (0..whole).step_by(N) {
            // SAFETY: i + N + HALF <= iq.len() and i + N <= out.len()
            unsafe {
                let a = _mm_loadu_si128(iq.as_ptr().add(i).cast());
                let b = _mm_loadu_si128(iq.as_ptr().add(i + HALF).cast());
                let to = out.as_mut_ptr().add(i).cast::<__m256i>();
                _mm256_storeu_si256(to, _mm256_cvtepi8_epi16(_mm_unpacklo_epi8(a, b)));
                _mm256_storeu_si256(to.add(1), _mm256_cvtepi8_epi16(_mm_unpackhi_epi8(a, b)));
            }
        }
        super::pair_up(&iq[whole..], &mut out[whole..]);
    }

    #[target_feature(enable = "avx2")]
    #[inline]
    pub unsafe fn fold(pairs: &[SamplePair], taps: &Taps, out: &mut Folded) {
        const PER_VECTOR: usize = 4;
        assert!(pairs.len() >= PROTOTYPE_TAPS - HALF + (LANES - 1) * DECIMATION);
        for (v, out) in out.as_chunks_mut::<LANES>().0.iter_mut().enumerate() {
            let mut sums = [_mm256_setzero_ps(); LANES];
            // SAFETY: the last sample read is (LANES - 1) * DECIMATION + (ROWS / 2 - 1) * BINS + HALF - 1, checked above.
            unsafe {
                let taps: [__m256i; ROWS / 2] =
                    std::array::from_fn(|row| _mm256_loadu_si256(taps[row].as_ptr().add(v * PER_VECTOR).cast()));
                for (lane, sum) in sums.iter_mut().enumerate() {
                    let at = pairs.as_ptr().add(lane * DECIMATION + v * PER_VECTOR);
                    let row = |row: usize| _mm256_madd_epi16(_mm256_loadu_si256(at.add(row * BINS).cast()), taps[row]);
                    *sum = _mm256_cvtepi32_ps(_mm256_add_epi32(_mm256_add_epi32(row(0), row(1)), _mm256_add_epi32(row(2), row(3))));
                }
                store(turn(sums), out);
            }
        }
    }

    /// Symbol steps as the recorder keeps them
    #[target_feature(enable = "avx2")]
    #[inline]
    pub unsafe fn quantise(steps: &[f32; PART_FRAMES]) -> [i8; PART_FRAMES] {
        const { assert!(PART_FRAMES == 32) };
        let mut out = [0i8; PART_FRAMES];
        // SAFETY: there are 4 vectors of steps and one of output.
        unsafe {
            let v: [__m256i; 4] = std::array::from_fn(|i| {
                _mm256_cvttps_epi32(_mm256_mul_ps(_mm256_loadu_ps(steps.as_ptr().add(8 * i)), _mm256_set1_ps(SOFT_SCALE)))
            });
            let packed = _mm256_packs_epi16(_mm256_packs_epi32(v[0], v[1]), _mm256_packs_epi32(v[2], v[3]));
            // Packing works on both halves of the vectors separately: put the groups of 4 back in order.
            let ordered = _mm256_permutevar8x32_epi32(packed, _mm256_setr_epi32(0, 4, 1, 5, 2, 6, 3, 7));
            _mm256_storeu_si256(out.as_mut_ptr().cast(), _mm256_max_epi8(ordered, _mm256_set1_epi8(-(SOFT_LIMIT as i8))));
        }
        out
    }

    /// `Slicer::push` for 4 samples per symbol
    #[target_feature(enable = "avx2,fma")]
    #[inline]
    pub unsafe fn slice_1m(s: &mut Slicer, start: usize, steps: &[f32; PART_FRAMES]) -> Sliced {
        const SPS: usize = 4;
        assert!(start.is_multiple_of(SPS));
        let mut out = [0u32; PART_FRAMES];
        let mut rising = 0;
        let (count, top) = (_mm_set1_ps(SYNC_SYMBOLS as f32), _mm_set1_epi32(i32::MIN));
        // SAFETY: indices below STEP_HISTORY that are multiples of 4 leave room for 4 values.
        unsafe {
            let at = |s: &Slicer, n: usize| _mm_loadu_ps(s.steps.as_ptr().add(n % STEP_HISTORY));
            let (mut sum, mut bits) = (_mm_loadu_ps(s.sum.as_ptr()), _mm_loadu_si128(s.bits.as_ptr().cast()));
            let mut before = at(s, start.wrapping_sub(SPS));
            for i in (0..PART_FRAMES).step_by(4) {
                let n = start + i;
                let v = _mm_loadu_ps(steps.as_ptr().add(i));
                rising |= (_mm_movemask_ps(_mm_cmpgt_ps(v, before)) as u32) << i;
                before = v;
                sum = _mm_add_ps(sum, _mm_sub_ps(v, at(s, n.wrapping_sub(SPS * SYNC_SYMBOLS))));
                let bit = _mm_and_si128(_mm_castps_si128(_mm_cmpgt_ps(_mm_mul_ps(v, count), sum)), top);
                bits = _mm_or_si128(_mm_srli_epi32::<1>(bits), bit);
                _mm_storeu_si128(out.as_mut_ptr().add(i).cast(), bits);
                _mm_storeu_ps(s.steps.as_mut_ptr().add(n % STEP_HISTORY), v);
            }
            _mm_storeu_ps(s.sum.as_mut_ptr(), sum);
            _mm_storeu_si128(s.bits.as_mut_ptr().cast(), bits);
        }
        Sliced { bits: out, preamble: s.preamble::<SPS>(rising) }
    }

    /// `Slicer::push` for 2 samples per symbol: a vector holds two symbols of both phases.
    #[target_feature(enable = "avx2,fma")]
    #[inline]
    pub unsafe fn slice_2m(s: &mut Slicer, start: usize, steps: &[f32; PART_FRAMES]) -> Sliced {
        const SPS: usize = 2;
        assert!(start.is_multiple_of(4));
        let mut out = [0u32; PART_FRAMES];
        let mut rising = 0;
        let (count, top) = (_mm_set1_ps(SYNC_SYMBOLS as f32), _mm_set1_epi32(i32::MIN));
        let (zero, shifts) = (_mm_setzero_ps(), _mm_setr_epi32(1, 1, 2, 2));
        // SAFETY: indices below STEP_HISTORY that are multiples of 4 leave room for 4 values.
        unsafe {
            let at = |s: &Slicer, n: usize| _mm_loadu_ps(s.steps.as_ptr().add(n % STEP_HISTORY));
            // Both hold the state after the newest symbol of each phase, twice.
            let mut sum = _mm_setr_ps(s.sum[0], s.sum[1], s.sum[0], s.sum[1]);
            let mut bits = _mm_setr_epi32(s.bits[0] as i32, s.bits[1] as i32, s.bits[0] as i32, s.bits[1] as i32);
            let mut before = at(s, start.wrapping_sub(4));
            for i in (0..PART_FRAMES).step_by(4) {
                let n = start + i;
                let v = _mm_loadu_ps(steps.as_ptr().add(i));
                rising |= (_mm_movemask_ps(_mm_cmpgt_ps(v, _mm_shuffle_ps::<0b01_00_11_10>(before, v))) as u32) << i;
                before = v;
                let change = _mm_sub_ps(v, at(s, n.wrapping_sub(SPS * SYNC_SYMBOLS)));
                let sums = _mm_add_ps(sum, _mm_add_ps(change, _mm_movelh_ps(zero, change)));
                sum = _mm_movehl_ps(sums, sums);
                let bit = _mm_and_si128(_mm_castps_si128(_mm_cmpgt_ps(_mm_mul_ps(v, count), sums)), top);
                let first_bit = _mm_srli_epi32::<1>(_mm_slli_si128::<8>(bit));
                let all = _mm_or_si128(_mm_or_si128(_mm_srlv_epi32(bits, shifts), bit), first_bit);
                bits = _mm_unpackhi_epi64(all, all);
                _mm_storeu_si128(out.as_mut_ptr().add(i).cast(), all);
                _mm_storeu_ps(s.steps.as_mut_ptr().add(n % STEP_HISTORY), v);
            }
            _mm_storeu_ps(s.sum.as_mut_ptr(), sum);
            _mm_storeu_si128(s.bits.as_mut_ptr().cast(), bits);
        }
        Sliced { bits: out, preamble: s.preamble::<SPS>(rising) }
    }

    /// `Gate::run_checked` without LIMIT
    #[target_feature(enable = "avx2,fma")]
    pub unsafe fn gate(gate: &mut Gate, power: &[[f32; COLUMNS]], column: usize, held: &mut [[i32; GROUP]]) {
        const N: usize = 4;
        const BLOCKS: usize = GROUP / N;
        const { assert!(GROUP.is_multiple_of(N)) };
        assert!(column + GROUP <= COLUMNS && power.len() == held.len());
        let float = |x: &[f32; GROUP]| -> [__m128; BLOCKS] { std::array::from_fn(|b| unsafe { _mm_loadu_ps(x.as_ptr().add(b * N)) }) };
        let int =
            |x: &[i32; GROUP]| -> [__m128i; BLOCKS] { std::array::from_fn(|b| unsafe { _mm_loadu_si128(x.as_ptr().add(b * N).cast()) }) };
        let (mut noise, mut smoothed, mut hold, mut busy) =
            (float(&gate.noise), float(&gate.smoothed_power), int(&gate.hold), int(&gate.busy));
        let (keep_power, new_power) = (_mm_set1_ps(1.0 - POWER_SMOOTHING), _mm_set1_ps(POWER_SMOOTHING));
        let (keep_noise, new_noise) = (_mm_set1_ps(1.0 - NOISE_SMOOTHING), _mm_set1_ps(NOISE_SMOOTHING));
        let (trigger, start, one, zero) =
            (_mm_set1_ps(TRIGGER_OVER_NOISE), _mm_set1_epi32(HOLD_SAMPLES_16_US), _mm_set1_epi32(1), _mm_setzero_si128());
        for (power, held) in power.iter().zip(held) {
            for b in 0..BLOCKS {
                // SAFETY: column + GROUP <= COLUMNS, checked above.
                let p = unsafe { _mm_loadu_ps(power.as_ptr().add(column + b * N)) };
                let s = _mm_fmadd_ps(smoothed[b], keep_power, _mm_mul_ps(p, new_power));
                let on = _mm_castps_si128(_mm_cmpgt_ps(s, _mm_mul_ps(noise[b], trigger)));
                let n = _mm_fmadd_ps(noise[b], keep_noise, _mm_mul_ps(p, new_noise));
                let idle = _mm_andnot_si128(on, _mm_cmpeq_epi32(hold[b], zero));
                noise[b] = _mm_blendv_ps(noise[b], n, _mm_castsi128_ps(idle));
                let h = _mm_blendv_epi8(_mm_max_epi32(_mm_sub_epi32(hold[b], one), zero), start, on);
                busy[b] = _mm_and_si128(_mm_add_epi32(busy[b], one), _mm_cmpgt_epi32(h, zero));
                smoothed[b] = s;
                hold[b] = h;
                // SAFETY: `held` has GROUP values.
                unsafe { _mm_storeu_si128(held.as_mut_ptr().add(b * N).cast(), h) };
            }
        }
        for b in 0..BLOCKS {
            // SAFETY: each array has GROUP values.
            unsafe {
                _mm_storeu_ps(gate.noise.as_mut_ptr().add(b * N), noise[b]);
                _mm_storeu_ps(gate.smoothed_power.as_mut_ptr().add(b * N), smoothed[b]);
                _mm_storeu_si128(gate.hold.as_mut_ptr().add(b * N).cast(), hold[b]);
                _mm_storeu_si128(gate.busy.as_mut_ptr().add(b * N).cast(), busy[b]);
            }
        }
    }

    #[target_feature(enable = "avx2")]
    #[inline]
    pub unsafe fn transpose(x: &mut [Lanes; LANES]) {
        // SAFETY: each row has LANES values.
        unsafe { store(turn(std::array::from_fn(|i| _mm256_loadu_ps(x[i].as_ptr()))), x) }
    }

    #[target_feature(enable = "avx2")]
    #[inline]
    unsafe fn store(x: [__m256; LANES], out: &mut [Lanes; LANES]) {
        for (x, out) in x.into_iter().zip(out) {
            // SAFETY: each row has LANES values.
            unsafe { _mm256_storeu_ps(out.as_mut_ptr(), x) }
        }
    }

    #[target_feature(enable = "avx2")]
    #[inline]
    fn turn(x: [__m256; LANES]) -> [__m256; LANES] {
        let (a0, a1, a2, a3) = (
            _mm256_unpacklo_ps(x[0], x[1]),
            _mm256_unpackhi_ps(x[0], x[1]),
            _mm256_unpacklo_ps(x[2], x[3]),
            _mm256_unpackhi_ps(x[2], x[3]),
        );
        let (a4, a5, a6, a7) = (
            _mm256_unpacklo_ps(x[4], x[5]),
            _mm256_unpackhi_ps(x[4], x[5]),
            _mm256_unpacklo_ps(x[6], x[7]),
            _mm256_unpackhi_ps(x[6], x[7]),
        );
        let (b0, b1, b2, b3) = (
            _mm256_shuffle_ps::<0x44>(a0, a2),
            _mm256_shuffle_ps::<0xee>(a0, a2),
            _mm256_shuffle_ps::<0x44>(a1, a3),
            _mm256_shuffle_ps::<0xee>(a1, a3),
        );
        let (b4, b5, b6, b7) = (
            _mm256_shuffle_ps::<0x44>(a4, a6),
            _mm256_shuffle_ps::<0xee>(a4, a6),
            _mm256_shuffle_ps::<0x44>(a5, a7),
            _mm256_shuffle_ps::<0xee>(a5, a7),
        );
        [
            _mm256_permute2f128_ps::<0x20>(b0, b4),
            _mm256_permute2f128_ps::<0x20>(b1, b5),
            _mm256_permute2f128_ps::<0x20>(b2, b6),
            _mm256_permute2f128_ps::<0x20>(b3, b7),
            _mm256_permute2f128_ps::<0x31>(b0, b4),
            _mm256_permute2f128_ps::<0x31>(b1, b5),
            _mm256_permute2f128_ps::<0x31>(b2, b6),
            _mm256_permute2f128_ps::<0x31>(b3, b7),
        ]
    }
}

/// a * b + c. Without the CPU instruction, the exact version is a slow library call.
#[inline(always)]
fn mul_add<const FMA: bool>(a: f32, b: f32, c: f32) -> f32 {
    if FMA {
        a.mul_add(b, c)
    } else {
        a * b + c
    }
}

/// Finds which channels have a carrier, for a group of channels at once.
struct Gate {
    noise: [f32; GROUP],
    smoothed_power: [f32; GROUP],
    hold: [i32; GROUP],
    busy: [i32; GROUP],
}

/// Channels per thread, rounded up to whole vectors
const GROUP: usize = HALF.div_ceil(THREADS).next_multiple_of(4);
/// Channels of all groups, rounded up to whole vectors
const COLUMNS: usize = (GROUP * THREADS).next_multiple_of(LANES);

impl Gate {
    fn new() -> Self {
        Gate { noise: [1.0; GROUP], smoothed_power: [0.0; GROUP], hold: [0; GROUP], busy: [0; GROUP] }
    }

    /// Writes for each frame how much longer each channel counts as active. HOLD_SAMPLES_16_US means that it has a carrier now.
    #[inline(always)]
    fn run<const FMA: bool>(&mut self, power: &[[f32; COLUMNS]], column: usize, held: &mut [[i32; GROUP]]) {
        #[cfg(target_arch = "x86_64")]
        if FMA && self.busy.iter().all(|b| *b + power.len() as i32 <= MAX_BUSY_SAMPLES_4_MS) {
            // SAFETY: with FMA set, the caller made sure that the CPU has AVX2 and FMA.
            return unsafe { avx2::gate(self, power, column, held) };
        }
        if self.busy.iter().all(|b| *b + power.len() as i32 <= MAX_BUSY_SAMPLES_4_MS) {
            self.run_checked::<FMA, false>(power, column, held);
        } else {
            self.run_checked::<FMA, true>(power, column, held);
        }
    }

    /// `LIMIT`: a channel can reach the longest busy time within these frames.
    #[inline(always)]
    fn run_checked<const FMA: bool, const LIMIT: bool>(&mut self, power: &[[f32; COLUMNS]], column: usize, held: &mut [[i32; GROUP]]) {
        let Gate { mut noise, mut smoothed_power, mut hold, mut busy } = *self;
        for (power, held) in power.iter().zip(held) {
            let Some(power) = power[column..].first_chunk::<GROUP>() else { return };
            for c in 0..GROUP {
                let p = power[c];
                let s = mul_add::<FMA>(smoothed_power[c], 1.0 - POWER_SMOOTHING, p * POWER_SMOOTHING);
                let on = s > TRIGGER_OVER_NOISE * noise[c];
                let idle = !on & (hold[c] == 0);
                let n = mul_add::<FMA>(noise[c], 1.0 - NOISE_SMOOTHING, p * NOISE_SMOOTHING);
                let n = if idle { n } else { noise[c] };
                let h = if on { HOLD_SAMPLES_16_US } else { (hold[c] - 1).max(0) };
                let b = if h > 0 { busy[c] + 1 } else { 0 };
                // Busy for this long is no packet but a new noise level.
                let too_long = LIMIT & (b > MAX_BUSY_SAMPLES_4_MS);
                noise[c] = if too_long { s } else { n };
                busy[c] = if too_long { 0 } else { b };
                smoothed_power[c] = s;
                hold[c] = h;
                held[c] = h;
            }
        }
        *self = Gate { noise, smoothed_power, hold, busy };
    }
}

/// The channels that one thread decodes, and what it found.
struct Group {
    gate: Gate,
    /// Column of the first channel in `Chunk::power`
    column: usize,
    channels: Vec<Channel>,
    /// What the gate writes for the chunk being decoded
    held: Box<[[i32; GROUP]; CHUNK_FRAMES]>,
    out: Vec<Packet>,
    bursts: Vec<Burst>,
}

/// What the gate saw of one channel in a chunk
#[derive(Clone, Copy)]
struct Signal<'a> {
    power: &'a [[f32; COLUMNS]; CHUNK_FRAMES],
    column: usize,
    held: &'a [[i32; GROUP]; CHUNK_FRAMES],
    lane: usize,
}

impl Signal<'_> {
    #[inline(always)]
    fn power(&self, f: usize) -> f32 {
        self.power[f][self.column]
    }

    #[inline(always)]
    fn active(&self, f: usize) -> bool {
        self.held[f][self.lane] > 0
    }

    #[inline(always)]
    fn on_air(&self, f: usize) -> bool {
        self.held[f][self.lane] == HOLD_SAMPLES_16_US
    }
}

/// The phase step over one symbol for each sample of a part, per PHY. For 1M it comes from low-pass filtered samples.
type SymbolSteps = [[f32; PART_FRAMES]; 2];

/// A chunk is decoded in parts, so that parts without a carrier can be skipped.
const PART_FRAMES: usize = 32;
/// Samples before a chunk that its first symbol step needs: 4 steps, each between 2 filter outputs of 3 samples.
const BEFORE: usize = 6;

impl Group {
    fn decode(&mut self, chunk: &Chunk, links: &Links) {
        #[cfg(target_arch = "x86_64")]
        if std::arch::is_x86_feature_detected!("avx2") && std::arch::is_x86_feature_detected!("fma") {
            // SAFETY: the CPU has AVX2 and FMA.
            return unsafe { self.decode_avx2(chunk, links) };
        }
        self.decode_portable::<false>(chunk, links)
    }

    #[cfg(target_arch = "x86_64")]
    #[target_feature(enable = "avx2,fma")]
    unsafe fn decode_avx2(&mut self, chunk: &Chunk, links: &Links) {
        self.decode_portable::<true>(chunk, links)
    }

    #[inline(always)]
    fn decode_portable<const FMA: bool>(&mut self, chunk: &Chunk, links: &Links) {
        let n = chunk.frames;
        let held = &mut *self.held;
        self.gate.run::<FMA>(&chunk.power[..n], self.column, &mut held[..n]);
        let mut busy = [[false; GROUP]; CHUNK_FRAMES / PART_FRAMES];
        for (busy, held) in busy.iter_mut().zip(held[..n].chunks(PART_FRAMES)) {
            let longest = held.iter().fold([0i32; GROUP], |mut max, held| {
                for (max, held) in max.iter_mut().zip(held) {
                    *max = (*max).max(*held);
                }
                max
            });
            *busy = longest.map(|h| h > 0);
        }
        for (lane, c) in self.channels.iter_mut().enumerate() {
            let signal = Signal { power: &chunk.power, column: self.column + lane, held, lane };
            for (part, busy) in busy.iter().enumerate().take(n.div_ceil(PART_FRAMES)) {
                if busy[lane] || c.is_open() {
                    c.decode::<FMA>(chunk, part * PART_FRAMES, signal, links, &mut self.out, &mut self.bursts);
                }
            }
            c.end_chunk(chunk);
        }
    }
}

fn samples_per_symbol(phy: u8) -> u64 {
    if phy == PHY_1M {
        SAMPLES_PER_SYMBOL_1M
    } else {
        SAMPLES_PER_SYMBOL_2M
    }
}

fn preamble_air_bits(phy: u8) -> u64 {
    PREAMBLE_BITS as u64 * (1 + u64::from(phy))
}

fn alternates(six_bits: u8) -> bool {
    six_bits == 0x15 || six_bits == 0x2a
}

#[inline(always)]
fn lowpass<const N: usize>(x: &[f32; N]) -> [f32; N] {
    let mut out = [0.0; N];
    for i in 2..N {
        out[i] = x[i] + x[i - 1] * 2.0 + x[i - 2];
    }
    out
}

/// The phase step from each sample to the next, for small steps.
#[inline(always)]
fn phase_steps<const N: usize>(re: &[f32; N], im: &[f32; N]) -> [f32; N] {
    let mut out = [0.0; N];
    for i in 1..N {
        let (a_re, a_im, b_re, b_im) = (re[i - 1], im[i - 1], re[i], im[i]);
        out[i] = (a_re * b_im - a_im * b_re) / ((a_re * a_re + a_im * a_im + (b_re * b_re + b_im * b_im)) * 0.5 + 1e-9);
    }
    out
}

/// Phase steps between samples, in radians, that one bit adds to its own symbol and to the symbols before and after.
fn pulse_steps(sps: usize) -> Vec<f64> {
    const FINE: usize = 32;
    let sigma = 2f64.ln().sqrt() / (2.0 * PI * GAUSSIAN_BT);
    let gauss: Vec<f64> = (-2 * FINE as i64..=2 * FINE as i64).map(|i| (-(i as f64 / FINE as f64 / sigma).powi(2) / 2.0).exp()).collect();
    let sum: f64 = gauss.iter().sum();
    let per_step = FINE / sps;
    let freq = |i: usize| {
        let inside = |j: usize| (i as i64 - (j as i64 - 2 * FINE as i64) - FINE as i64) as f64 + 0.5;
        gauss.iter().enumerate().filter(|(j, _)| (0.0..FINE as f64).contains(&inside(*j))).map(|(_, g)| g).sum::<f64>() / sum
    };
    // A bit turns the phase by a quarter turn over its whole pulse.
    (0..3 * sps).map(|k| (0..per_step).map(|m| freq(k * per_step + m)).sum::<f64>() / FINE as f64 * PI / 2.0).collect()
}

/// The phase after each sample of `count` symbols, starting at 0 before the first. `bit(k)` is +1 or -1, or 0 outside a packet.
fn phases(pulse: &[f64], sps: usize, count: usize, bit: impl Fn(i64) -> f64) -> Vec<f64> {
    let mut phase = 0.0;
    let mut out = vec![0.0];
    for i in 0..count * sps {
        let (k, step) = ((i / sps) as i64, i % sps);
        phase += bit(k - 1) * pulse[2 * sps + step] + bit(k) * pulse[sps + step] + bit(k + 1) * pulse[step];
        out.push(phase);
    }
    out
}

/// Per point, the real and imaginary parts of all shapes
type Turned = [([f32; DETECT_PATTERNS], [f32; DETECT_PATTERNS]); DETECT_MAX_POINTS];

/// What 3 symbols look like for every combination of their bits and the bit on either side, per PHY.
struct Shapes {
    pulse: [Vec<f64>; 2],
    detect: [Vec<Vec<f64>>; 2],
}

impl Shapes {
    fn new() -> Self {
        let pulse = [PHY_1M, PHY_2M].map(|phy| pulse_steps(samples_per_symbol(phy) as usize));
        let detect = [PHY_1M, PHY_2M].map(|phy| {
            let sps = samples_per_symbol(phy) as usize;
            let sign = |pattern: usize, k: i64| if pattern >> (k + 1) & 1 != 0 { 1.0 } else { -1.0 };
            (0..DETECT_PATTERNS).map(|p| phases(&pulse[usize::from(phy)], sps, DETECT_SYMBOLS, |k| sign(p, k))).collect()
        });
        Shapes { pulse, detect }
    }

    /// The shapes for one packet, turned by its carrier offset in radians per sample.
    fn turned(&self, phy: u8, offset: f64) -> Box<Turned> {
        let mut out = Box::new([([0f32; DETECT_PATTERNS], [0f32; DETECT_PATTERNS]); DETECT_MAX_POINTS]);
        for (pattern, phases) in self.detect[usize::from(phy)].iter().enumerate() {
            for (i, (point, phase)) in out.iter_mut().zip(phases).enumerate() {
                let c = Complex32::from_polar(1.0, -(phase + offset * i as f64) as f32);
                (point.0[pattern], point.1[pattern]) = (c.re, c.im);
            }
        }
        out
    }
}

/// Symbol steps kept per PHY: the preamble and access address at 4 samples per symbol, and the present part, rounded up.
const STEP_HISTORY: usize = 256;

/// Slices the symbol steps of one PHY at every sample, a part at a time.
struct Slicer {
    /// The step that ends at sample n, counted from 0, is at n % STEP_HISTORY.
    steps: [f32; STEP_HISTORY],
    /// Per symbol phase, the sum of the last SYNC_SYMBOLS steps, and the bits sliced at their mean, the oldest first
    sum: [f32; 4],
    bits: [u32; 4],
    /// If each step was larger than the one a symbol before: one bit per sample, one value per part, the newest part last
    rising: [u32; RISING_PARTS],
}

const RISING_PARTS: usize = 6;

/// What a slicer found in one part
#[derive(Clone, Copy)]
struct Sliced {
    /// The last 32 bits, which may be an access address, at each sample
    bits: [u32; PART_FRAMES],
    /// One bit per sample: the steps rise and fall in turn where the preamble of this access address would be.
    preamble: u32,
}

impl Slicer {
    fn new() -> Self {
        Slicer { steps: [0.0; STEP_HISTORY], sum: [0.0; 4], bits: [0; 4], rising: [0; RISING_PARTS] }
    }

    /// Takes in the steps of the part that starts at sample `start`. `SPS` is the number of samples per symbol.
    #[inline(always)]
    fn push<const SPS: usize>(&mut self, start: usize, steps: &[f32; PART_FRAMES]) -> Sliced {
        let mut bits = [0; PART_FRAMES];
        let mut rising = 0;
        for i in 0..PART_FRAMES {
            let (n, phase) = (start + i, i % SPS);
            let v = steps[i];
            rising |= u32::from(v > self.steps[n.wrapping_sub(SPS) % STEP_HISTORY]) << i;
            self.sum[phase] += v - self.steps[n.wrapping_sub(SPS * SYNC_SYMBOLS) % STEP_HISTORY];
            self.bits[phase] = self.bits[phase] >> 1 | u32::from(v * SYNC_SYMBOLS as f32 > self.sum[phase]) << 31;
            bits[i] = self.bits[phase];
            self.steps[n % STEP_HISTORY] = v;
        }
        Sliced { bits, preamble: self.preamble::<SPS>(rising) }
    }

    /// Where the 6 clean preamble steps before an access address rise and fall in turn.
    #[inline(always)]
    fn preamble<const SPS: usize>(&mut self, rising: u32) -> u32 {
        const { assert!(AA_BITS == PART_FRAMES) };
        self.rising.copy_within(1.., 0);
        self.rising[RISING_PARTS - 1] = rising;
        // The access address lasts SPS parts. Its preamble's last step is just before it.
        let last = RISING_PARTS - 1 - SPS;
        let two_parts = u64::from(self.rising[last]) << 32 | u64::from(self.rising[last - 1]);
        let earlier = |symbols: usize| (two_parts >> (32 - symbols * SPS)) as u32;
        (0..CLEAN_PREAMBLE_SYMBOLS - 1).fold(u32::MAX, |all, k| all & (earlier(k) ^ earlier(k + 1)))
    }

    /// Symbol `j` of the SYNC_SYMBOLS that end at sample n
    #[inline(always)]
    fn symbol<const SPS: usize>(&self, n: usize, j: usize) -> f32 {
        self.steps[n.wrapping_sub(SPS * (SYNC_SYMBOLS - 1 - j)) % STEP_HISTORY]
    }
}

/// A part's symbol steps and what the slicers found there, per PHY
struct Search {
    /// The steps as the recorder keeps them
    soft: [[i8; PART_FRAMES]; 2],
    sliced: [Sliced; 2],
    /// One bit per sample at which an access address may end
    found: u32,
}

struct Rx {
    phy: u8,
    /// Sample at which the next bit starts
    bit_start: u64,
    shapes: Box<Turned>,
    /// The preamble and the access address had no wrong bit.
    exact: bool,
    spec: LinkSpec,
    aa: u32,
    whitener: Whitener,
    bit_count: u32,
    byte: u8,
    bytes: Vec<u8>,
    expected_len: usize,
    /// Whole bytes received up to the last sample with a carrier.
    on_air_len: usize,
    pos: u64,
    power_sum: f32,
    fo_khz: f32,
}

struct Candidate {
    /// 0 to 1: how well the raw samples match the access address
    fit: f32,
    rx: Rx,
}

struct Channel {
    rf: u8,
    /// Row of this channel in a chunk
    row: usize,
    /// The last samples of the chunk before, the oldest first
    before: [Complex32; BEFORE],
    /// Samples up to the one being decoded, and before this chunk
    samples: u64,
    chunk_start: u64,
    slicers: [Slicer; 2],
    /// Sample at which the next part starts if the slicers have seen all before it
    sliced_to: u64,
    rx: Option<Rx>,
    candidate: Option<Candidate>,
    candidate_wait: u8,
    recorder: Option<Box<Recorder>>,
    /// A recorder to use again
    spare: Option<Box<Recorder>>,
    iq: [Complex32; IQ_HISTORY],
    shapes: Arc<Shapes>,
}

impl Channel {
    fn new(rf: u8, row: usize, shapes: Arc<Shapes>) -> Self {
        Channel {
            rf,
            row,
            before: [Complex32::default(); BEFORE],
            samples: 0,
            chunk_start: 0,
            slicers: [Slicer::new(), Slicer::new()],
            sliced_to: 0,
            spare: None,
            rx: None,
            candidate: None,
            candidate_wait: 0,
            recorder: None,
            iq: [Complex32::default(); IQ_HISTORY],
            shapes,
        }
    }

    fn reset(&mut self) {
        self.sliced_to = u64::MAX;
        self.rx = None;
        self.candidate = None;
        self.recorder = None;
    }

    fn is_open(&self) -> bool {
        self.rx.is_some() || self.candidate.is_some() || self.recorder.is_some()
    }

    /// A part of a chunk of this channel. Not needed for a part without a carrier, unless the channel is open.
    #[inline(always)]
    fn decode<const FMA: bool>(
        &mut self,
        chunk: &Chunk,
        first: usize,
        signal: Signal,
        links: &Links,
        out: &mut Vec<Packet>,
        bursts: &mut Vec<Burst>,
    ) {
        let end = first + PART_FRAMES;
        let (re, im) = (&chunk.re[self.row][first..end], &chunk.im[self.row][first..end]);
        let at = (self.chunk_start as usize + 1 + first) % IQ_HISTORY;
        for (i, (re, im)) in re.iter().zip(im).enumerate() {
            self.iq[(at + i) % IQ_HISTORY] = Complex32::new(*re, *im);
        }
        let t0 = |f: usize| chunk.first_end + (f * DECIMATION) as u64;
        // Not needed in the middle of a packet
        let mut searched: Option<Search> = None;
        let mut f = first;
        while f < end {
            let active = signal.active(f);
            self.samples = self.chunk_start + f as u64 + 1;
            if self.rx.is_some() && active {
                self.receive(signal.power(f), signal.on_air(f), links, out);
                f += 1;
            } else if active {
                if searched.is_none() {
                    searched = Some(self.slice::<FMA>(chunk, first, links));
                }
                let Some(search) = &searched else { return };
                if self.candidate.is_none() {
                    f = self.search(f..end, first, signal, search, t0, links, out, bursts);
                } else {
                    // A better candidate may still come.
                    self.record(f..f + 1, first, signal, search, links, out, bursts);
                    self.hunt(f - first, search, t0(f), links);
                    self.after_candidate();
                    f += 1;
                }
            } else {
                if self.is_open() {
                    self.carrier_gone(links, out, bursts);
                }
                f += 1;
            }
        }
    }

    /// Runs the slicers over a part.
    #[inline(always)]
    fn slice<const FMA: bool>(&mut self, chunk: &Chunk, first: usize, links: &Links) -> Search {
        let start = self.chunk_start + first as u64;
        if self.sliced_to != start {
            self.slicers = [Slicer::new(), Slicer::new()];
        }
        self.sliced_to = start + PART_FRAMES as u64;
        let steps = self.symbol_steps(chunk, first);
        let [slicer_1m, slicer_2m] = &mut self.slicers;
        #[cfg_attr(not(target_arch = "x86_64"), allow(unused_labels))]
        let (soft, sliced) = 'sliced: {
            #[cfg(target_arch = "x86_64")]
            if FMA {
                // SAFETY: with FMA set, the caller made sure that the CPU has AVX2 and FMA.
                break 'sliced unsafe {
                    (
                        [avx2::quantise(&steps[0]), avx2::quantise(&steps[1])],
                        [avx2::slice_1m(slicer_1m, start as usize, &steps[0]), avx2::slice_2m(slicer_2m, start as usize, &steps[1])],
                    )
                };
            }
            let sliced = [
                slicer_1m.push::<{ SAMPLES_PER_SYMBOL_1M as usize }>(start as usize, &steps[0]),
                slicer_2m.push::<{ SAMPLES_PER_SYMBOL_2M as usize }>(start as usize, &steps[1]),
            ];
            (steps.map(|s| s.map(|v| (v * SOFT_SCALE).clamp(-SOFT_LIMIT, SOFT_LIMIT) as i32 as i8)), sliced)
        };
        let mut found = sliced[0].preamble | sliced[1].preamble;
        for (i, (a, b)) in sliced[0].bits.iter().zip(&sliced[1].bits).enumerate() {
            found |= u32::from(links.may_be_near(*a) | links.may_be_near(*b)) << i;
        }
        Search { soft, sliced, found }
    }

    /// Looks for a packet in `range` while the carrier lasts and nothing is found. The part starts at sample `first`.
    /// Returns the next sample to decode.
    #[allow(clippy::too_many_arguments)]
    #[inline(always)]
    fn search(
        &mut self,
        range: Range<usize>,
        first: usize,
        signal: Signal,
        search: &Search,
        t0: impl Fn(usize) -> u64,
        links: &Links,
        out: &mut Vec<Packet>,
        bursts: &mut Vec<Burst>,
    ) -> usize {
        let end = range.clone().find(|f| !signal.active(*f)).unwrap_or(range.end);
        // Samples from here on are not in the recorder yet.
        let mut unrecorded = range.start;
        let mut found = search.found & (u32::MAX << (range.start - first));
        while found != 0 {
            let f = first + found.trailing_zeros() as usize;
            found &= found - 1;
            if f >= end {
                break;
            }
            self.samples = self.chunk_start + f as u64 + 1;
            self.record(unrecorded..f + 1, first, signal, search, links, out, bursts);
            unrecorded = f + 1;
            self.hunt(f - first, search, t0(f), links);
            if self.candidate.is_some() {
                self.after_candidate();
                return f + 1;
            }
        }
        self.record(unrecorded..end, first, signal, search, links, out, bursts);
        end
    }

    /// Ends what was going on when the carrier went away.
    fn carrier_gone(&mut self, links: &Links, out: &mut Vec<Packet>, bursts: &mut Vec<Burst>) {
        if let Some(r) = self.recorder.take() {
            self.store(r, links, out, bursts);
        }
        // The length byte asked for more: a cut packet, or a wrong length byte.
        if let Some(mut rx) = self.rx.take() {
            rx.bytes.truncate(rx.on_air_len);
            self.finish(rx, links, out);
        }
        if self.candidate.is_some() {
            self.after_candidate();
        }
    }

    /// Counts down to the end of the search around a candidate, then receives it.
    fn after_candidate(&mut self) {
        if self.candidate_wait == 0 {
            self.rx = self.candidate.take().map(|c| c.rx);
            self.spare = self.recorder.take().or(self.spare.take());
            self.sliced_to = u64::MAX;
        } else {
            self.candidate_wait -= 1;
        }
    }

    #[inline(always)]
    fn symbol_steps(&self, chunk: &Chunk, from: usize) -> SymbolSteps {
        const LEN: usize = BEFORE + PART_FRAMES;
        let (mut re, mut im) = ([0f32; LEN], [0f32; LEN]);
        if from == 0 {
            for (i, y) in self.before.iter().enumerate() {
                (re[i], im[i]) = (y.re, y.im);
            }
            re[BEFORE..].copy_from_slice(&chunk.re[self.row][..PART_FRAMES]);
            im[BEFORE..].copy_from_slice(&chunk.im[self.row][..PART_FRAMES]);
        } else {
            re.copy_from_slice(&chunk.re[self.row][from - BEFORE..from + PART_FRAMES]);
            im.copy_from_slice(&chunk.im[self.row][from - BEFORE..from + PART_FRAMES]);
        }
        let low = phase_steps(&lowpass(&re), &lowpass(&im));
        let raw = phase_steps(&re, &im);
        let mut out = [[0f32; PART_FRAMES]; 2];
        for (f, v) in out[0].iter_mut().enumerate() {
            *v = low[BEFORE + f] + low[BEFORE + f - 1] + low[BEFORE + f - 2] + low[BEFORE + f - 3];
        }
        for (f, v) in out[1].iter_mut().enumerate() {
            *v = raw[BEFORE + f] + raw[BEFORE + f - 1];
        }
        out
    }

    fn end_chunk(&mut self, chunk: &Chunk) {
        let n = chunk.frames;
        let (re, im) = (&chunk.re[self.row], &chunk.im[self.row]);
        let before = self.before;
        self.before =
            std::array::from_fn(|i| if n + i < BEFORE { before[n + i] } else { Complex32::new(re[n + i - BEFORE], im[n + i - BEFORE]) });
        self.chunk_start += n as u64;
    }

    #[inline(always)]
    fn receive(&mut self, power: f32, on_air: bool, links: &Links, out: &mut Vec<Packet>) {
        let Some(rx) = &mut self.rx else { return };
        let sps = samples_per_symbol(rx.phy);
        // Each bit is decided with the symbol after it.
        if self.samples < rx.bit_start + 2 * sps {
            return;
        }
        let points = DETECT_SYMBOLS * sps as usize + 1;
        let mut y = [Complex32::default(); DETECT_MAX_POINTS];
        for (i, y) in y[..points].iter_mut().enumerate() {
            *y = self.iq[((rx.bit_start - sps) as usize + i) % IQ_HISTORY];
        }
        let (mut re, mut im) = ([0f32; DETECT_PATTERNS], [0f32; DETECT_PATTERNS]);
        for (y, (shape_re, shape_im)) in y[..points].iter().zip(rx.shapes.iter()) {
            for (((re, im), s_re), s_im) in re.iter_mut().zip(&mut im).zip(shape_re).zip(shape_im) {
                *re += y.re * s_re - y.im * s_im;
                *im += y.re * s_im + y.im * s_re;
            }
        }
        let mut best = [0f32; 2];
        for (pattern, (re, im)) in re.iter().zip(&im).enumerate() {
            let best = &mut best[pattern >> MIDDLE_BIT & 1];
            *best = best.max(re * re + im * im);
        }
        rx.bit_start += sps;
        rx.byte |= u8::from(best[1] > best[0]) << rx.bit_count;
        rx.power_sum += power;
        rx.bit_count += 1;
        if rx.bit_count < 8 {
            return;
        }
        let b = rx.whitener.byte(rx.byte);
        rx.bytes.push(b);
        rx.bit_count = 0;
        rx.byte = 0;
        if on_air {
            rx.on_air_len = rx.bytes.len();
        }
        if rx.bytes.len() == AA_LEN + HEADER_LEN {
            rx.expected_len = AA_LEN + HEADER_LEN + usize::from(b) + rx.spec.crc_len();
        }
        if rx.bytes.len() == rx.expected_len {
            if let Some(rx) = self.rx.take() {
                self.finish(rx, links, out);
            }
        }
    }

    /// Adds samples to the recorder, if there is one. The part starts at sample `first`.
    #[allow(clippy::too_many_arguments)]
    #[inline(always)]
    fn record(
        &mut self,
        mut range: Range<usize>,
        first: usize,
        signal: Signal,
        search: &Search,
        links: &Links,
        out: &mut Vec<Packet>,
        bursts: &mut Vec<Burst>,
    ) {
        let Some(r) = &mut self.recorder else { return };
        let had = r.burst.soft[0].len();
        range.end = range.end.min(range.start + RAW_BURST_SAMPLES - had);
        for (soft, part) in r.burst.soft.iter_mut().zip(&search.soft) {
            soft.extend_from_slice(&part[range.start - first..range.end - first]);
        }
        for (i, f) in range.enumerate() {
            if signal.on_air(f) {
                r.power_sum += signal.power(f);
                r.on_air_samples += 1;
                r.burst.on_air = had + i + 1;
            }
        }
        if r.burst.soft[0].len() >= RAW_BURST_SAMPLES {
            if let Some(r) = self.recorder.take() {
                self.store(r, links, out, bursts);
            }
        }
    }

    /// Checks if an access address ends at sample `i` of the part.
    #[inline(always)]
    fn hunt(&mut self, i: usize, search: &Search, t0: u64, links: &Links) {
        self.hunt_phy::<{ SAMPLES_PER_SYMBOL_1M as usize }>(PHY_1M, i, search, t0, links);
        self.hunt_phy::<{ SAMPLES_PER_SYMBOL_2M as usize }>(PHY_2M, i, search, t0, links);
    }

    #[inline(always)]
    fn hunt_phy<const SPS: usize>(&mut self, phy: u8, i: usize, search: &Search, t0: u64, links: &Links) {
        let sliced = &search.sliced[usize::from(phy)];
        if let Some((aa, spec)) = links.near(sliced.bits[i]) {
            self.sync(phy, aa, spec, false, t0);
        }
        if sliced.preamble >> i & 1 != 0 {
            self.hunt_unknown::<SPS>(phy, t0, links);
        }
    }

    /// The preamble may be right: slices the access address at the preamble's mean.
    #[inline(never)]
    fn hunt_unknown<const SPS: usize>(&mut self, phy: u8, t0: u64, links: &Links) {
        {
            let (s, newest) = (&self.slicers[usize::from(phy)], self.samples as usize - 1);
            let clean: [f32; CLEAN_PREAMBLE_SYMBOLS] = std::array::from_fn(|j| s.symbol::<SPS>(newest, SKIPPED_PREAMBLE_SYMBOLS + j));
            let preamble_mean = clean.iter().sum::<f32>() / clean.len() as f32;
            let above = |symbols: &[f32]| symbols.iter().rev().fold(0u64, |b, v| b << 1 | u64::from(*v > preamble_mean));
            if !alternates(above(&clean) as u8) {
                return;
            }
            let symbols: [f32; SYNC_SYMBOLS] = std::array::from_fn(|j| s.symbol::<SPS>(newest, j));
            let bits = above(&symbols);
            let aa = (bits >> PREAMBLE_BITS) as u32;
            if let Some(spec) = links.exact(aa) {
                self.sync(phy, aa, spec, true, t0);
                return;
            }
            if self.recorder.as_ref().is_some_and(|r| r.burst.soft[usize::from(PHY_1M)].len() > SYNC_SEARCH_SAMPLES) {
                return;
            }
            let (mut one, mut zero) = (0.0, 0.0);
            for (j, v) in symbols.iter().enumerate() {
                if bits >> j & 1 != 0 {
                    one += v
                } else {
                    zero += v
                }
            }
            let ones = bits.count_ones() as f32;
            let (one, zero) = (one / ones, zero / (SYNC_SYMBOLS as f32 - ones));
            let eye = one - zero;
            let thresh = (one + zero) / 2.0;
            let sync_air_bits = preamble_air_bits(phy) + AA_BITS as u64;
            let fo_khz = thresh / SPS as f32 * BIN_FS as f32 / (2.0 * std::f32::consts::PI) / 1e3;
            let pos = t0.saturating_sub(sync_air_bits * symbol_samples(phy));
            let rf = self.rf;
            if self.recorder.is_none() {
                let mut r = self.spare.take().unwrap_or_else(|| Box::new(Recorder::new()));
                r.start(pos, rf);
                self.recorder = Some(r);
            }
            let Some(r) = &mut self.recorder else { return };
            r.burst.syncs.push(Sync { aa, phy, at: r.burst.soft[usize::from(phy)].len(), thresh, eye, pos, fo_khz });
        }
    }

    /// The access address of a known link seems to end here. Finds its exact timing and carrier offset in the raw samples, and
    /// makes it the candidate if it fits better than the present one.
    fn sync(&mut self, phy: u8, aa: u32, spec: LinkSpec, exact: bool, t0: u64) {
        let sps = samples_per_symbol(phy) as usize;
        let sign = |k: i64| {
            if (0..AA_BITS as i64).contains(&k) {
                if aa >> k & 1 != 0 {
                    1.0
                } else {
                    -1.0
                }
            } else {
                0.0
            }
        };
        let reference: Vec<Complex32> = phases(&self.shapes.pulse[usize::from(phy)], sps, AA_BITS, sign)
            .iter()
            .map(|p| Complex32::from_polar(1.0, -*p as f32))
            .collect();
        let block = AA_BITS * sps / SYNC_SHORT_BLOCKS;
        let mut best: Option<(f32, u64, f64)> = None;
        for delay in 0..=MAX_SYNC_DELAY {
            let Some(end) = self.samples.checked_sub(delay) else { break };
            let Some(start) = end.checked_sub((AA_BITS * sps) as u64) else { break };
            let at = |i: usize| self.iq[(start as usize + i) % IQ_HISTORY];
            // First estimate from short blocks, which are clear up to 250 kHz at 1M; then a finer one from long blocks.
            let short: [Complex32; SYNC_SHORT_BLOCKS] =
                std::array::from_fn(|b| (b * block..(b + 1) * block).map(|i| at(i) * reference[i]).sum());
            let coarse = short.windows(2).map(|w| w[1] * w[0].conj()).sum::<Complex32>().arg();
            let long: [Complex32; SYNC_SHORT_BLOCKS / SYNC_LONG] = std::array::from_fn(|b| {
                (0..SYNC_LONG).map(|k| b * SYNC_LONG + k).map(|k| short[k] * Complex32::from_polar(1.0, -coarse * k as f32)).sum()
            });
            let fine = long.windows(2).map(|w| w[1] * w[0].conj()).sum::<Complex32>().arg() / SYNC_LONG as f32;
            let offset = f64::from(coarse + fine) / block as f64;
            let energy: f32 = (0..AA_BITS * sps).map(|i| at(i).norm_sqr()).sum();
            let fit = long.iter().map(|s| s.norm_sqr()).sum::<f32>() / (energy * (block * SYNC_LONG) as f32 + 1e-9);
            if best.is_none_or(|b| fit > b.0) {
                best = Some((fit, end, offset));
            }
        }
        let Some((fit, end, offset)) = best else { return };
        if let Some(c) = self.candidate.as_mut().filter(|c| c.fit >= fit) {
            c.rx.exact |= exact && c.rx.aa == aa;
            return;
        }
        let exact = exact || self.candidate.as_ref().is_some_and(|c| c.rx.exact && c.rx.aa == aa);
        if self.candidate.is_none() {
            self.candidate_wait = sps as u8 - 1;
        }
        let sync_air_bits = preamble_air_bits(phy) + AA_BITS as u64;
        let mut bytes = Vec::with_capacity(MAX_AIR_LEN);
        bytes.extend_from_slice(&aa.to_le_bytes());
        let rx = Rx {
            phy,
            bit_start: end,
            shapes: self.shapes.turned(phy, offset),
            exact,
            spec,
            aa,
            whitener: spec.whitener(rf_to_channel(self.rf)),
            bit_count: 0,
            byte: 0,
            bytes,
            expected_len: usize::MAX,
            on_air_len: 0,
            pos: t0.saturating_sub(sync_air_bits * symbol_samples(phy) + (self.samples - end) * DECIMATION as u64),
            power_sum: 0.0,
            fo_khz: (offset * BIN_FS / (2.0 * PI) / 1e3) as f32,
        };
        self.candidate = Some(Candidate { fit, rx });
    }

    /// Decodes a recorded burst if its link is known by now, or else keeps a copy.
    fn store(&mut self, mut r: Box<Recorder>, links: &Links, out: &mut Vec<Packet>, bursts: &mut Vec<Burst>) {
        r.burst.rssi_dbfs = rssi_dbfs(r.power_sum, r.on_air_samples.max(1) as f32);
        if let Some((sync, spec)) = r.burst.watched(&links.known) {
            out.extend(r.burst.decode(&sync, &spec));
        } else {
            bursts.push(r.burst.clone());
        }
        self.spare = Some(r);
    }

    fn finish(&self, rx: Rx, links: &Links, out: &mut Vec<Packet>) {
        if rx.bytes.len() < AA_LEN + HEADER_LEN {
            return;
        }
        let crc_ok = crc_ok(&rx.bytes, rx.expected_len, &rx.spec);
        if !crc_ok && !rx.exact {
            return;
        }
        if crc_ok && rx.aa == ADV_AA {
            follow_new_connection(&rx.bytes, &links.watch);
        }
        let sliced_bits = (rx.bytes.len() - AA_LEN) as f32 * 8.0;
        out.push(Packet {
            pos: rx.pos,
            rf: self.rf,
            aa: rx.aa,
            phy: rx.phy,
            air: rx.bytes,
            rssi_dbfs: rssi_dbfs(rx.power_sum, sliced_bits),
            fo_khz: rx.fo_khz,
            crc_ok,
        });
    }
}

fn follow_new_connection(air: &[u8], watch: &Watch) {
    let (pdu_type, pdu_len) = (air[AA_LEN] & PDU_TYPE_MASK, air[AA_LEN + 1]);
    if pdu_type != PDU_TYPE_CONNECT_IND || pdu_len < CONNECT_IND_MIN_LEN {
        return;
    }
    let ll_data = &air[CONNECT_IND_LL_DATA..];
    let aa = u32::from_le_bytes([ll_data[0], ll_data[1], ll_data[2], ll_data[3]]);
    let crc_init = u24_le(&ll_data[4..]);
    watch.write().unwrap_or_else(PoisonError::into_inner).insert(aa, LinkSpec::ble(crc_init));
}

/// Chunks between the filter and the decoder. Few, so that they stay in the CPU's cache.
const SLOTS: usize = 4;

/// Who does what in one push. A task is one chunk, to filter or for one group to decode.
struct Progress {
    chunks: usize,
    next_fill: usize,
    filled: [bool; SLOTS],
    /// Per group, the chunks decoded so far
    decoded: Vec<usize>,
    decoding: Vec<bool>,
    waiting: usize,
    quit: bool,
    failed: bool,
}

enum Task {
    Fill(usize),
    Decode(usize, usize),
}

impl Progress {
    fn done(&self) -> bool {
        self.decoded.iter().all(|d| *d == self.chunks)
    }

    /// Decoding comes first: it frees a slot whose samples are still in the cache.
    fn take(&mut self) -> Option<Task> {
        let ready = |g: &usize| !self.decoding[*g] && self.decoded[*g] < self.next_fill && self.filled[self.decoded[*g] % SLOTS];
        if let Some(g) = (0..self.decoded.len()).filter(ready).min_by_key(|g| self.decoded[*g]) {
            self.decoding[g] = true;
            return Some(Task::Decode(g, self.decoded[g]));
        }
        let oldest = self.decoded.iter().min().copied().unwrap_or(0);
        if self.next_fill < self.chunks.min(oldest + SLOTS) {
            let i = self.next_fill;
            self.next_fill += 1;
            self.filled[i % SLOTS] = false;
            return Some(Task::Fill(i));
        }
        None
    }

    fn finish(&mut self, task: &Task) {
        match *task {
            Task::Fill(i) => self.filled[i % SLOTS] = true,
            Task::Decode(g, _) => {
                self.decoding[g] = false;
                self.decoded[g] += 1;
            }
        }
    }
}

struct Input {
    channelizer: Channelizer,
    /// Sample index of the first new frame's newest sample
    first_end: u64,
    frames: usize,
    links: Links,
}

/// What the threads of one receiver share. The locks other than `progress` are never contended.
struct Shared {
    progress: Mutex<Progress>,
    changed: Condvar,
    input: RwLock<Input>,
    slots: [RwLock<Box<Chunk>>; SLOTS],
    groups: Vec<Mutex<Group>>,
}

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(PoisonError::into_inner)
}

/// Tells the other threads if this one panics, so that they do not wait for it.
struct FailGuard<'a>(&'a Shared);

impl Drop for FailGuard<'_> {
    fn drop(&mut self) {
        if std::thread::panicking() {
            lock(&self.0.progress).failed = true;
            self.0.changed.notify_all();
        }
    }
}

impl Shared {
    /// Takes tasks until the push is done, or for a helper until the receiver is dropped.
    fn work(&self, helper: bool) {
        let _guard = FailGuard(self);
        let mut p = lock(&self.progress);
        loop {
            if p.quit || p.failed || !helper && p.done() {
                break;
            }
            let Some(task) = p.take() else {
                p.waiting += 1;
                p = self.changed.wait(p).unwrap_or_else(PoisonError::into_inner);
                p.waiting -= 1;
                continue;
            };
            drop(p);
            self.run(&task);
            p = lock(&self.progress);
            p.finish(&task);
            if p.waiting > 0 {
                self.changed.notify_all();
            }
        }
        let failed = p.failed;
        drop(p);
        assert!(helper || !failed, "a decoder thread failed");
    }

    fn run(&self, task: &Task) {
        let input = self.input.read().unwrap_or_else(PoisonError::into_inner);
        match *task {
            Task::Fill(i) => {
                let at = i * CHUNK_FRAMES;
                let mut chunk = self.slots[i % SLOTS].write().unwrap_or_else(PoisonError::into_inner);
                let first_end = input.first_end + (at * DECIMATION) as u64;
                input.channelizer.run(first_end, CHUNK_FRAMES.min(input.frames - at), &mut chunk);
            }
            Task::Decode(g, i) => {
                let chunk = self.slots[i % SLOTS].read().unwrap_or_else(PoisonError::into_inner);
                lock(&self.groups[g]).decode(&chunk, &input.links);
            }
        }
    }
}

pub struct Receiver {
    shared: Arc<Shared>,
    helpers: Vec<JoinHandle<()>>,
    rfs: Vec<u8>,
    pub watch: Watch,
    bursts: Bursts,
    watched: HashMap<u32, LinkSpec>,
    catch_up_window: u64,
}

impl Drop for Receiver {
    fn drop(&mut self) {
        lock(&self.shared.progress).quit = true;
        self.shared.changed.notify_all();
        for h in self.helpers.drain(..) {
            let _ = h.join();
        }
    }
}

impl Receiver {
    pub fn new(center_mhz: i32, watch: Watch) -> Self {
        let bins = BINS as i32;
        let shapes = Arc::new(Shapes::new());
        let mut channels: Vec<Channel> = (0..bins)
            .filter_map(|k| {
                let offset_mhz = if k < bins / 2 { k } else { k - bins };
                let mhz = center_mhz + offset_mhz;
                let is_ble_channel = (FIRST_RF_MHZ..=LAST_RF_MHZ).contains(&mhz) && (mhz - FIRST_RF_MHZ) % RF_SPACING_MHZ == 0;
                (offset_mhz.abs() <= MAX_BIN_OFFSET_MHZ && is_ble_channel)
                    .then(|| Channel::new(((mhz - FIRST_RF_MHZ) / RF_SPACING_MHZ) as u8, k as usize / 2, shapes.clone()))
            })
            .collect();
        // Wi-Fi keeps neighbouring bins busy: deal channels out so each group spans the band.
        channels.sort_by_key(|c| (c.rf as usize % THREADS, c.rf));
        let rfs = channels.iter().map(|c| c.rf).collect();
        let mut groups = vec![];
        // Columns without a channel stay at power 1: with 0 their noise level would shrink to denormal numbers, which are very slow.
        let mut rows = [None; COLUMNS];
        while !channels.is_empty() {
            let column = groups.len() * GROUP;
            let rest = channels.split_off(HALF.div_ceil(THREADS).min(channels.len()));
            channels.iter().zip(&mut rows[column..]).for_each(|(c, row)| *row = Some(c.row));
            groups.push(Mutex::new(Group {
                gate: Gate::new(),
                column,
                channels,
                held: Box::new([[0; GROUP]; CHUNK_FRAMES]),
                out: vec![],
                bursts: vec![],
            }));
            channels = rest;
        }
        let watched = watch.read().unwrap_or_else(PoisonError::into_inner).clone();
        let progress = Progress {
            chunks: 0,
            next_fill: 0,
            filled: [false; SLOTS],
            decoded: vec![0; groups.len()],
            decoding: vec![false; groups.len()],
            waiting: 0,
            quit: false,
            failed: false,
        };
        let input = Input {
            channelizer: Channelizer::new((FIRST_RF_MHZ - center_mhz).rem_euclid(RF_SPACING_MHZ) as usize, rows),
            first_end: 0,
            frames: 0,
            links: Links::new(watched.clone(), watch.clone()),
        };
        let shared = Arc::new(Shared {
            progress: Mutex::new(progress),
            changed: Condvar::new(),
            input: RwLock::new(input),
            slots: std::array::from_fn(|_| RwLock::new(Box::new(Chunk::new()))),
            groups,
        });
        Receiver { shared, helpers: vec![], rfs, watch, bursts: Bursts::default(), watched, catch_up_window: CATCH_UP_WINDOW_SAMPLES }
    }

    pub fn rfs(&self) -> Vec<u8> {
        self.rfs.clone()
    }

    pub fn push(&mut self, pos: u64, iq: &[u8], out: &mut Vec<Packet>) {
        let frames = {
            let mut input = self.shared.input.write().unwrap_or_else(PoisonError::into_inner);
            if pos != input.channelizer.next_sample {
                input.channelizer.restart(pos);
                for g in &self.shared.groups {
                    lock(g).channels.iter_mut().for_each(Channel::reset);
                }
            }
            (input.first_end, input.frames) = input.channelizer.load(iq);
            {
                let known = self.watch.read().unwrap_or_else(PoisonError::into_inner);
                if *known != input.links.known {
                    input.links = Links::new(known.clone(), self.watch.clone());
                }
            }
            input.frames
        };
        {
            let mut p = lock(&self.shared.progress);
            p.chunks = frames.div_ceil(CHUNK_FRAMES);
            p.next_fill = 0;
            p.decoded.fill(0);
            // A helper that wakes up for a small push finds nothing to do, so leave it asleep.
            if frames >= PARALLEL_MIN_FRAMES && p.waiting > 0 {
                self.shared.changed.notify_all();
            }
        }
        if frames >= PARALLEL_MIN_FRAMES {
            while self.helpers.len() + 1 < THREADS {
                let shared = self.shared.clone();
                self.helpers.push(std::thread::spawn(move || shared.work(true)));
            }
        }
        self.shared.work(false);
        let (first_new, mut new_bursts) = (out.len(), vec![]);
        for g in &self.shared.groups {
            let mut g = lock(g);
            out.append(&mut g.out);
            new_bursts.append(&mut g.bursts);
        }
        out[first_new..].sort_by_key(|p| p.pos);
        new_bursts.sort_by_key(|b| b.pos);
        new_bursts.into_iter().for_each(|b| self.bursts.push(b));
        let next_sample = self.shared.input.read().unwrap_or_else(PoisonError::into_inner).channelizer.next_sample;
        self.catch_up(next_sample, out);
    }

    #[inline(never)]
    fn catch_up(&mut self, next_sample: u64, out: &mut Vec<Packet>) {
        let Receiver { watch, bursts, .. } = self;
        let horizon = next_sample.saturating_sub(self.catch_up_window);
        while bursts.ring.front().is_some_and(|b| b.pos < horizon) {
            bursts.pop_front();
        }
        let links = watch.read().unwrap_or_else(PoisonError::into_inner);
        if *links == self.watched {
            return;
        }
        self.watched = links.clone();
        let mut recovered = vec![];
        bursts.retain(|b| {
            if b.pos < horizon {
                return false;
            }
            let Some((sync, spec)) = b.watched(&links) else { return true };
            recovered.extend(b.decode(&sync, &spec));
            false
        });
        recovered.sort_by_key(|p| p.pos);
        out.extend(recovered);
    }
}

#[allow(clippy::too_many_arguments)]
pub fn synth(rf: u8, aa: u32, pdu: &[u8], init: u32, phy: u8, off_hz: f64, amp: f64, at: usize, out: &mut [f64]) {
    synth_link(rf, aa, pdu, &LinkSpec::ble(init), phy, off_hz, amp, at, out)
}

#[allow(clippy::too_many_arguments)]
pub fn synth_link(rf: u8, aa: u32, pdu: &[u8], spec: &LinkSpec, phy: u8, off_hz: f64, amp: f64, at: usize, out: &mut [f64]) {
    let mut whitener = spec.whitener(rf_to_channel(rf));
    let crc = crc(pdu, spec);
    let preamble = if aa & 1 != 0 { 0x55 } else { 0xaa };
    let mut bytes = vec![preamble; 1 + phy as usize];
    bytes.extend_from_slice(&aa.to_le_bytes());
    bytes.extend(pdu.iter().chain(&crc.to_le_bytes()[..spec.crc_len()]).map(|&b| whitener.byte(b)));
    let bits: Vec<f64> = bytes.iter().flat_map(|b| (0..8).map(move |k| if b >> k & 1 != 0 { 1.0 } else { -1.0 })).collect();
    let sps = (FS / 1e6) as usize / (1 + phy as usize);
    let sigma = 2f64.ln().sqrt() / (2.0 * PI * GAUSSIAN_BT) * sps as f64;
    let half = 2 * sps;
    let gaussian: Vec<f64> = (0..=2 * half).map(|i| (-((i as f64 - half as f64).powi(2)) / (2.0 * sigma * sigma)).exp()).collect();
    let gaussian_sum: f64 = gaussian.iter().sum();
    let nrz: Vec<f64> = bits.iter().flat_map(|&b| std::iter::repeat_n(b, sps)).collect();
    let deviation_hz = DEVIATION_1M_HZ * (1 + phy) as f64;
    let mut phase = 0.0f64;
    for n in 0..nrz.len() + 2 * half {
        let f = gaussian
            .iter()
            .enumerate()
            .filter_map(|(i, g)| (n + i).checked_sub(2 * half).and_then(|j| nrz.get(j)).map(|x| x * g))
            .sum::<f64>()
            / gaussian_sum;
        phase += 2.0 * PI * (deviation_hz * f + off_hz) / FS;
        let o = 2 * (at + n);
        if o + 1 < out.len() {
            out[o] += amp * phase.cos();
            out[o + 1] += amp * phase.sin();
        }
    }
}

pub fn quantise(x: &[f64], noise: f64) -> Vec<u8> {
    let mut xorshift = 0x1234_5678u32;
    x.iter()
        .map(|v| {
            xorshift ^= xorshift << 13;
            xorshift ^= xorshift >> 17;
            xorshift ^= xorshift << 5;
            let n = (xorshift as f64 / u32::MAX as f64 - 0.5) * 2.0 * noise;
            (v + n).round().clamp(-127.0, 127.0) as i8 as u8
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    const LOW_BOARD_CENTER_MHZ: i32 = 2421;
    const DATAGRAM_SAMPLES: usize = 672;

    fn adv_ind_with_name(name: &str) -> Vec<u8> {
        let mut p = vec![0x40, 0, 0x11, 0x22, 0x33, 0x44, 0x55, 0x66, 2, 1, 6, name.len() as u8 + 1, 9];
        p.extend_from_slice(name.as_bytes());
        p[1] = (p.len() - 2) as u8;
        p
    }

    fn push_in_datagrams(rx: &mut Receiver, iq: &[u8], out: &mut Vec<Packet>) {
        for (i, chunk) in iq.chunks(2 * DATAGRAM_SAMPLES).enumerate() {
            rx.push((i * DATAGRAM_SAMPLES) as u64, chunk, out);
        }
    }

    #[test]
    fn crc_matches_known_packet() {
        let c = crc24(&[0x01, 0x00], 0x55_5555);
        assert_eq!(crc24(&[0x01, 0x00], 0x55_5555), c);
        assert_ne!(crc24(&[0x01, 0x01], 0x55_5555), c);
    }

    #[test]
    fn decodes_1m_and_2m_across_the_band() {
        let watch = new_watch();
        let link_aa = 0x5065_1234;
        watch.write().unwrap().insert(link_aa, LinkSpec::ble(0x00ab_cdef));
        let mut x = vec![0.0; 2 * 400_000];
        let cases = [
            (0u8, PHY_1M, ADV_AA, ADV_CRC_INIT, adv_ind_with_name("Hello")),
            (12, PHY_1M, ADV_AA, ADV_CRC_INIT, adv_ind_with_name("Ch38")),
            (19, PHY_2M, link_aa, 0xab_cdef, vec![0x02, 4, 1, 2, 3, 4]),
            (5, PHY_2M, link_aa, 0xab_cdef, vec![0x0e, 0]),
        ];
        for (i, (rf, phy, aa, init, pdu)) in cases.iter().enumerate() {
            let off = (2402.0 + 2.0 * *rf as f64 - LOW_BOARD_CENTER_MHZ as f64) * 1e6 + 30e3;
            synth(*rf, *aa, pdu, *init, *phy, off, 40.0, 5_000 + i * 80_000, &mut x);
        }
        let iq = quantise(&x, 6.0);
        let mut rx = Receiver::new(LOW_BOARD_CENTER_MHZ, watch);
        assert_eq!(rx.rfs().len(), 20);
        let mut out = vec![];
        push_in_datagrams(&mut rx, &iq, &mut out);
        for (rf, phy, aa, _, pdu) in &cases {
            let p = out.iter().find(|p| p.rf == *rf).unwrap_or_else(|| panic!("no packet on rf {rf}: {out:?}"));
            assert_eq!((p.phy, p.aa), (*phy, *aa));
            assert_eq!(&p.air[AA_LEN..AA_LEN + pdu.len()], &pdu[..]);
            assert!((p.fo_khz - 30.0).abs() < 40.0, "fo {}", p.fo_khz);
        }
        assert_eq!(out.len(), cases.len(), "{out:?}");
    }

    #[test]
    fn decodes_back_to_back_packets_each_from_its_own_preamble() {
        let offs = [-150e3, -75e3, 0.0, 40e3, 100e3, 150e3];
        let n = 120;
        let mut x = vec![0.0; 2 * (n * 15_000 + 20_000)];
        for i in 0..n {
            let pdu = adv_ind_with_name(&format!("p{i}"));
            let (rf, phy, off) = ((i % 20) as u8, (i / 20 % 2) as u8, offs[i / 20 % 6]);
            let carrier_hz = (2402.0 + 2.0 * rf as f64 - LOW_BOARD_CENTER_MHZ as f64) * 1e6 + off;
            synth(rf, ADV_AA, &pdu, ADV_CRC_INIT, phy, carrier_hz, 100.0, 10_000 + i * 15_000, &mut x);
        }
        let iq = quantise(&x, 0.0);
        let mut rx = Receiver::new(LOW_BOARD_CENTER_MHZ, new_watch());
        let mut out = vec![];
        push_in_datagrams(&mut rx, &iq, &mut out);
        // Without noise, the receiver also hears faint copies on other channels. Their CRC fails, and the capture drops them.
        out.retain(|p| p.crc_ok);
        assert_eq!(out.len(), n);
        for (i, p) in out.iter().enumerate() {
            assert_eq!((p.rf, p.phy), ((i % 20) as u8, (i / 20 % 2) as u8));
            assert!((p.fo_khz as f64 - offs[i / 20 % 6] / 1e3).abs() < 40.0, "fo {} on packet {i}", p.fo_khz);
        }
    }

    #[test]
    fn decodes_weak_packets_with_a_carrier_offset() {
        let (n, spacing, settled) = (60, 15_000, 200_000);
        for phy in [PHY_1M, PHY_2M] {
            let mut x = vec![0.0; 2 * (settled + n * spacing + 20_000)];
            for i in 0..n {
                let (rf, off) = ((i % 20) as u8, [-120e3, 0.0, 120e3][i % 3]);
                let carrier_hz = (2402.0 + 2.0 * rf as f64 - LOW_BOARD_CENTER_MHZ as f64) * 1e6 + off;
                synth(
                    rf,
                    ADV_AA,
                    &adv_ind_with_name("weak"),
                    ADV_CRC_INIT,
                    phy,
                    carrier_hz,
                    [22.0, 26.0][usize::from(phy)],
                    settled + i * spacing,
                    &mut x,
                );
            }
            let mut out = vec![];
            push_in_datagrams(&mut Receiver::new(LOW_BOARD_CENTER_MHZ, new_watch()), &quantise(&x, 40.0), &mut out);
            let good = out.iter().filter(|p| p.crc_ok).count();
            assert!(good >= n * 9 / 10, "PHY {phy}: {good} of {n}");
        }
    }

    #[test]
    fn finds_the_closest_known_link() {
        let watch = new_watch();
        let known: HashMap<u32, LinkSpec> = [0x5065_1234u32, 0x5065_1237, 0xa1b2_c3d4].map(|aa| (aa, LinkSpec::ble(aa))).into();
        let links = Links::new(known, watch);
        let near = |bits| links.near(bits).map(|l| l.0);
        assert_eq!(near(0x5065_1237), Some(0x5065_1237));
        assert_eq!(near(0x5065_1234 ^ 0x8000_0000), Some(0x5065_1234));
        for (a, b) in (0..32).flat_map(|a| (0..32).map(move |b| (a, b))) {
            assert_eq!(near(0xa1b2_c3d4 ^ 1 << a ^ 1 << b), Some(0xa1b2_c3d4));
        }
        assert_eq!(near(0xa1b2_c3d4 ^ 0x0010_0401), None);
    }

    #[test]
    fn finds_the_closest_of_many_links() {
        let mut state = 1u32;
        let mut random = || {
            state = state.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
            state ^ state >> 15
        };
        let known: HashMap<_, _> = (0..3000).map(|_| (random(), LinkSpec::ble(0))).collect();
        let links = Links::new(known.clone(), new_watch());
        for aa in known.keys().copied().take(500).chain((0..500).map(|i| i * 8_589_934)) {
            let bits = aa ^ (1 << (random() % 32)) ^ (1 << (random() % 32));
            let closest = known.keys().map(|aa| (aa ^ bits).count_ones()).min().filter(|errors| *errors <= MAX_AA_ERRORS);
            assert_eq!(links.near(bits).map(|(aa, _)| (aa ^ bits).count_ones()), closest);
        }
    }

    #[test]
    fn learns_connect_ind() {
        let mut pdu = vec![PDU_TYPE_CONNECT_IND, CONNECT_IND_MIN_LEN];
        pdu.extend_from_slice(&[0; INIT_ADDR_LEN + ADV_ADDR_LEN]);
        pdu.extend_from_slice(&0x1122_3344u32.to_le_bytes());
        pdu.extend_from_slice(&[0x01, 0x02, 0x03]);
        pdu.resize(HEADER_LEN + usize::from(CONNECT_IND_MIN_LEN), 0);
        let watch = new_watch();
        let mut x = vec![0.0; 2 * 60_000];
        synth(0, ADV_AA, &pdu, ADV_CRC_INIT, PHY_1M, -19e6, 40.0, 1000, &mut x);
        let mut rx = Receiver::new(LOW_BOARD_CENTER_MHZ, watch.clone());
        let mut out = vec![];
        rx.push(0, &quantise(&x, 4.0), &mut out);
        assert_eq!(out.len(), 1);
        assert_eq!(watch.read().unwrap().get(&0x1122_3344), Some(&LinkSpec::ble(0x03_0201)));
    }

    fn decoded_on_link(spec: LinkSpec, tx_spec: LinkSpec, rf: u8, pdu: &[u8]) -> Vec<Packet> {
        let link_aa = 0x6b7d_9171;
        let watch = new_watch();
        watch.write().unwrap().insert(link_aa, spec);
        let mut x = vec![0.0; 2 * 60_000];
        let off = (2402.0 + 2.0 * rf as f64 - LOW_BOARD_CENTER_MHZ as f64) * 1e6 + 30e3;
        synth_link(rf, link_aa, pdu, &tx_spec, PHY_1M, off, 40.0, 5_000, &mut x);
        let mut rx = Receiver::new(LOW_BOARD_CENTER_MHZ, watch);
        let mut out = vec![];
        push_in_datagrams(&mut rx, &quantise(&x, 4.0), &mut out);
        out
    }

    #[test]
    fn decodes_links_with_own_whitening_and_crc() {
        let pdu = [0x02, 5, 9, 8, 7, 6, 5];
        let links = [
            LinkSpec { crc_init: 0xbeef, crc_poly: 0x1021, crc_bits: 16, whiten_seed: Some(0x2a) },
            LinkSpec { crc_init: 0x1234_5678, crc_poly: 0x04c1_1db7, crc_bits: 32, whiten_seed: Some(0x2a) },
            LinkSpec { crc_init: 0xa5, crc_poly: 0x07, crc_bits: 8, whiten_seed: Some(0) },
        ];
        for spec in links {
            spec.validate().unwrap();
            let out = decoded_on_link(spec, spec, 7, &pdu);
            assert_eq!(out.len(), 1, "{spec:?}: {out:?}");
            assert_eq!(&out[0].air[AA_LEN..AA_LEN + pdu.len()], &pdu[..]);
            assert_eq!(out[0].air.len(), AA_LEN + pdu.len() + spec.crc_len());
        }
    }

    #[test]
    fn wrong_whitening_fails_the_crc() {
        let spec = LinkSpec { crc_init: 0xbeef, crc_poly: 0x1021, crc_bits: 16, whiten_seed: Some(0x2a) };
        for wrong in [Some(0x2b), None] {
            let out = decoded_on_link(spec, LinkSpec { whiten_seed: wrong, ..spec }, 7, &[0x02, 5, 9, 8, 7, 6, 5]);
            assert!(out.iter().all(|p| !p.crc_ok), "{wrong:?}: {out:?}");
        }
    }

    #[test]
    fn keeps_packets_with_a_bad_crc_and_cut_packets() {
        let spec = LinkSpec::ble(0x00ab_cdef);
        let pdu = [0x02, 5, 9, 8, 7, 6, 5];
        // The length byte asks for 20 bytes, but the carrier ends after 5 and the CRC.
        let cut = [0x02, 20, 9, 8, 7, 6, 5];
        for watched_late in [false, true] {
            for (sent, tx_spec, crc_ok) in [(pdu, spec, true), (pdu, LinkSpec::ble(1), false), (cut, spec, false)] {
                let link_aa = 0x6b7d_9171;
                let mut x = vec![0.0; 2 * 60_000];
                synth_link(7, link_aa, &sent, &tx_spec, PHY_1M, -5e6 + 30e3, 40.0, 5_000, &mut x);
                let watch = new_watch();
                let mut rx = Receiver::new(LOW_BOARD_CENTER_MHZ, watch.clone());
                let mut out = vec![];
                if !watched_late {
                    watch.write().unwrap().insert(link_aa, spec);
                }
                let iq = quantise(&x, 4.0);
                push_in_datagrams(&mut rx, &iq, &mut out);
                if watched_late {
                    assert!(out.is_empty());
                    watch.write().unwrap().insert(link_aa, spec);
                    rx.push(iq.len() as u64 / 2, &[0; 2 * DATAGRAM_SAMPLES], &mut out);
                }
                assert_eq!(out.len(), 1, "{out:?}");
                assert_eq!(out[0].crc_ok, crc_ok);
                assert_eq!(&out[0].air[AA_LEN..AA_LEN + sent.len()], &sent[..]);
                // The carrier detector may let one byte of noise through.
                let extra = out[0].air.len() - (AA_LEN + sent.len() + spec.crc_len());
                assert!(extra <= usize::from(sent == cut), "{extra} bytes too many");
            }
        }
    }

    #[test]
    fn matches_javascript_crc_and_whitening() {
        let pdu = [0x02, 4, 0x11, 0x22, 0x33, 0x44];
        let spec = |crc_init, crc_poly, crc_bits| LinkSpec { crc_init, crc_poly, crc_bits, whiten_seed: None };
        assert_eq!(crc(&pdu, &spec(0xbeef, 0x1021, 16)), 0x8b91);
        assert_eq!(crc(&pdu, &spec(0x1234_5678, 0x04c1_1db7, 32)), 0x4be7_961f);
        assert_eq!(crc(&pdu, &spec(0xa5, 0x07, 8)), 0xd8);
        assert_eq!(crc24(&pdu, 0x55_5555), 0xa4_7bdf);
        let sequence = |mut w: Whitener| (0..8).map(|_| w.byte(0)).collect::<Vec<_>>();
        assert_eq!(sequence(Whitener(0x2a)), [0xfa, 0x2a, 0xb4, 0xe7, 0xd4, 0x0c, 0xb6, 0x2e]);
        assert_eq!(sequence(Whitener::new(17)), [0x19, 0x6c, 0x5d, 0x4c, 0x04, 0x92, 0xe5, 0x1d]);
    }

    #[test]
    fn validates_link_spec() {
        let ok = LinkSpec::ble(1);
        assert!(ok.validate().is_ok());
        assert!(LinkSpec { crc_bits: 12, ..ok }.validate().is_err());
        assert!(LinkSpec { crc_bits: 0, ..ok }.validate().is_err());
        assert!(LinkSpec { crc_bits: 40, ..ok }.validate().is_err());
        assert!(LinkSpec { crc_bits: 16, crc_poly: 0x1_0000, ..ok }.validate().is_err());
        assert!(LinkSpec { whiten_seed: Some(128), ..ok }.validate().is_err());
    }

    #[test]
    fn recovers_packets_sent_before_their_link_was_watched() {
        let link_aa = 0x6b7d_9171;
        let spec = LinkSpec { crc_init: 0xbeef, crc_poly: 0x1021, crc_bits: 16, whiten_seed: Some(0x2a) };
        let (link_rf, adv_rf, first, interval, count) = (7u8, 0u8, 5_000, 30_000, 12);
        let (added_after, window) = (9, 6 * interval + interval / 2);
        let carrier = |rf: u8| (2402.0 + 2.0 * rf as f64 - LOW_BOARD_CENTER_MHZ as f64) * 1e6 + 30e3;
        let mut x = vec![0.0; 2 * (first + count * interval + 20_000)];
        for i in 0..count {
            synth_link(
                link_rf,
                link_aa,
                &[0x02, 3, i as u8, 0x5a, 0xa5],
                &spec,
                PHY_1M,
                carrier(link_rf),
                40.0,
                first + i * interval,
                &mut x,
            );
            synth(
                adv_rf,
                ADV_AA,
                &adv_ind_with_name(&format!("a{i}")),
                ADV_CRC_INIT,
                PHY_1M,
                carrier(adv_rf),
                40.0,
                first + i * interval + interval / 2,
                &mut x,
            );
        }
        let iq = quantise(&x, 4.0);
        let link_packets =
            |out: &[Packet]| out.iter().filter(|p| p.aa == link_aa).map(|p| (p.air[AA_LEN + HEADER_LEN], p.pos)).collect::<Vec<_>>();

        let watch = new_watch();
        watch.write().unwrap().insert(link_aa, spec);
        let mut reference = vec![];
        push_in_datagrams(&mut Receiver::new(LOW_BOARD_CENTER_MHZ, watch), &iq, &mut reference);
        let reference = link_packets(&reference);
        assert_eq!(reference.iter().map(|p| p.0).collect::<Vec<_>>(), (0..count as u8).collect::<Vec<_>>());

        let watch = new_watch();
        let mut rx = Receiver::new(LOW_BOARD_CENTER_MHZ, watch.clone());
        rx.catch_up_window = window as u64;
        let add_at = first + added_after * interval;
        let mut out = vec![];
        let mut added_now = 0;
        for (i, chunk) in iq.chunks(2 * DATAGRAM_SAMPLES).enumerate() {
            let pos = (i * DATAGRAM_SAMPLES) as u64;
            if pos >= add_at as u64 && added_now == 0 {
                assert!(link_packets(&out).is_empty());
                watch.write().unwrap().insert(link_aa, spec);
                added_now = pos + chunk.len() as u64 / 2;
            }
            rx.push(pos, chunk, &mut out);
        }
        let horizon = added_now - window as u64;
        let expected: Vec<_> = reference.iter().copied().filter(|p| p.1 >= horizon).collect();
        assert!(expected.len() < reference.len() && expected.iter().filter(|p| p.1 < add_at as u64).count() > 1, "{expected:?}");
        // The catch-up times a packet by its sliced symbols, up to one channel sample beside the exact time.
        let caught = link_packets(&out);
        assert_eq!(caught.iter().map(|p| p.0).collect::<Vec<_>>(), expected.iter().map(|p| p.0).collect::<Vec<_>>());
        assert!(caught.iter().zip(&expected).all(|(a, b)| a.1.abs_diff(b.1) <= DECIMATION as u64), "{caught:?} {expected:?}");
        assert_eq!(out.iter().filter(|p| p.aa == ADV_AA).count(), count);
        assert!(rx.bursts.ring.iter().all(|b| b.watched(&watch.read().unwrap()).is_none()));
    }

    #[test]
    fn catches_up_when_a_watched_access_address_is_replaced() {
        let (link_aa, other_aa) = (0x6b7d_9171, 0x5065_4321);
        let spec = LinkSpec { crc_init: 0xbeef, crc_poly: 0x1021, crc_bits: 16, whiten_seed: Some(0x2a) };
        let (rf, first, interval, count) = (7u8, 5_000, 30_000, 4);
        let carrier = (2402.0 + 2.0 * rf as f64 - LOW_BOARD_CENTER_MHZ as f64) * 1e6 + 30e3;
        let mut x = vec![0.0; 2 * (first + count * interval + 20_000)];
        for i in 0..count {
            synth_link(rf, link_aa, &[0x02, 3, i as u8, 0x5a, 0xa5], &spec, PHY_1M, carrier, 40.0, first + i * interval, &mut x);
        }
        let iq = quantise(&x, 4.0);
        let watch = new_watch();
        watch.write().unwrap().insert(other_aa, spec);
        let mut rx = Receiver::new(LOW_BOARD_CENTER_MHZ, watch.clone());
        let mut out = vec![];
        push_in_datagrams(&mut rx, &iq, &mut out);
        assert!(out.iter().all(|p| p.aa != link_aa));
        {
            let mut links = watch.write().unwrap();
            links.remove(&other_aa);
            links.insert(link_aa, spec);
        }
        let next_sample = rx.shared.input.read().unwrap().channelizer.next_sample;
        rx.push(next_sample, &[], &mut out);
        assert_eq!(
            out.iter().filter(|p| p.aa == link_aa).map(|p| p.air[AA_LEN + HEADER_LEN]).collect::<Vec<_>>(),
            (0..count as u8).collect::<Vec<_>>()
        );
    }

    #[test]
    #[ignore]
    fn speed() {
        let seconds_of_input = 0.5;
        let iq = quantise(&vec![0.0; 2 * (FS * seconds_of_input) as usize], 20.0);
        let mut rx = Receiver::new(LOW_BOARD_CENTER_MHZ, new_watch());
        let t = std::time::Instant::now();
        let mut out = vec![];
        rx.push(0, &iq, &mut out);
        let s = t.elapsed().as_secs_f64();
        println!(
            "{:.1} MSa/s ({} false packets, {} stored bursts, {} bytes)",
            FS * seconds_of_input / 1e6 / s,
            out.len(),
            rx.bursts.ring.len(),
            rx.bursts.bytes
        );
    }

    // Replays raw ESR2 datagrams recorded from a board: OPENSNOUT_RAW=file OPENSNOUT_CENTER=2421 cargo test --release replay -- --ignored --nocapture
    // OPENSNOUT_BLOCK groups datagrams as live capture does (128); OPENSNOUT_WATCH follows links, as aa:crcinit in hex, comma separated.
    #[test]
    #[ignore]
    fn replay() {
        let Ok(path) = std::env::var("OPENSNOUT_RAW") else { return };
        let center = std::env::var("OPENSNOUT_CENTER").map_or(LOW_BOARD_CENTER_MHZ, |c| c.parse().unwrap());
        let block: usize = std::env::var("OPENSNOUT_BLOCK").map_or(1, |c| c.parse().unwrap());
        let raw = std::fs::read(path).unwrap();
        let watch = new_watch();
        for l in std::env::var("OPENSNOUT_WATCH").unwrap_or_default().split(',').filter(|l| !l.is_empty()) {
            let (aa, init) = l.split_once(':').unwrap();
            watch.write().unwrap().insert(u32::from_str_radix(aa, 16).unwrap(), LinkSpec::ble(u32::from_str_radix(init, 16).unwrap()));
        }
        let mut rx = Receiver::new(center, watch);
        let (mut out, mut samples) = (vec![], 0u64);
        let t = std::time::Instant::now();
        for ds in raw.chunks(1376 * block) {
            let pos = u64::from_le_bytes(ds[16..24].try_into().unwrap());
            let iq: Vec<u8> = ds.as_chunks::<1376>().0.iter().flat_map(|d| d[32..].iter().copied()).collect();
            rx.push(pos, &iq, &mut out);
            samples += iq.len() as u64 / 2;
        }
        let s = t.elapsed().as_secs_f64();
        let mut by: HashMap<(u32, u8), usize> = HashMap::new();
        out.iter().for_each(|p| *by.entry((p.aa, p.rf)).or_default() += 1);
        let mut by: Vec<_> = by.into_iter().collect();
        by.sort_by_key(|x| std::cmp::Reverse(x.1));
        println!(
            "{:.1} MSa/s, {} packets in {:.2} s of air, top (aa, rf): {:x?}",
            samples as f64 / 1e6 / s,
            out.len(),
            samples as f64 / FS,
            &by[..by.len().min(12)]
        );
    }
}
