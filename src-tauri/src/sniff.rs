use rustfft::{num_complex::Complex32, Fft, FftPlanner};
use std::collections::{HashMap, VecDeque};
use std::f64::consts::PI;
use std::sync::{Arc, PoisonError, RwLock};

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
// One thread cannot keep up with 40 MSa/s once Wi-Fi keeps bins busy, so a large push is split across threads.
const THREADS: usize = 4;
const PARALLEL_MIN_FRAMES: usize = 1024;

const FIRST_RF_MHZ: i32 = 2402;
const LAST_RF_MHZ: i32 = 2480;
const RF_SPACING_MHZ: i32 = 2;
const MAX_BIN_OFFSET_MHZ: i32 = 19;

const TRIGGER_OVER_NOISE: f32 = 5.0;
const POWER_SMOOTHING: f32 = 0.25;
const NOISE_SMOOTHING: f32 = 1.0 / 4096.0;
const HOLD_SAMPLES_16_US: u16 = 64;
const MAX_BUSY_SAMPLES_4_MS: u32 = 16_000;

const STEP_HISTORY: usize = 4;
const SAMPLES_PER_SYMBOL_1M: u64 = 4;
const SAMPLES_PER_SYMBOL_2M: u64 = 2;
const PREAMBLE_BITS: usize = 8;
const AA_BITS: usize = 32;
const SYNC_SYMBOLS: usize = PREAMBLE_BITS + AA_BITS;
const SKIPPED_PREAMBLE_SYMBOLS: usize = 2;
const FIRST_CLEAN_PREAMBLE_STEP: u32 = u64::BITS - SYNC_SYMBOLS as u32 + SKIPPED_PREAMBLE_SYMBOLS as u32;
const SIX_BITS: u8 = 0x3f;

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

struct Burst {
    pos: u64,
    rf: u8,
    rssi_dbfs: f32,
    syncs: Vec<Sync>,
    soft: [Vec<i8>; 2],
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
        for &v in self.soft[usize::from(sync.phy)].iter().skip(sync.at + sps - 1).step_by(sps) {
            raw |= u8::from(f32::from(v) / SOFT_SCALE > sync.thresh) << bit;
            bit += 1;
            if bit < 8 {
                continue;
            }
            air.push(whitener.byte(raw));
            (raw, bit) = (0, 0);
            if air.len() == AA_LEN + HEADER_LEN {
                expected_len = AA_LEN + HEADER_LEN + usize::from(air[AA_LEN + 1]) + spec.crc_len();
            }
            if air.len() == expected_len {
                let crc_at = expected_len - spec.crc_len();
                let ok = crc(&air[AA_LEN..crc_at], spec) == le_value(&air[crc_at..]);
                return ok.then_some(Packet {
                    pos: sync.pos,
                    rf: self.rf,
                    aa: sync.aa,
                    phy: sync.phy,
                    air,
                    rssi_dbfs: self.rssi_dbfs,
                    fo_khz: sync.fo_khz,
                });
            }
        }
        None
    }
}

/// The watched links as one push started, read without the lock; new connections still go to the shared watch.
struct Links<'a> {
    known: &'a HashMap<u32, LinkSpec>,
    watch: &'a Watch,
}

struct Recorder {
    burst: Burst,
    power_sum: f32,
    on_air_samples: u32,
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

struct Channelizer {
    taps_reversed: Vec<f32>,
    tail_re: Vec<f32>,
    tail_im: Vec<f32>,
    next_sample: u64,
    fft: Arc<dyn Fft<f32>>,
    twiddles: Vec<Complex32>,
}

impl Channelizer {
    fn new() -> Self {
        Channelizer {
            taps_reversed: prototype_filter().into_iter().rev().collect(),
            tail_re: vec![0.0; PROTOTYPE_TAPS - 1],
            tail_im: vec![0.0; PROTOTYPE_TAPS - 1],
            next_sample: 0,
            fft: FftPlanner::new().plan_fft_inverse(BINS),
            twiddles: (0..BINS).map(|i| Complex32::from_polar(1.0, -2.0 * std::f32::consts::PI * i as f32 / BINS as f32)).collect(),
        }
    }

