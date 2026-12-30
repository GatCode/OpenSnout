use crate::sniff::{LinkSpec, Packet, Receiver, Watch, ADV_AA, FS};
use serde_json::{json, Value};
use std::collections::{HashMap, VecDeque};
use std::fmt::Write as _;
use std::io::{Read, Write};
use std::net::{IpAddr, Ipv4Addr, SocketAddr, TcpStream, ToSocketAddrs, UdpSocket};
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
// Blocks waiting for the DSP: 448 blocks hold about 1 s, up to 80 MB per board. This rides out moments when other programs need
// the CPU. Keep it below MAX_LAG_PS, so that the other board is still waited for.
const QUEUE_BLOCKS: usize = 448;
const HTTP_PORT: u16 = 80;
/// The port the board sends its samples from
const STREAM_PORT: u16 = 54609;
const KNOCK_INTERVAL: Duration = Duration::from_secs(5);
const IO_TIMEOUT: Duration = Duration::from_secs(5);
const CONTROL_TIMEOUT: Duration = Duration::from_secs(2);
const STATUS_TIMEOUT: Duration = Duration::from_millis(800);
const PROBE_TIMEOUT: Duration = Duration::from_millis(400);
const REPLY_TIMEOUT: Duration = Duration::from_secs(1);
const FIRST_SAMPLES_TIMEOUT: Duration = Duration::from_secs(3);
const STOP_ATTEMPTS: usize = 3;
const UDP_POLL_TIMEOUT: Duration = Duration::from_millis(200);
const SCAN_WORKERS: usize = 128;
const RECEIVE_BUFFER_SIZES_MB: [usize; 4] = [32, 16, 8, 4];
const NOT_A_RECEIVER: &str = "not an esp-sdr streaming receiver";

fn sock_addr(addr: &str) -> Result<SocketAddr, String> {
    let host = if addr.contains(':') { addr.to_string() } else { format!("{addr}:{HTTP_PORT}") };
    host.to_socket_addrs().map_err(|e| e.to_string())?.next().ok_or_else(|| "no such address".to_string())
}

pub fn request(addr: &str, body: &Value, timeout: Duration) -> Result<Value, String> {
    exchange(addr, body, timeout, IO_TIMEOUT)
}

fn exchange(addr: &str, body: &Value, timeout: Duration, reply_timeout: Duration) -> Result<Value, String> {
    let sa = sock_addr(addr)?;
    let mut s = TcpStream::connect_timeout(&sa, timeout).map_err(|e| e.to_string())?;
    s.set_read_timeout(Some(reply_timeout)).ok();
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
    if let IpAddr::V4(ip) = sock_addr(addr)?.ip() {
        v["usb2"] = json!(crate::usb::is_usb2(ip));
    }
    Ok(v)
}

/// Tries again, because a board left streaming floods the link and starves the next request.
fn stop_board(addr: &str) {
    for _ in 0..STOP_ATTEMPTS {
        if exchange(addr, &json!({"op": "stop"}), CONTROL_TIMEOUT, REPLY_TIMEOUT).is_ok() {
            return;
        }
    }
}

/// Firewalls let samples in as answers once this computer has sent something to where they come from.
/// The board ignores it, but may report the port as closed: see ConnectionReset in `receive`.
fn knock(addr: &str, sock: &UdpSocket) {
    if let Ok(mut board) = sock_addr(addr) {
        board.set_port(STREAM_PORT);
        sock.send_to(&[0], board).ok();
    }
}

/// The reply to "start" shares the link with the full sample stream and can get lost, so arriving samples count as an answer too.
fn start_board(addr: &str, sock: &UdpSocket) -> Result<(), String> {
    let port = sock.local_addr().map_err(|e| e.to_string())?.port();
    knock(addr, sock);
    let Err(e) = exchange(addr, &json!({"op": "start", "port": port}), CONTROL_TIMEOUT, REPLY_TIMEOUT) else { return Ok(()) };
    let mut buf = [0u8; 2048];
    let deadline = Instant::now() + FIRST_SAMPLES_TIMEOUT;
    while Instant::now() < deadline {
        // Not peek: on Windows the answer to a knock would stay in front of the samples. One lost datagram of the stream does not matter.
        if sock.recv(&mut buf).is_ok_and(|n| parse_header(&buf[..n]).is_some()) {
            return Ok(());
        }
    }
    Err(format!("{addr} did not start streaming: {e}"))
}

