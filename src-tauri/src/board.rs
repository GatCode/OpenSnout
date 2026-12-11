use crate::sniff::{Packet, Receiver, Watch, FS};
use serde_json::{json, Value};
use std::fmt::Write as _;
use std::io::{Read, Write};
use std::net::{Ipv4Addr, SocketAddr, TcpStream, ToSocketAddrs, UdpSocket};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering::Relaxed};
use std::sync::mpsc::{sync_channel, SyncSender, TrySendError};
use std::sync::{Arc, Mutex, PoisonError};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

const SAMPLE_RATE: u32 = 40_000_000;
const DATAGRAM_MAGIC: &[u8; 4] = b"ESR2";
const DATAGRAM_HEADER_LEN: usize = 32;
const SAMPLES_PER_DATAGRAM: u64 = 672;
// About 2 ms of samples per push: enough frames to split across threads, short enough for the socket buffer.
const BLOCK_DATAGRAMS: usize = 128;
// Blocks waiting for the DSP: 64 blocks hold about 140 ms.
const QUEUE_BLOCKS: usize = 64;
const HTTP_PORT: u16 = 80;
const IO_TIMEOUT: Duration = Duration::from_secs(5);
const CONTROL_TIMEOUT: Duration = Duration::from_secs(2);
const STATUS_TIMEOUT: Duration = Duration::from_millis(800);
const PROBE_TIMEOUT: Duration = Duration::from_millis(400);
const UDP_POLL_TIMEOUT: Duration = Duration::from_millis(200);
const SCAN_WORKERS: usize = 128;
const RECEIVE_BUFFER_SIZES_MB: [libc::c_int; 4] = [32, 16, 8, 4];
const NOT_A_RECEIVER: &str = "not an esp-sdr streaming receiver";

fn sock_addr(addr: &str) -> Result<SocketAddr, String> {
    let host = if addr.contains(':') { addr.to_string() } else { format!("{addr}:{HTTP_PORT}") };
    host.to_socket_addrs().map_err(|e| e.to_string())?.next().ok_or_else(|| "no such address".to_string())
}

pub fn request(addr: &str, body: &Value, timeout: Duration) -> Result<Value, String> {
    let sa = sock_addr(addr)?;
    let mut s = TcpStream::connect_timeout(&sa, timeout).map_err(|e| e.to_string())?;
    s.set_read_timeout(Some(IO_TIMEOUT)).ok();
    s.set_write_timeout(Some(IO_TIMEOUT)).ok();
    let b = body.to_string();
    write!(
        s,
        "POST /api/rx HTTP/1.1\r\nHost: {sa}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{b}",
        b.len()
    )
    .map_err(|e| e.to_string())?;
    let mut response = Vec::new();
    let mut buf = [0u8; 2048];
    loop {
        let n = s.read(&mut buf).map_err(|e| e.to_string())?;
        response.extend_from_slice(&buf[..n]);
        if let Some((code, body)) = http_body(&response) {
            let v: Value = serde_json::from_slice(&body).map_err(|_| NOT_A_RECEIVER.to_string())?;
            if code != 200 {
                return Err(v["error"].as_str().map(str::to_string).unwrap_or_else(|| format!("HTTP {code}")));
            }
            return Ok(v);
        }
        if n == 0 {
            return Err("connection closed".into());
        }
    }
}

fn http_body(response: &[u8]) -> Option<(u16, Vec<u8>)> {
    let end = response.windows(4).position(|w| w == b"\r\n\r\n")?;
    let head = String::from_utf8_lossy(&response[..end]).to_ascii_lowercase();
    let code = head.split_whitespace().nth(1).and_then(|c| c.parse().ok()).unwrap_or(0);
    let body = &response[end + 4..];
    if head.contains("transfer-encoding: chunked") {
        let mut out = Vec::new();
        let mut p = 0;
        loop {
            let line_end = body.get(p..)?.windows(2).position(|w| w == b"\r\n")? + p;
            let n = usize::from_str_radix(String::from_utf8_lossy(&body[p..line_end]).trim(), 16).ok()?;
            if n == 0 {
                return Some((code, out));
            }
            let data_start = line_end + 2;
            let data_end = data_start.checked_add(n)?;
            out.extend_from_slice(body.get(data_start..data_end)?);
            p = data_end + 2;
        }
    }
    let len = head.lines().find_map(|l| l.strip_prefix("content-length:")).and_then(|v| v.trim().parse::<usize>().ok())?;
    body.get(..len).map(|b| (code, b.to_vec()))
}

