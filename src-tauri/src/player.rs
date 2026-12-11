use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering::Relaxed};
use std::sync::{mpsc, Arc, Mutex};
use std::time::{Duration, Instant};

const NO_SEEK: u64 = u64::MAX;
const DEFAULT_RATE: u32 = 48_000;
const HIGHPASS_HZ: f32 = 30.0;
const COMMAND_POLL: Duration = Duration::from_millis(250);
const DEVICE_RESCAN: Duration = Duration::from_secs(1);

pub enum Cmd {
    Load(Arc<Vec<f32>>, u32),
    Play(Option<String>, f64),
    Pause,
    Set(f32, bool),
}

#[derive(Default)]
pub struct Info {
    position_bits: AtomicU64,
    pending_seek_bits: AtomicU64,
    pub playing: AtomicBool,
    pub device: Mutex<String>,
    pub error: Mutex<String>,
}

impl Info {
    pub fn position_seconds(&self) -> f64 {
        f64::from_bits(self.position_bits.load(Relaxed))
    }

    pub fn set_position_seconds(&self, seconds: f64) {
        self.position_bits.store(seconds.to_bits(), Relaxed);
    }

    pub fn seek_running_stream(&self, seconds: f64) {
        self.set_position_seconds(seconds);
        self.pending_seek_bits.store(seconds.to_bits(), Relaxed);
    }

    fn clear_pending_seek(&self) {
        self.pending_seek_bits.store(NO_SEEK, Relaxed);
    }

    fn take_pending_seek(&self) -> Option<f64> {
        let bits = self.pending_seek_bits.swap(NO_SEEK, Relaxed);
        (bits != NO_SEEK).then_some(f64::from_bits(bits))
    }
}

pub struct Player {
    tx: Mutex<mpsc::Sender<Cmd>>,
    pub info: Arc<Info>,
}

impl Player {
    pub fn start() -> Player {
        let (tx, rx) = mpsc::channel();
        let info = Arc::new(Info::default());
        let thread_info = info.clone();
        std::thread::spawn(move || run(rx, thread_info));
        Player { tx: Mutex::new(tx), info }
    }

    pub fn send(&self, c: Cmd) {
        let _ = self.tx.lock().unwrap().send(c);
    }
}

pub fn devices() -> (Vec<String>, String) {
    let host = cpal::default_host();
    let default = host.default_output_device().and_then(|d| d.name().ok()).unwrap_or_default();
    let names = host.output_devices().map(|it| it.filter_map(|d| d.name().ok()).collect()).unwrap_or_default();
    (names, default)
}

fn wanted_or_default_device(want: Option<&str>) -> Option<cpal::Device> {
    let host = cpal::default_host();
    if let Some(w) = want {
        if let Some(d) = host.output_devices().ok()?.find(|d| d.name().ok().as_deref() == Some(w)) {
            return Some(d);
        }
    }
    host.default_output_device()
}

struct Live {
    _stream: cpal::Stream,
    name: String,
    failed: Arc<AtomicBool>,
    ended: Arc<AtomicBool>,
}

struct Mix {
    buf: Arc<Vec<f32>>,
    rate: u32,
    gain_bits: Arc<AtomicU32>,
    highpass: Arc<AtomicBool>,
}