fn interfaces() -> Vec<Ipv4Addr> {
    let all = if_addrs::get_if_addrs().unwrap_or_default();
    all.into_iter().filter_map(|i| if let IpAddr::V4(ip) = i.ip() { Some(ip) } else { None }).collect()
}

pub fn discover() -> Vec<Value> {
    let mut hosts = vec![];
    for ip in interfaces() {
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
    /// How far each board is decoded, in capture time
    decoded_ps: Vec<f64>,
    heard: VecDeque<Heard>,
    /// Packets with a bad CRC, and how far every board must be decoded before they are shown
    held: Vec<(Heard, f64, Value)>,
    /// When a good packet of each watched link was last heard, or the link was last asked for, in capture time
    alive_ps: HashMap<u32, f64>,
    links_checked_ps: f64,
}

#[derive(Clone, Copy)]
struct Heard {
    board: usize,
    t_ps: f64,
    rf: u8,
    aa: u32,
    rssi_dbfs: f32,
}

/// 40 MHz: a board samples 40 MHz, so a strong packet this far away folds into its half of the band, some 15 to 20 dB weaker.
const FOLD_RF_CHANNELS: u8 = 20;
/// The two boards time the same packet a few microseconds apart. One board times it the same on every channel.
const FOLD_TOLERANCE_PS: f64 = 50e6;
const SAME_BOARD_TOLERANCE_PS: f64 = 2e6;
/// Counted from when a packet was found, not from its own time: packets of a newly watched link are up to 2 s old. The other
/// board finds them, or the rest of a packet of up to 2.2 ms, within its next blocks.
const HOLD_PS: f64 = 5e9;
/// A board this far behind, such as one that stopped, is not waited for.
const MAX_LAG_PS: f64 = 1e12;
/// Covers the 2 s that the receivers catch up on, and the longest wait.
const HEARD_PS: f64 = 4e12;
/// A link this long without a good packet is no longer looked for. A connection ends after at most 32 s without one.
const SILENT_LINK_PS: f64 = 60e12;
const CHECK_LINKS_PS: f64 = 1e12;

impl Heard {
    /// A strong packet is also heard on other channels: folded by 40 MHz on the other board, or as a faint copy on the same board.
    /// The copy keeps the access address, but the packet was whitened for its own channel, so the CRC of the copy fails.
    fn is_ghost_of(&self, other: &Heard) -> bool {
        let apart_ps = (other.t_ps - self.t_ps).abs();
        let same_moment = if other.board == self.board {
            other.rf != self.rf && apart_ps < SAME_BOARD_TOLERANCE_PS
        } else {
            other.rf.abs_diff(self.rf) == FOLD_RF_CHANNELS && apart_ps < FOLD_TOLERANCE_PS
        };
        other.aa == self.aa && same_moment && other.rssi_dbfs > self.rssi_dbfs
    }
}

impl Shared {
    fn new(boards: Vec<BoardStats>) -> Self {
        Shared { decoded_ps: vec![f64::NEG_INFINITY; boards.len()], boards, ..Default::default() }
    }

    /// Takes the packets that board `i` found, now that it is decoded up to `decoded_ps`. Sample 0 was at `offset_ps`.
    fn add(&mut self, i: usize, offset_ps: f64, decoded_ps: f64, found: impl Iterator<Item = Packet>) {
        for p in found {
            let t_ps = offset_ps + p.pos as f64 * 1e12 / FS;
            let heard = Heard { board: i, t_ps, rf: p.rf, aa: p.aa, rssi_dbfs: p.rssi_dbfs };
            self.heard.push_back(heard);
            if p.crc_ok {
                self.alive_ps.insert(p.aa, decoded_ps);
                self.boards[i].packets += 1;
                self.packets.push(to_json(&p, t_ps, i));
            } else {
                self.held.push((heard, decoded_ps + HOLD_PS, to_json(&p, t_ps, i)));
            }
        }
        self.decoded_ps[i] = decoded_ps;
        let newest = self.decoded_ps.iter().copied().fold(f64::NEG_INFINITY, f64::max);
        let all_decoded = self.decoded_ps.iter().copied().fold(f64::INFINITY, f64::min).max(newest - MAX_LAG_PS);
        let (ready, held) = std::mem::take(&mut self.held).into_iter().partition(|(_, until_ps, _)| *until_ps < all_decoded);
        self.held = held;
        for (h, _, json) in ready {
            if !self.heard.iter().any(|other| h.is_ghost_of(other)) {
                self.boards[h.board].packets += 1;
                self.packets.push(json);
            }
        }
        while self.heard.front().is_some_and(|h| h.t_ps < newest - HEARD_PS) {
            self.heard.pop_front();
        }
    }

    /// Every link that is looked for costs time and lets noise pass as a packet, so a long capture must not keep the ended ones.
    fn forget_silent_links(&mut self, watch: &Watch) {
        let now = self.decoded_ps.iter().copied().fold(f64::NEG_INFINITY, f64::max);
        if now < self.links_checked_ps + CHECK_LINKS_PS {
            return;
        }
        self.links_checked_ps = now;
        let mut links = watch.write().unwrap_or_else(PoisonError::into_inner);
        let alive_ps = &mut self.alive_ps;
        links.retain(|aa, _| *aa == ADV_AA || now - *alive_ps.entry(*aa).or_insert(now) < SILENT_LINK_PS);
        alive_ps.retain(|aa, _| links.contains_key(aa));
    }
}

pub struct Capture {
    stop: Arc<AtomicBool>,
    pub shared: Arc<Mutex<Shared>>,
    pub watch: Watch,
    threads: Vec<JoinHandle<()>>,
}

impl Capture {
    /// Looks for these links until they have been silent for a while. Asking again keeps them longer.
    pub fn follow(&self, links: Vec<(u32, LinkSpec)>) {
        let mut shared = self.shared.lock().unwrap_or_else(PoisonError::into_inner);
        for (aa, _) in &links {
            shared.alive_ps.remove(aa);
        }
        self.watch.write().unwrap_or_else(PoisonError::into_inner).extend(links);
    }

    pub fn start(boards: Vec<(String, i32)>, watch: Watch) -> Result<Capture, String> {
        let stop = Arc::new(AtomicBool::new(false));
        let stats = boards.iter().map(|(a, c)| BoardStats { addr: a.clone(), center: *c, ..Default::default() }).collect();
        let shared = Arc::new(Mutex::new(Shared::new(stats)));
        let t0 = Instant::now();
        let mut capture = Capture { stop, shared, watch, threads: vec![] };
        // Fixed gain, not AGC: the AGC watches all 40 MHz and steps the gain when another packet starts, which breaks the packet on air.
        let gain =
            std::env::var("OPENSNOUT_GAIN").ok().and_then(|g| g.parse::<u32>().ok()).filter(|g| *g <= MAX_GAIN).unwrap_or(FIXED_GAIN);
        // Every board is set up before the first one streams: a stream fills the link the other requests may share.
        for (addr, _) in &boards {
            stop_board(addr);
        }
        for (addr, center) in &boards {
            request(
                addr,
                &json!({"op": "configure", "frequency": *center as u64 * 1_000_000, "rate": SAMPLE_RATE, "agc": 0, "gain": gain, "bandwidth": 0}),
                CONTROL_TIMEOUT,
            )
            .map_err(|e| format!("{addr} did not accept its settings: {e}"))?;
        }
        // All at once, so that no part of the band is missing at the start of the capture.
        let start = |i: usize, board| capture.start_streaming(i, board, t0);
        let started: Vec<_> = std::thread::scope(|scope| {
            let starts: Vec<_> = boards.iter().enumerate().map(|(i, board)| scope.spawn(move || start(i, board))).collect();
            starts.into_iter().map(|s| s.join().unwrap_or_else(|_| Err("A board did not start".into()))).collect()
        });
        let mut failed = None;
        for start in started {
            match start {
                Ok(threads) => capture.threads.extend(threads),
                Err(e) => failed = failed.or(Some(e)),
            }
        }
        // Dropping the capture stops the boards that did start.
        failed.map_or(Ok(capture), Err)
    }

    fn start_streaming(&self, i: usize, (addr, center): &(String, i32), t0: Instant) -> Result<[JoinHandle<()>; 2], String> {
        let sock = UdpSocket::bind("0.0.0.0:0").map_err(|e| e.to_string())?;
        enlarge_receive_buffer(&sock);
        sock.set_read_timeout(Some(UDP_POLL_TIMEOUT)).map_err(|e| e.to_string())?;
        if let Err(e) = start_board(addr, &sock) {
            stop_board(addr);
            return Err(e);
        }
        let (tx, rx) = sync_channel(QUEUE_BLOCKS);
        let (addr, center) = (addr.clone(), *center);
        let (stop, shared, watch) = (self.stop.clone(), self.shared.clone(), self.watch.clone());
        let decoder_shared = shared.clone();
        Ok([
            std::thread::spawn(move || receive(i, &addr, sock, t0, &stop, &shared, tx)),
            std::thread::spawn(move || decode(i, center, &decoder_shared, watch, rx)),
        ])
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
    let sock = socket2::SockRef::from(sock);
    for mb in RECEIVE_BUFFER_SIZES_MB {
        if sock.set_recv_buffer_size(mb << 20).is_ok() {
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
    let mut knocked = Instant::now();
    while !stop.load(Relaxed) {
        if knocked.elapsed() >= KNOCK_INTERVAL {
            knock(addr, &sock);
            knocked = Instant::now();
        }
        let n = match sock.recv(&mut buf) {
            Ok(n) => n,
            Err(e) if matches!(e.kind(), std::io::ErrorKind::WouldBlock | std::io::ErrorKind::TimedOut) => {
                if !send(&mut block, &clock) {
                    set_err(DECODER_STOPPED.into());
                    break;
                }
                continue;
            }
            // Windows reports the answer to a knock on the next receive.
            Err(e) if e.kind() == std::io::ErrorKind::ConnectionReset => continue,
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
    stop_board(addr);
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
        let decoded_ps = block.offset_ps + block.end() as f64 * 1e12 / FS;
        s.add(i, block.offset_ps, decoded_ps, found.drain(..));
        s.forget_silent_links(&watch);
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
    fn drops_ghosts_of_strong_packets() {
        let sample = |us: f64| (us * FS / 1e6) as u64;
        let packet =
            |us, rf, rssi_dbfs, crc_ok| Packet { pos: sample(us), rf, aa: 1, phy: 0, air: vec![rf], rssi_dbfs, fo_khz: 0.0, crc_ok };
        let mut s = Shared::new(vec![BoardStats::default(), BoardStats::default()]);
        let shown = |s: &Shared| s.packets.iter().map(|p| (p[0].as_f64().unwrap() / 1e6, p[1].as_u64().unwrap())).collect::<Vec<_>>();
        // The other board decodes first: its bad packets wait.
        let high = [packet(1005.0, 32, -21.0, false), packet(2000.0, 32, -21.0, false), packet(3000.0, 32, -21.0, false)];
        s.add(1, 0.0, 20e9, high.into_iter());
        assert!(shown(&s).is_empty());
        // Folded from a good and from a bad packet, and a faint copy on the same board (channel 16); one too far in time, and one that is louder than its counterpart.
        let low = [
            packet(1000.0, 12, -3.0, true),
            packet(1995.0, 12, -3.0, false),
            packet(2900.0, 12, -3.0, true),
            packet(3001.0, 12, -30.0, true),
            packet(1000.0, 16, -23.0, false),
        ];
        s.add(0, 0.0, 20e9, low.into_iter());
        assert_eq!(shown(&s).len(), 3);
        s.add(0, 0.0, 30e9, std::iter::empty());
        s.add(1, 0.0, 30e9, std::iter::empty());
        assert_eq!(shown(&s), [(1000.0, 12), (2900.0, 12), (3001.0, 12), (3000.0, 32), (1995.0, 12)]);
        assert_eq!((s.boards[0].packets, s.boards[1].packets), (4, 1));
        // A board that stopped does not hold the other one's packets back for good.
        s.add(1, 0.0, 40e9, [packet(35_000.0, 30, -21.0, false)].into_iter());
        assert_eq!(s.packets.len(), 5);
        s.add(1, 0.0, 2e12, std::iter::empty());
        assert_eq!(s.packets.len(), 6);
    }

    #[test]
    fn forgets_links_that_went_silent() {
        let watch = crate::sniff::new_watch();
        let mut s = Shared::new(vec![BoardStats::default(), BoardStats::default()]);
        let packet = |aa, crc_ok| Packet { pos: 0, rf: 0, aa, phy: 0, air: vec![0], rssi_dbfs: -20.0, fo_khz: 0.0, crc_ok };
        let known = |watch: &Watch| {
            let mut aas: Vec<_> = watch.read().unwrap().keys().copied().filter(|aa| *aa != ADV_AA).collect();
            aas.sort();
            aas
        };
        for aa in 1..=3 {
            watch.write().unwrap().insert(aa, LinkSpec::ble(0));
        }
        // Link 1 keeps sending, link 2 is only noise with a bad CRC, link 3 is silent.
        for second in 1..=100 {
            s.add(second % 2, 0.0, second as f64 * 1e12, [packet(1, true), packet(2, false)].into_iter());
            s.forget_silent_links(&watch);
            assert_eq!(known(&watch), if second <= 60 { vec![1, 2, 3] } else { vec![1] }, "after {second} s");
        }
        assert!(watch.read().unwrap().contains_key(&ADV_AA));
        assert_eq!(s.alive_ps.len(), 1);
    }

    /// A board that never answers "start", and streams only if told to. Returns its address and the operations it received.
    fn silent_board(streams: bool) -> (String, Arc<Mutex<Vec<String>>>) {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap().to_string();
        let ops = Arc::new(Mutex::new(vec![]));
        let log = ops.clone();
        std::thread::spawn(move || {
            let mut unanswered = vec![];
            for mut c in listener.incoming().flatten() {
                let (mut request, mut buf) = (vec![], [0u8; 1024]);
                let body = loop {
                    let n = c.read(&mut buf).unwrap();
                    request.extend_from_slice(&buf[..n]);
                    if let Some((_, body)) = http_body(&request) {
                        break serde_json::from_slice::<Value>(&body).unwrap();
                    }
                };
                log.lock().unwrap().push(body["op"].as_str().unwrap().to_string());
                if body["op"] != "start" {
                    write!(c, "HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\n{{}}").unwrap();
                    continue;
                }
                if streams {
                    let mut d = vec![0u8; DATAGRAM_HEADER_LEN + 2 * SAMPLES_PER_DATAGRAM as usize];
                    d[..4].copy_from_slice(DATAGRAM_MAGIC);
                    d[12..16].copy_from_slice(&SAMPLE_RATE.to_le_bytes());
                    let to = ("127.0.0.1", body["port"].as_u64().unwrap() as u16);
                    let sender = UdpSocket::bind("127.0.0.1:0").unwrap();
                    // The first one is taken as the answer to "start".
                    for _ in 0..2 {
                        sender.send_to(&d, to).unwrap();
                    }
                }
                unanswered.push(c);
            }
        });
        (addr, ops)
    }

    #[test]
    fn knocks_where_the_samples_come_from() {
        let board = UdpSocket::bind(("127.0.0.1", STREAM_PORT)).unwrap();
        board.set_read_timeout(Some(Duration::from_secs(2))).unwrap();
        let sock = UdpSocket::bind("0.0.0.0:0").unwrap();
        knock("127.0.0.1", &sock);
        let (_, from) = board.recv_from(&mut [0u8; 8]).unwrap();
        assert_eq!(from.port(), sock.local_addr().unwrap().port());
    }

    #[test]
    fn samples_count_as_the_answer_to_start() {
        let (a, b) = (silent_board(true), silent_board(true));
        let capture = Capture::start(vec![(a.0, 2421), (b.0, 2461)], crate::sniff::new_watch()).unwrap();
        std::thread::sleep(Duration::from_millis(500));
        assert!(capture.shared.lock().unwrap().boards.iter().all(|b| b.datagrams == 1));
        drop(capture);
        for ops in [a.1, b.1] {
            assert_eq!(*ops.lock().unwrap(), ["stop", "configure", "start", "stop"]);
        }
    }

    #[test]
    fn a_board_that_fails_to_start_is_stopped() {
        let (addr, ops) = silent_board(false);
        let e = Capture::start(vec![(addr.clone(), 2421)], crate::sniff::new_watch()).err().unwrap();
        assert!(e.starts_with(&format!("{addr} did not start streaming")), "{e}");
        assert_eq!(*ops.lock().unwrap(), ["stop", "configure", "start", "stop"]);
    }

    #[test]
    fn a_board_that_fails_to_start_stops_the_others() {
        let (good, bad) = (silent_board(true), silent_board(false));
        let e = Capture::start(vec![(good.0, 2421), (bad.0.clone(), 2461)], crate::sniff::new_watch()).err().unwrap();
        assert!(e.starts_with(&format!("{} did not start streaming", bad.0)), "{e}");
        for ops in [good.1, bad.1] {
            assert_eq!(*ops.lock().unwrap(), ["stop", "configure", "start", "stop"]);
        }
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