pub fn status(addr: &str) -> Result<Value, String> {
    let mut v = request(addr, &json!({"op": "status"}), STATUS_TIMEOUT)?;
    if v.get("transport").is_none() {
        return Err(NOT_A_RECEIVER.into());
    }
    v["addr"] = json!(addr);
    Ok(v)
}

fn interfaces() -> Vec<(Ipv4Addr, Ipv4Addr)> {
    let mut out = vec![];
    unsafe {
        let mut ifa: *mut libc::ifaddrs = std::ptr::null_mut();
        if libc::getifaddrs(&mut ifa) != 0 {
            return out;
        }
        let mut p = ifa;
        while !p.is_null() {
            let a = (*p).ifa_addr;
            let m = (*p).ifa_netmask;
            if !a.is_null() && !m.is_null() && (*a).sa_family as i32 == libc::AF_INET {
                let ip = Ipv4Addr::from(u32::from_be((*(a as *const libc::sockaddr_in)).sin_addr.s_addr));
                let mask = Ipv4Addr::from(u32::from_be((*(m as *const libc::sockaddr_in)).sin_addr.s_addr));
                out.push((ip, mask));
            }
            p = (*p).ifa_next;
        }
        libc::freeifaddrs(ifa);
    }
    out
}

pub fn discover() -> Vec<Value> {
    let mut hosts = vec![];
    for (ip, _) in interfaces() {
        if !ip.is_private() {
            continue;
        }
        let o = ip.octets();
        hosts.extend((1..255u8).map(|h| Ipv4Addr::new(o[0], o[1], o[2], h)).filter(|&h| h != ip));
    }
    let hosts = Arc::new(hosts);
    let next = Arc::new(AtomicUsize::new(0));
    let found = Arc::new(Mutex::new(vec![]));
    let workers: Vec<_> = (0..SCAN_WORKERS)
        .map(|_| {
            let (hosts, next, found) = (hosts.clone(), next.clone(), found.clone());
            std::thread::spawn(move || loop {
                let i = next.fetch_add(1, Relaxed);
                let Some(h) = hosts.get(i) else { break };
                if TcpStream::connect_timeout(&SocketAddr::from((*h, HTTP_PORT)), PROBE_TIMEOUT).is_ok() {
                    if let Ok(v) = status(&h.to_string()) {
                        found.lock().unwrap().push(v);
                    }
                }
            })
        })
        .collect();
    for w in workers {
        w.join().ok();
    }
    let mut v = std::mem::take(&mut *found.lock().unwrap());
    v.sort_by_key(|b| b["addr"].as_str().and_then(|a| a.parse::<Ipv4Addr>().ok()).map(u32::from));
    v
}

#[derive(Default)]
pub struct BoardStats {
    pub addr: String,
    pub center: i32,
    pub datagrams: u64,
    pub lost: u64,
    /// Datagrams dropped because the decoder fell behind
    pub overruns: u64,
    pub packets: u64,
    /// Times the decoder failed and started afresh
    pub restarts: u64,
    pub error: String,
}

#[derive(Default)]
pub struct Shared {
    pub packets: Vec<Value>,
    pub boards: Vec<BoardStats>,
}

pub struct Capture {
    stop: Arc<AtomicBool>,
    pub shared: Arc<Mutex<Shared>>,
    pub watch: Watch,
    threads: Vec<JoinHandle<()>>,
}