    /// Returns the sample index of each new frame's newest sample, and the frames' BINS bins each.
    fn push(&mut self, iq: &[u8]) -> (Vec<u64>, Vec<Complex32>) {
        let keep = PROTOTYPE_TAPS - 1;
        let (mut re, mut im) = (std::mem::take(&mut self.tail_re), std::mem::take(&mut self.tail_im));
        re.extend(iq.as_chunks::<2>().0.iter().map(|s| s[0] as i8 as f32));
        im.extend(iq.as_chunks::<2>().0.iter().map(|s| s[1] as i8 as f32));
        let first = self.next_sample;
        self.next_sample += (re.len() - keep) as u64;
        let d = DECIMATION as u64;
        let ends: Vec<u64> = (first + (d - 1 - first % d)..self.next_sample).step_by(DECIMATION).collect();
        let mut bins = vec![Complex32::default(); ends.len() * BINS];
        let run = |ends: &[u64], bins: &mut [Complex32]| {
            let mut scratch = vec![Complex32::default(); self.fft.get_inplace_scratch_len()];
            for (&end, bins) in ends.iter().zip(bins.as_chunks_mut::<BINS>().0.iter_mut()) {
                let at = (end - first) as usize;
                self.frame(&re[at..at + PROTOTYPE_TAPS], &im[at..at + PROTOTYPE_TAPS], end, bins, &mut scratch);
            }
        };
        if ends.len() < PARALLEL_MIN_FRAMES {
            run(&ends, &mut bins);
        } else {
            let per = ends.len().div_ceil(THREADS);
            let run = &run;
            std::thread::scope(|s| {
                for (ends, bins) in ends.chunks(per).zip(bins.chunks_mut(per * BINS)) {
                    s.spawn(move || run(ends, bins));
                }
            });
        }
        self.tail_re = re.split_off(re.len() - keep);
        self.tail_im = im.split_off(im.len() - keep);
        (ends, bins)
    }

