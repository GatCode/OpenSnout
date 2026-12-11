use opensnout_lib::sniff::{quantise, synth, ADV_AA, ADV_CRC_INIT, FS};
use serde_json::{json, Value};
use std::io::{Read, Write};
use std::net::{SocketAddr, TcpListener, UdpSocket};
use std::sync::atomic::{AtomicBool, Ordering::Relaxed};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

const DEFAULT_PORT: u16 = 8081;
const DEFAULT_FREQ_HZ: u64 = 2_442_000_000;
const SAMPLE_RATE: u32 = 40_000_000;
const PROTOCOL_VERSION: u16 = 2;
const SAMPLE_BITS: u16 = 8;
const DATAGRAM_MAGIC: &[u8; 4] = b"ESR2";
const HEADER_LEN: usize = 32;
const SAMPLES_PER_DATAGRAM: usize = 672;
const PAYLOAD_LEN: usize = 2 * SAMPLES_PER_DATAGRAM;
const LOOP_DATAGRAMS: usize = 5952;
const SAMPLES_PER_US: f64 = 40.0;
const MAX_SLEEP_LAG_S: f64 = 0.002;
const ADV_RFS: [u8; 3] = [0, 12, 39];
const MAX_BIN_OFFSET_HZ: f64 = 19e6;

struct State {
    freq: u64,
    epoch: u32,
    sending: Option<Arc<AtomicBool>>,
}

fn main() {
    let port: u16 = std::env::args().nth(1).and_then(|p| p.parse().ok()).unwrap_or(DEFAULT_PORT);
    let listener = TcpListener::bind(("127.0.0.1", port)).expect("bind");
    println!("fake board on 127.0.0.1:{port}");
    let st = Arc::new(Mutex::new(State { freq: DEFAULT_FREQ_HZ, epoch: 0, sending: None }));
    for mut c in listener.incoming().flatten() {
        let Ok(peer) = c.peer_addr() else { continue };
        let mut r = vec![];
        let mut b = [0u8; 4096];
        let body = loop {
            let n = c.read(&mut b).unwrap_or(0);
            r.extend_from_slice(&b[..n]);
            if let Some(e) = r.windows(4).position(|w| w == b"\r\n\r\n") {
                let head = String::from_utf8_lossy(&r[..e]).to_ascii_lowercase();
                let len: usize =
                    head.lines().find_map(|l| l.strip_prefix("content-length:")).and_then(|v| v.trim().parse().ok()).unwrap_or(0);
                let body_start = e + 4;
                if let Some(body) = r.get(body_start..body_start.saturating_add(len)) {
                    break body.to_vec();
                }
            }
            if n == 0 {
                break vec![];
            }
        };
        let req: Value = serde_json::from_slice(&body).unwrap_or(json!({}));
        let mut s = st.lock().unwrap();
        match req["op"].as_str() {
            Some("configure") => {
                if let Some(f) = req["frequency"].as_u64() {
                    s.freq = f;
                }
                s.epoch = s.epoch.wrapping_add(1);
            }
            Some("start") => {
                let stop = Arc::new(AtomicBool::new(false));
                if let Some(old) = s.sending.replace(stop.clone()) {
                    old.store(true, Relaxed);
                }
                let stream_port = req["port"].as_u64().and_then(|p| u16::try_from(p).ok()).unwrap_or(0);
                let to = SocketAddr::new(peer.ip(), stream_port);
                let (f, ep) = (s.freq, s.epoch);
                std::thread::spawn(move || send(to, f, ep, &stop));
            }
            Some("stop") => {
                if let Some(old) = s.sending.take() {
                    old.store(true, Relaxed);
                }
            }
            _ => {}
        }
        let reply = json!({"protocol": 2, "transport": if s.sending.is_some() { "ethernet" } else { "idle" }, "frequency": s.freq, "rate": SAMPLE_RATE,
            "gain": 40, "agc": 1, "gain_max": 60, "epoch": s.epoch, "ethernet_mbps": 1000, "ip": "127.0.0.1", "fake": true})
        .to_string();
        let _ = write!(c, "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{reply}", reply.len());
    }
}

fn send(to: SocketAddr, freq: u64, epoch: u32, stop: &AtomicBool) {
    let center = (freq / 1_000_000) as i32;
    let n = SAMPLES_PER_DATAGRAM * LOOP_DATAGRAMS;
    let mut x = vec![0.0; 2 * n];
    for (k, rf) in ADV_RFS.into_iter().enumerate() {
        let off = (2402 + 2 * rf as i32 - center) as f64 * 1e6;
        if off.abs() > MAX_BIN_OFFSET_HZ {
            continue;
        }
        let name = format!("Fake board {center}");
        let mut pdu = vec![0x40, 0, 0x01, 0xbe, 0xef, 0x00, 0x5e, 0xc0, 2, 1, 6, name.len() as u8 + 1, 9];
        pdu.extend_from_slice(name.as_bytes());
        pdu[1] = (pdu.len() - 2) as u8;
        synth(rf, ADV_AA, &pdu, ADV_CRC_INIT, 0, off + 20e3, 30.0, 40_000 + k * 40_000, &mut x);
    }
    let iq = quantise(&x, 8.0);
    let sock = match UdpSocket::bind("0.0.0.0:0") {
        Ok(sock) => sock,
        Err(e) => {
            eprintln!("cannot open UDP socket: {e}");
            return;
        }
    };
    let t0 = Instant::now();
    let mut pos = 0u64;
    let mut pkt = vec![0u8; HEADER_LEN + PAYLOAD_LEN];
    pkt[..4].copy_from_slice(DATAGRAM_MAGIC);
    pkt[4..6].copy_from_slice(&PROTOCOL_VERSION.to_le_bytes());
    pkt[6..8].copy_from_slice(&SAMPLE_BITS.to_le_bytes());
    pkt[8..12].copy_from_slice(&epoch.to_le_bytes());
    pkt[12..16].copy_from_slice(&SAMPLE_RATE.to_le_bytes());
    while !stop.load(Relaxed) {
        let o = (pos as usize % n) * 2;
        pkt[16..24].copy_from_slice(&pos.to_le_bytes());
        pkt[24..32].copy_from_slice(&((pos as f64 / SAMPLES_PER_US) as u64).to_le_bytes());
        pkt[HEADER_LEN..].copy_from_slice(&iq[o..o + PAYLOAD_LEN]);
        let _ = sock.send_to(&pkt, to);
        pos += SAMPLES_PER_DATAGRAM as u64;
        let ahead = pos as f64 / FS - t0.elapsed().as_secs_f64();
        if ahead > MAX_SLEEP_LAG_S {
            std::thread::sleep(Duration::from_secs_f64(ahead));
        }
    }
}