impl Capture {
    pub fn start(boards: Vec<(String, i32)>, watch: Watch) -> Result<Capture, String> {
        let stop = Arc::new(AtomicBool::new(false));
        let shared = Arc::new(Mutex::new(Shared {
            boards: boards.iter().map(|(a, c)| BoardStats { addr: a.clone(), center: *c, ..Default::default() }).collect(),
            ..Default::default()
        }));
        let t0 = Instant::now();
        let mut capture = Capture { stop, shared, watch, threads: vec![] };
        for (i, (addr, center)) in boards.into_iter().enumerate() {
            let sock = UdpSocket::bind("0.0.0.0:0").map_err(|e| e.to_string())?;
            enlarge_receive_buffer(&sock);
            sock.set_read_timeout(Some(UDP_POLL_TIMEOUT)).ok();
            let port = sock.local_addr().map_err(|e| e.to_string())?.port();
            request(&addr, &json!({"op": "stop"}), CONTROL_TIMEOUT).ok();
            // Fixed gain, not AGC: the AGC watches all 40 MHz and steps the gain when another packet starts, which breaks the packet on air.
            let gain =
                std::env::var("OPENSNOUT_GAIN").ok().and_then(|g| g.parse::<u32>().ok()).filter(|g| *g <= MAX_GAIN).unwrap_or(FIXED_GAIN);
            request(
                &addr,
                &json!({"op": "configure", "frequency": center as u64 * 1_000_000, "rate": SAMPLE_RATE, "agc": 0, "gain": gain, "bandwidth": 0}),
                CONTROL_TIMEOUT,
            )?;
            request(&addr, &json!({"op": "start", "port": port}), CONTROL_TIMEOUT)?;
            let (tx, rx) = sync_channel(QUEUE_BLOCKS);
            let (stop, shared, watch) = (capture.stop.clone(), capture.shared.clone(), capture.watch.clone());
            let decoder_shared = shared.clone();
            capture.threads.push(std::thread::spawn(move || receive(i, &addr, sock, t0, &stop, &shared, tx)));
            capture.threads.push(std::thread::spawn(move || decode(i, center, &decoder_shared, watch, rx)));
        }
        Ok(capture)
    }
}

impl Drop for Capture {
    fn drop(&mut self) {
        self.stop.store(true, Relaxed);
        for t in self.threads.drain(..) {
            t.join().ok();
        }
    }
}

fn enlarge_receive_buffer(sock: &UdpSocket) {
    use std::os::fd::AsRawFd;
    for mb in RECEIVE_BUFFER_SIZES_MB {
        let n: libc::c_int = mb << 20;
        let r = unsafe {
            libc::setsockopt(
                sock.as_raw_fd(),
                libc::SOL_SOCKET,
                libc::SO_RCVBUF,
                &n as *const _ as *const libc::c_void,
                std::mem::size_of_val(&n) as libc::socklen_t,
            )
        };
        if r == 0 {
            return;
        }
    }
}

struct DatagramHeader {
    epoch: u32,
    rate: u32,
    pos: u64,
}

fn parse_header(datagram: &[u8]) -> Option<DatagramHeader> {
    if datagram.len() < DATAGRAM_HEADER_LEN || !datagram.starts_with(DATAGRAM_MAGIC) {
        return None;
    }
    let u32_at = |o: usize| datagram[o..o + 4].try_into().ok().map(u32::from_le_bytes);
    let u64_at = |o: usize| datagram[o..o + 8].try_into().ok().map(u64::from_le_bytes);
    Some(DatagramHeader { epoch: u32_at(8)?, rate: u32_at(12)?, pos: u64_at(16)? })
}

/// Maps a board's sample position to the computer's clock. Each board runs on its own crystal and its datagrams reach the
/// computer after a varying delay, so one arrival time would put the two boards up to a millisecond apart. The earliest arrival
/// in a window is the delay floor: it is steady, and alike for both boards. Windows of about half a second follow the drift.
struct Clock {
    window_min: f64,
    previous_min: f64,
    in_window: usize,
}

const CLOCK_WINDOW_DATAGRAMS: usize = 30_000;

impl Clock {
    fn new() -> Self {
        Clock { window_min: f64::INFINITY, previous_min: f64::INFINITY, in_window: 0 }
    }