    fn frame(&self, wr: &[f32], wi: &[f32], newest_sample: u64, bins: &mut [Complex32], scratch: &mut [Complex32]) {
        let mut ar = [0f32; BINS];
        let mut ai = [0f32; BINS];
        let branches =
            self.taps_reversed.as_chunks::<BINS>().0.iter().zip(wr.as_chunks::<BINS>().0.iter().zip(wi.as_chunks::<BINS>().0.iter()));
        for (taps, (re, im)) in branches {
            for (((acc_re, acc_im), &tap), (&x_re, &x_im)) in ar.iter_mut().zip(&mut ai).zip(taps).zip(re.iter().zip(im)) {
                *acc_re += tap * x_re;
                *acc_im += tap * x_im;
            }
        }
        for (r, bin) in bins.iter_mut().enumerate() {
            *bin = Complex32::new(ar[BINS - 1 - r], ai[BINS - 1 - r]);
        }
        self.fft.process_with_scratch(bins, scratch);
        let newest = (newest_sample % BINS as u64) as usize;
        for (k, bin) in bins.iter_mut().enumerate() {
            *bin *= self.twiddles[(k * newest) % BINS];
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

fn phase_step(a: Complex32, b: Complex32) -> f32 {
    (a.re * b.im - a.im * b.re) / ((a.norm_sqr() + b.norm_sqr()) * 0.5 + 1e-9)
}

struct Slicer {
    rising_steps: u64,
    last: f32,
    window: [f32; SYNC_SYMBOLS],
    head: usize,
}

impl Default for Slicer {
    fn default() -> Self {
        Slicer { rising_steps: 0, last: 0.0, window: [0.0; SYNC_SYMBOLS], head: 0 }
    }
}

impl Slicer {
    fn push(&mut self, v: f32) {
        self.rising_steps = (self.rising_steps >> 1) | (u64::from(v > self.last) << 63);
        self.last = v;
        self.window[self.head] = v;
        self.head = (self.head + 1) % SYNC_SYMBOLS;
    }

    fn symbol(&self, oldest_first: usize) -> f32 {
        self.window[(self.head + oldest_first) % SYNC_SYMBOLS]
    }

    fn preamble_steps_alternate(&self) -> bool {
        alternates((self.rising_steps >> FIRST_CLEAN_PREAMBLE_STEP) as u8 & SIX_BITS)
    }
}

struct Rx {
    phy: u8,
    phase: usize,
    thresh: f32,
    spec: LinkSpec,
    aa: u32,
    whitener: Whitener,
    bit_count: u32,
    byte: u8,
    bytes: Vec<u8>,
    expected_len: usize,
    pos: u64,
    power_sum: f32,
    fo_khz: f32,
}

struct Candidate {
    eye: f32,
    rx: Rx,
}

struct Channel {
    rf: u8,
    bin: usize,
    prev: Complex32,
    steps: [[f32; STEP_HISTORY]; 2],
    lowpass_in: [Complex32; 2],
    lowpass_out: Complex32,
    samples: u64,
    noise: f32,
    smoothed_power: f32,
    hold: u16,
    busy: u32,
    slicers_1m: [Slicer; 4],
    slicers_2m: [Slicer; 2],
    rx: Option<Rx>,
    candidate: Option<Candidate>,
    candidate_wait: u8,
    recorder: Option<Box<Recorder>>,
}

impl Channel {
    fn new(rf: u8, bin: usize) -> Self {
        Channel {
            rf,
            bin,
            prev: Complex32::default(),
            steps: [[0.0; STEP_HISTORY]; 2],
            lowpass_in: [Complex32::default(); 2],
            lowpass_out: Complex32::default(),
            samples: 0,
            noise: 1.0,
            smoothed_power: 0.0,
            hold: 0,
            busy: 0,
            slicers_1m: Default::default(),
            slicers_2m: Default::default(),
            rx: None,
            candidate: None,
            candidate_wait: 0,
            recorder: None,
        }
    }

    fn reset(&mut self) {
        self.slicers_1m = Default::default();
        self.slicers_2m = Default::default();
        self.rx = None;
        self.candidate = None;
        self.recorder = None;
    }

    fn sample(&mut self, y: Complex32, t0: u64, links: &Links, out: &mut Vec<Packet>, bursts: &mut Vec<Burst>) {
        let power = y.norm_sqr();
        self.smoothed_power += (power - self.smoothed_power) * POWER_SMOOTHING;
        let on_air = self.smoothed_power > TRIGGER_OVER_NOISE * self.noise;
        if on_air {
            self.hold = HOLD_SAMPLES_16_US;
        } else if self.hold > 0 {
            self.hold -= 1;
        } else {
            self.noise += (power - self.noise) * NOISE_SMOOTHING;
        }
        self.busy = if self.hold > 0 { self.busy + 1 } else { 0 };
        if self.busy > MAX_BUSY_SAMPLES_4_MS {
            self.noise = self.smoothed_power;
            self.busy = 0;
        }
        let active = self.hold > 0;
        self.samples += 1;
        let lowpassed = y + self.lowpass_in[0] * 2.0 + self.lowpass_in[1];
        let (prev, prev_lowpassed) = (self.prev, self.lowpass_out);
        self.prev = y;
        self.lowpass_in = [y, self.lowpass_in[0]];
        self.lowpass_out = lowpassed;
        if !active && self.rx.is_none() && self.candidate.is_none() && self.recorder.is_none() {
            return;
        }
        self.demodulate(y, prev, lowpassed, prev_lowpassed, power, on_air, t0, links, out, bursts);
    }

    #[allow(clippy::too_many_arguments)]
    #[inline(never)]
    fn demodulate(
        &mut self,
        y: Complex32,
        prev: Complex32,
        lowpassed: Complex32,
        prev_lowpassed: Complex32,
        power: f32,
        on_air: bool,
        t0: u64,
        links: &Links,
        out: &mut Vec<Packet>,
        bursts: &mut Vec<Burst>,
    ) {
        let active = self.hold > 0;
        if !active {
            if let Some(r) = self.recorder.take() {
                store(*r, links, out, bursts);
            }
            // The carrier is gone, but the length byte asked for more: a false start, such as a packet from the other board's half
            // folded into this channel. A real packet keeps its constant envelope to the last bit. Free the channel for the next one.
            self.rx = None;
            if self.candidate.is_none() {
                return;
            }
        }
        let [lowpassed_steps, raw_steps] = &mut self.steps;
        *raw_steps = [phase_step(prev, y), raw_steps[0], raw_steps[1], raw_steps[2]];
        *lowpassed_steps = [phase_step(prev_lowpassed, lowpassed), lowpassed_steps[0], lowpassed_steps[1], lowpassed_steps[2]];

        if self.rx.is_some() {
            self.receive(power, links, out);
            return;
        }
        self.record(power, on_air, links, out, bursts);
        if active {
            self.hunt(t0, links);
        }
        if self.candidate.is_some() {
            if self.candidate_wait == 0 {
                self.rx = self.candidate.take().map(|c| c.rx);
                self.recorder = None;
                self.slicers_1m = Default::default();
                self.slicers_2m = Default::default();
            } else {
                self.candidate_wait -= 1;
            }
        }
    }

    fn symbol_sum(&self, phy: u8) -> f32 {
        self.steps[usize::from(phy)][..samples_per_symbol(phy) as usize].iter().sum()
    }

    fn receive(&mut self, power: f32, links: &Links, out: &mut Vec<Packet>) {
        let Some(rx) = &mut self.rx else { return };
        let sps = samples_per_symbol(rx.phy);
        if self.samples % sps != rx.phase as u64 {
            return;
        }
        let v: f32 = self.steps[usize::from(rx.phy)][..sps as usize].iter().sum();
        rx.byte |= u8::from(v > rx.thresh) << rx.bit_count;
        rx.power_sum += power;
        rx.bit_count += 1;
        if rx.bit_count < 8 {
            return;
        }
        let b = rx.whitener.byte(rx.byte);
        rx.bytes.push(b);
        rx.bit_count = 0;
        rx.byte = 0;
        if rx.bytes.len() == AA_LEN + HEADER_LEN {
            rx.expected_len = AA_LEN + HEADER_LEN + usize::from(b) + rx.spec.crc_len();
        }
        if rx.bytes.len() == rx.expected_len {
            if let Some(rx) = self.rx.take() {
                self.finish(rx, links, out);
            }
        }
    }

    fn record(&mut self, power: f32, on_air: bool, links: &Links, out: &mut Vec<Packet>, bursts: &mut Vec<Burst>) {
        let Some(r) = &mut self.recorder else { return };
        for (phy, soft) in r.burst.soft.iter_mut().enumerate() {
            let v: f32 = self.steps[phy][..samples_per_symbol(phy as u8) as usize].iter().sum();
            soft.push((v * SOFT_SCALE).clamp(-SOFT_LIMIT, SOFT_LIMIT) as i8);
        }
        if on_air {
            r.power_sum += power;
            r.on_air_samples += 1;
        }
        if r.burst.soft[usize::from(PHY_1M)].len() >= RAW_BURST_SAMPLES {
            if let Some(r) = self.recorder.take() {
                store(*r, links, out, bursts);
            }
        }
    }

    fn hunt(&mut self, t0: u64, links: &Links) {
        for phy in [PHY_1M, PHY_2M] {
            let sps = samples_per_symbol(phy);
            let phase = (self.samples % sps) as usize;
            let v = self.symbol_sum(phy);
            let s = if phy == PHY_1M { &mut self.slicers_1m[phase] } else { &mut self.slicers_2m[phase] };
            s.push(v);
            if !s.preamble_steps_alternate() {
                continue;
            }
            let preamble_mean = (SKIPPED_PREAMBLE_SYMBOLS..PREAMBLE_BITS).map(|j| s.symbol(j)).sum::<f32>()
                / (PREAMBLE_BITS - SKIPPED_PREAMBLE_SYMBOLS) as f32;
            let bits = (0..SYNC_SYMBOLS).fold(0u64, |b, j| b | u64::from(s.symbol(j) > preamble_mean) << j);
            if !alternates(bits as u8 >> SKIPPED_PREAMBLE_SYMBOLS) {
                continue;
            }
            let aa = (bits >> PREAMBLE_BITS) as u32;
            let spec = links.known.get(&aa).copied();
            if spec.is_none() && self.recorder.as_ref().is_some_and(|r| r.burst.soft[usize::from(PHY_1M)].len() > SYNC_SEARCH_SAMPLES) {
                continue;
            }
            let (mut one, mut zero) = (0.0, 0.0);
            for j in 0..SYNC_SYMBOLS {
                if bits >> j & 1 != 0 {
                    one += s.symbol(j)
                } else {
                    zero += s.symbol(j)
                }
            }
            let ones = bits.count_ones() as f32;
            let (one, zero) = (one / ones, zero / (SYNC_SYMBOLS as f32 - ones));
            let eye = one - zero;
            let thresh = (one + zero) / 2.0;
            let sync_air_bits = preamble_air_bits(phy) + AA_BITS as u64;
            let fo_khz = thresh / sps as f32 * BIN_FS as f32 / (2.0 * std::f32::consts::PI) / 1e3;
            let pos = t0.saturating_sub(sync_air_bits * symbol_samples(phy));
            let Some(spec) = spec else {
                let rf = self.rf;
                let r = self.recorder.get_or_insert_with(|| {
                    Box::new(Recorder {
                        burst: Burst { pos, rf, rssi_dbfs: 0.0, syncs: vec![], soft: Default::default() },
                        power_sum: 0.0,
                        on_air_samples: 0,
                    })
                });
                r.burst.syncs.push(Sync { aa, phy, at: r.burst.soft[usize::from(phy)].len(), thresh, eye, pos, fo_khz });
                continue;
            };
            if self.candidate.as_ref().is_some_and(|c| c.eye >= eye) {
                continue;
            }
            if self.candidate.is_none() {
                self.candidate_wait = sps as u8 - 1;
            }
            let mut bytes = Vec::with_capacity(MAX_AIR_LEN);
            bytes.extend_from_slice(&aa.to_le_bytes());
            let rx = Rx {
                phy,
                phase,
                thresh,
                spec,
                aa,
                whitener: spec.whitener(rf_to_channel(self.rf)),
                bit_count: 0,
                byte: 0,
                bytes,
                expected_len: usize::MAX,
                pos,
                power_sum: 0.0,
                fo_khz,
            };
            self.candidate = Some(Candidate { eye, rx });
        }
    }

    fn finish(&self, rx: Rx, links: &Links, out: &mut Vec<Packet>) {
        let crc_at = rx.bytes.len() - rx.spec.crc_len();
        if crc(&rx.bytes[AA_LEN..crc_at], &rx.spec) != le_value(&rx.bytes[crc_at..]) {
            return;
        }
        if rx.aa == ADV_AA {
            follow_new_connection(&rx.bytes, links.watch);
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
        });
    }
}

fn store(r: Recorder, links: &Links, out: &mut Vec<Packet>, bursts: &mut Vec<Burst>) {
    let mut b = r.burst;
    b.rssi_dbfs = rssi_dbfs(r.power_sum, r.on_air_samples.max(1) as f32);
    let hit = b.watched(links.known);
    if let Some((sync, spec)) = hit {
        out.extend(b.decode(&sync, &spec));
        return;
    }
    b.syncs.shrink_to_fit();
    b.soft.iter_mut().for_each(Vec::shrink_to_fit);
    bursts.push(b);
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

pub struct Receiver {
    channelizer: Channelizer,
    channels: Vec<Channel>,
    pub watch: Watch,
    bursts: Bursts,
    watched: HashMap<u32, LinkSpec>,
    catch_up_window: u64,
}

impl Receiver {
    pub fn new(center_mhz: i32, watch: Watch) -> Self {
        let bins = BINS as i32;
        let mut channels: Vec<Channel> = (0..bins)
            .filter_map(|k| {
                let offset_mhz = if k < bins / 2 { k } else { k - bins };
                let mhz = center_mhz + offset_mhz;
                let is_ble_channel = (FIRST_RF_MHZ..=LAST_RF_MHZ).contains(&mhz) && (mhz - FIRST_RF_MHZ) % RF_SPACING_MHZ == 0;
                (offset_mhz.abs() <= MAX_BIN_OFFSET_MHZ && is_ble_channel)
                    .then(|| Channel::new(((mhz - FIRST_RF_MHZ) / RF_SPACING_MHZ) as u8, k as usize))
            })
            .collect();
        // Wi-Fi keeps neighbouring bins busy: deal channels out so each thread's chunk spans the band.
        let per = channels.len().div_ceil(THREADS);
        channels.sort_by_key(|c| (c.rf as usize % per, c.rf));
        let watched = watch.read().unwrap_or_else(PoisonError::into_inner).clone();
        Receiver {
            channelizer: Channelizer::new(),
            channels,
            watch,
            bursts: Bursts::default(),
            watched,
            catch_up_window: CATCH_UP_WINDOW_SAMPLES,
        }
    }

    pub fn rfs(&self) -> Vec<u8> {
        self.channels.iter().map(|c| c.rf).collect()
    }

    pub fn push(&mut self, pos: u64, iq: &[u8], out: &mut Vec<Packet>) {
        if pos != self.channelizer.next_sample {
            self.channelizer.next_sample = pos;
            self.channelizer.tail_re.fill(0.0);
            self.channelizer.tail_im.fill(0.0);
            for c in &mut self.channels {
                c.reset();
            }
        }
        let (ends, frames) = self.channelizer.push(iq);
        let known = self.watch.read().unwrap_or_else(PoisonError::into_inner).clone();
        let links = Links { known: &known, watch: &self.watch };
        let run = |channels: &mut [Channel]| {
            let (mut out, mut bursts) = (vec![], vec![]);
            for (bins, &t0) in frames.as_chunks::<BINS>().0.iter().zip(&ends) {
                for c in channels.iter_mut() {
                    c.sample(bins[c.bin], t0, &links, &mut out, &mut bursts);
                }
            }
            (out, bursts)
        };
        let results = if ends.len() < PARALLEL_MIN_FRAMES {
            vec![run(&mut self.channels)]
        } else {
            let per = self.channels.len().div_ceil(THREADS).max(1);
            let run = &run;
            std::thread::scope(|s| {
                let handles: Vec<_> = self.channels.chunks_mut(per).map(|c| s.spawn(move || run(c))).collect();
                handles.into_iter().map(|h| h.join().unwrap()).collect()
            })
        };
        let (first_new, mut new_bursts) = (out.len(), vec![]);
        for (packets, bursts) in results {
            out.extend(packets);
            new_bursts.extend(bursts);
        }
        out[first_new..].sort_by_key(|p| p.pos);
        new_bursts.sort_by_key(|b| b.pos);
        new_bursts.into_iter().for_each(|b| self.bursts.push(b));
        self.catch_up(out);
    }

    #[inline(never)]
    fn catch_up(&mut self, out: &mut Vec<Packet>) {
        let Receiver { channelizer, watch, bursts, .. } = self;
        let horizon = channelizer.next_sample.saturating_sub(self.catch_up_window);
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
        assert_eq!(out.len(), n);
        for (i, p) in out.iter().enumerate() {
            assert_eq!((p.rf, p.phy), ((i % 20) as u8, (i / 20 % 2) as u8));
            assert!((p.fo_khz as f64 - offs[i / 20 % 6] / 1e3).abs() < 40.0, "fo {} on packet {i}", p.fo_khz);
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
    fn rejects_wrong_whitening() {
        let spec = LinkSpec { crc_init: 0xbeef, crc_poly: 0x1021, crc_bits: 16, whiten_seed: Some(0x2a) };
        for wrong in [Some(0x2b), None] {
            let out = decoded_on_link(spec, LinkSpec { whiten_seed: wrong, ..spec }, 7, &[0x02, 5, 9, 8, 7, 6, 5]);
            assert!(out.is_empty(), "{wrong:?}: {out:?}");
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
        assert_eq!(link_packets(&out), expected);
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
        rx.push(rx.channelizer.next_sample, &[], &mut out);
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