fn open(m: &Mix, want: Option<&str>, info: &Arc<Info>) -> Result<Live, String> {
    let dev = wanted_or_default_device(want).ok_or("no output device")?;
    let name = dev.name().unwrap_or_default();
    let cfg = dev.default_output_config().map_err(|e| e.to_string())?;
    if cfg.sample_format() != cpal::SampleFormat::F32 {
        return Err(format!("{name}: unsupported sample format {:?}", cfg.sample_format()));
    }
    let channels = cfg.channels() as usize;
    let device_rate = cfg.sample_rate().0 as f64;
    let (buf, buffer_rate) = (m.buf.clone(), m.rate as f64);
    let (gain_bits, highpass, stream_info) = (m.gain_bits.clone(), m.highpass.clone(), info.clone());
    let (failed, ended) = (Arc::new(AtomicBool::new(false)), Arc::new(AtomicBool::new(false)));
    let (stream_failed, stream_ended) = (failed.clone(), ended.clone());
    let frames = buf.len() / 2;
    let step = buffer_rate / device_rate;
    info.clear_pending_seek();
    let mut frame_pos = info.position_seconds() * buffer_rate;
    let rc = 1.0 / (2.0 * std::f32::consts::PI * HIGHPASS_HZ);
    let alpha = rc / (rc + 1.0 / device_rate as f32);
    let (mut prev_in, mut prev_out) = ([0f32; 2], [0f32; 2]);
    let stream = dev
        .build_output_stream(
            &cfg.into(),
            move |out: &mut [f32], _| {
                if let Some(seconds) = stream_info.take_pending_seek() {
                    frame_pos = seconds * buffer_rate;
                    stream_ended.store(false, Relaxed);
                }
                let gain = f32::from_bits(gain_bits.load(Relaxed));
                let highpass_on = highpass.load(Relaxed);
                for frame in out.chunks_mut(channels) {
                    let i = frame_pos as usize;
                    let (mut l, mut r) = if i + 1 < frames {
                        let f = (frame_pos - i as f64) as f32;
                        frame_pos += step;
                        (buf[2 * i] * (1.0 - f) + buf[2 * i + 2] * f, buf[2 * i + 1] * (1.0 - f) + buf[2 * i + 3] * f)
                    } else {
                        stream_ended.store(true, Relaxed);
                        (0.0, 0.0)
                    };
                    if highpass_on {
                        let yl = alpha * (prev_out[0] + l - prev_in[0]);
                        let yr = alpha * (prev_out[1] + r - prev_in[1]);
                        prev_in = [l, r];
                        prev_out = [yl, yr];
                        (l, r) = (yl, yr);
                    }
                    l *= gain;
                    r *= gain;
                    if channels == 1 {
                        frame[0] = (l + r) / 2.0;
                    } else {
                        frame[0] = l;
                        frame[1] = r;
                        frame[2..].fill(0.0);
                    }
                }
                stream_info.set_position_seconds(frame_pos / buffer_rate);
            },
            move |_| stream_failed.store(true, Relaxed),
            None,
        )
        .map_err(|e| format!("{name}: {e}"))?;
    stream.play().map_err(|e| format!("{name}: {e}"))?;
    *info.device.lock().unwrap() = name.clone();
    Ok(Live { _stream: stream, name, failed, ended })
}

fn run(rx: mpsc::Receiver<Cmd>, info: Arc<Info>) {
    let mut m = Mix {
        buf: Arc::new(Vec::new()),
        rate: DEFAULT_RATE,
        gain_bits: Arc::new(AtomicU32::new(1f32.to_bits())),
        highpass: Arc::new(AtomicBool::new(true)),
    };
    let mut want: Option<String> = None;
    let mut live: Option<Live> = None;
    let mut scanned = Instant::now();
    let restart = |m: &Mix, want: Option<&str>, live: &mut Option<Live>| {
        *live = None;
        match open(m, want, &info) {
            Ok(l) => {
                *live = Some(l);
                info.playing.store(true, Relaxed);
                info.error.lock().unwrap().clear();
            }
            Err(e) => {
                info.playing.store(false, Relaxed);
                *info.error.lock().unwrap() = e;
            }
        }
    };
    loop {
        match rx.recv_timeout(COMMAND_POLL) {
            Ok(Cmd::Load(buf, rate)) => {
                m.buf = buf;
                m.rate = rate;
                if live.is_some() {
                    restart(&m, want.as_deref(), &mut live);
                }
            }
            Ok(Cmd::Play(device, seconds)) => {
                want = device;
                info.set_position_seconds(seconds);
                restart(&m, want.as_deref(), &mut live);
            }
            Ok(Cmd::Pause) => live = None,
            Ok(Cmd::Set(gain, highpass)) => {
                m.gain_bits.store(gain.to_bits(), Relaxed);
                m.highpass.store(highpass, Relaxed);
            }
            Err(mpsc::RecvTimeoutError::Timeout) => {}
            Err(mpsc::RecvTimeoutError::Disconnected) => return,
        }
        let Some(l) = &live else { continue };
        if l.ended.load(Relaxed) {
            live = None;
            info.playing.store(false, Relaxed);
            info.set_position_seconds(0.0);
            continue;
        }
        let failed = l.failed.load(Relaxed);
        if failed || scanned.elapsed() > DEVICE_RESCAN {
            scanned = Instant::now();
            let current = wanted_or_default_device(want.as_deref()).and_then(|d| d.name().ok());
            if failed || current.as_deref() != Some(l.name.as_str()) {
                restart(&m, want.as_deref(), &mut live);
            }
        }
    }
}