    /// One datagram whose last sample is `end_pos` arrived at `arrival_ps`.
    fn arrived(&mut self, arrival_ps: f64, end_pos: u64) {
        self.window_min = self.window_min.min(arrival_ps - end_pos as f64 * 1e12 / FS);
        self.in_window += 1;
        if self.in_window >= CLOCK_WINDOW_DATAGRAMS {
            self.previous_min = self.window_min;
            self.window_min = f64::INFINITY;
            self.in_window = 0;
        }
    }

    /// The computer time of sample 0 of this epoch.
    fn offset_ps(&self) -> f64 {
        self.window_min.min(self.previous_min)
    }
}

/// Gap-free run of samples handed to the receiver in one push, so it can spread the work over threads.
struct Block {
    epoch: u32,
    offset_ps: f64,
    pos: u64,
    iq: Vec<u8>,
    datagrams: u64,
    lost: u64,
}

impl Block {
    fn end(&self) -> u64 {
        self.pos + (self.iq.len() / 2) as u64
    }
}

/// Reads the board's datagrams into blocks. It runs apart from the DSP so the socket is drained while a block is decoded.
fn receive(i: usize, addr: &str, sock: UdpSocket, t0: Instant, stop: &AtomicBool, shared: &Mutex<Shared>, blocks: SyncSender<Block>) {
    let mut buf = [0u8; 2048];
    let mut expected_pos = 0u64;
    let new_block = |epoch| Block {
        epoch,
        offset_ps: 0.0,
        pos: 0,
        iq: Vec::with_capacity(BLOCK_DATAGRAMS * 2 * SAMPLES_PER_DATAGRAM as usize),
        datagrams: 0,
        lost: 0,
    };
    let mut block: Option<Block> = None;
    let mut clock = Clock::new();
    let set_err = |e: String| shared.lock().unwrap_or_else(PoisonError::into_inner).boards[i].error = e;
    // false once the decode thread is gone, so the board shows an error instead of a stream nothing reads
    let send = |block: &mut Option<Block>, clock: &Clock| {
        let Some(mut b) = block.take_if(|b| b.datagrams > 0) else { return true };
        b.offset_ps = clock.offset_ps();
        let next = new_block(b.epoch);
        match blocks.try_send(b) {
            // The DSP is behind: drop the block rather than stall the socket, and count it as lost.
            Err(TrySendError::Full(b)) => {
                let mut s = shared.lock().unwrap_or_else(PoisonError::into_inner);
                s.boards[i].lost += b.lost;
                s.boards[i].overruns += b.datagrams;
            }
            Err(TrySendError::Disconnected(_)) => return false,
            Ok(()) => {}
        }
        *block = Some(next);
        true
    };
    while !stop.load(Relaxed) {
        let n = match sock.recv(&mut buf) {
            Ok(n) => n,
            Err(e) if matches!(e.kind(), std::io::ErrorKind::WouldBlock | std::io::ErrorKind::TimedOut) => {
                if !send(&mut block, &clock) {
                    set_err(DECODER_STOPPED.into());
                    break;
                }
                continue;
            }
            Err(e) => {
                set_err(e.to_string());
                break;
            }
        };
        let arrival_ps = t0.elapsed().as_secs_f64() * 1e12;
        let datagram = &buf[..n];
        let Some(header) = parse_header(datagram) else { continue };
        if header.rate != SAMPLE_RATE {
            set_err(format!("streams {} MSa/s, expected {}", header.rate / 1_000_000, SAMPLE_RATE / 1_000_000));
            continue;
        }
        if block.as_ref().is_none_or(|b| b.epoch != header.epoch) {
            if !send(&mut block, &clock) {
                set_err(DECODER_STOPPED.into());
                break;
            }
            block = Some(new_block(header.epoch));
            clock = Clock::new();
            expected_pos = header.pos;
        }
        if block.as_ref().is_some_and(|b| b.datagrams > 0 && header.pos != b.end()) && !send(&mut block, &clock) {
            set_err(DECODER_STOPPED.into());
            break;
        }
        let Some(b) = block.as_mut() else { break };
        let samples = &datagram[DATAGRAM_HEADER_LEN..];
        if b.datagrams == 0 {
            b.pos = header.pos;
        }
        b.lost += header.pos.saturating_sub(expected_pos) / SAMPLES_PER_DATAGRAM;
        b.datagrams += 1;
        b.iq.extend_from_slice(samples);
        expected_pos = header.pos + (samples.len() / 2) as u64;
        clock.arrived(arrival_ps, expected_pos);
        if b.datagrams as usize >= BLOCK_DATAGRAMS && !send(&mut block, &clock) {
            set_err(DECODER_STOPPED.into());
            break;
        }
    }
    request(addr, &json!({"op": "stop"}), CONTROL_TIMEOUT).ok();
}

/// Receiver gain in the board's steps (0 to gain_max 71); OPENSNOUT_GAIN overrides it.
const FIXED_GAIN: u32 = 50;
const MAX_GAIN: u32 = 71;

const DECODER_STOPPED: &str = "decoder stopped";

/// Decodes the blocks until the receive thread stops.
fn decode(i: usize, center: i32, shared: &Mutex<Shared>, watch: Watch, blocks: std::sync::mpsc::Receiver<Block>) {
    let mut rx = Receiver::new(center, watch.clone());
    let mut epoch = None;
    let mut found = vec![];
    for block in blocks {
        // A bug in the DSP must not end the capture: the panic hook logs it, the receiver starts afresh and the capture goes on.
        let pushed = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            if epoch != Some(block.epoch) {
                epoch = Some(block.epoch);
                rx = Receiver::new(center, watch.clone());
            }
            rx.push(block.pos, &block.iq, &mut found)
        }));
        let mut s = shared.lock().unwrap_or_else(PoisonError::into_inner);
        if pushed.is_err() {
            rx = Receiver::new(center, watch.clone());
            found.clear();
            s.boards[i].restarts += 1;
        }
        let b = &mut s.boards[i];
        b.datagrams += block.datagrams;
        b.lost += block.lost;
        b.packets += found.len() as u64;
        for p in found.drain(..) {
            let t_ps = block.offset_ps + p.pos as f64 * 1e12 / FS;
            s.packets.push(to_json(&p, t_ps, i));
        }
    }
}

fn to_json(p: &Packet, t_ps: f64, board: usize) -> Value {
    let hex = p.air.iter().fold(String::with_capacity(2 * p.air.len()), |mut s, b| {
        let _ = write!(s, "{b:02x}");
        s
    });
    json!([t_ps.round(), p.rf, p.aa, p.phy, (p.rssi_dbfs * 10.0).round() / 10.0, p.fo_khz.round(), hex, board])
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn clock_takes_the_delay_floor() {
        let mut c = Clock::new();
        // A datagram every 16.8 µs; it arrives 300 µs after its last sample plus up to 2 ms of jitter, and a stall of 5 ms in the middle.
        let (per, floor_ps) = (SAMPLES_PER_DATAGRAM, 300e6);
        for k in 1..=3 * CLOCK_WINDOW_DATAGRAMS as u64 {
            let end = k * per;
            let jitter = ((k * 2_654_435_761) % 2000) as f64 * 1e6;
            let stall = if (40_000..40_300).contains(&k) { 5e9 } else { 0.0 };
            c.arrived(1e12 + end as f64 * 1e12 / FS + floor_ps + jitter + stall, end);
        }
        assert!((c.offset_ps() - (1e12 + floor_ps)).abs() < 1e6, "offset {} µs from the floor", (c.offset_ps() - 1e12 - floor_ps) / 1e6);
    }

    #[test]
    fn parses_http() {
        let r = b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 11\r\n\r\n{\"a\":true}\n";
        assert_eq!(http_body(r).unwrap(), (200, b"{\"a\":true}\n".to_vec()));
        let c = b"HTTP/1.1 400 Bad\r\nTransfer-Encoding: chunked\r\n\r\n4\r\n{\"e\"\r\n3\r\n:1}\r\n0\r\n\r\n";
        assert_eq!(http_body(c).unwrap(), (400, b"{\"e\":1}".to_vec()));
        assert!(http_body(b"HTTP/1.1 200 OK\r\nContent-Length: 5\r\n\r\n{}").is_none());
    }
}
