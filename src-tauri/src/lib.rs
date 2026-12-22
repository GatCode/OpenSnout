pub mod board;
mod flash;
mod player;
pub mod sniff;
mod usb;

use player::{Cmd, Player};
use std::sync::{atomic::Ordering::Relaxed, Arc, Mutex, PoisonError};
use tauri::ipc::{InvokeBody, Request};
use tauri::{Emitter, Manager, State};
use tauri_plugin_dialog::DialogExt;

fn raw_body<'a>(request: &'a Request<'_>) -> Result<&'a [u8], String> {
    match request.body() {
        InvokeBody::Raw(data) => Ok(data),
        _ => Err("expected raw bytes".into()),
    }
}

#[tauri::command]
async fn save_file(app: tauri::AppHandle, request: Request<'_>) -> Result<Option<String>, String> {
    let data = raw_body(&request)?;
    let name = request
        .headers()
        .get("name")
        .and_then(|v| v.to_str().ok())
        .map(|v| percent_encoding::percent_decode_str(v).decode_utf8_lossy().into_owned())
        .unwrap_or_else(|| "export.wav".into());
    let Some(path) = app.dialog().file().set_file_name(&name).blocking_save_file() else {
        return Ok(None);
    };
    let path = path.into_path().map_err(|e| e.to_string())?;
    std::fs::write(&path, data).map_err(|e| e.to_string())?;
    Ok(Some(path.display().to_string()))
}

#[derive(Default)]
struct Opened(Mutex<(Vec<String>, std::collections::HashSet<String>)>);

fn queue_open(app: &tauri::AppHandle, paths: Vec<String>) {
    if paths.is_empty() {
        return;
    }
    app.state::<Opened>().0.lock().unwrap().0.extend(paths);
    let _ = app.emit("open-files", ());
}

#[tauri::command]
fn opened_files(o: State<'_, Opened>) -> Vec<String> {
    let mut g = o.0.lock().unwrap();
    let paths = std::mem::take(&mut g.0);
    g.1.extend(paths.iter().cloned());
    paths
}

#[tauri::command]
fn read_opened(o: State<'_, Opened>, path: String) -> Result<tauri::ipc::Response, String> {
    if !o.0.lock().unwrap().1.contains(&path) {
        return Err("only files opened from the system can be read".into());
    }
    std::fs::read(&path).map(tauri::ipc::Response::new).map_err(|e| e.to_string())
}

#[tauri::command]
async fn audio_devices() -> (Vec<String>, String) {
    player::devices()
}

#[tauri::command]
fn audio_load(p: State<'_, Player>, request: Request<'_>) -> Result<(), String> {
    let data = raw_body(&request)?;
    let rate = request.headers().get("rate").and_then(|v| v.to_str().ok()?.parse().ok()).ok_or("missing rate")?;
    let buf = data.as_chunks::<4>().0.iter().map(|b| f32::from_le_bytes([b[0], b[1], b[2], b[3]])).collect();
    p.send(Cmd::Load(Arc::new(buf), rate));
    Ok(())
}

#[tauri::command]
fn audio_play(p: State<'_, Player>, device: Option<String>, pos: f64) {
    p.info.set_position_seconds(pos);
    p.info.playing.store(true, Relaxed);
    p.send(Cmd::Play(device, pos));
}

#[tauri::command]
fn audio_seek(p: State<'_, Player>, pos: f64) {
    p.info.seek_running_stream(pos);
}

#[tauri::command]
fn audio_pause(p: State<'_, Player>) {
    p.info.playing.store(false, Relaxed);
    p.send(Cmd::Pause);
}

#[tauri::command]
fn audio_set(p: State<'_, Player>, gain: f32, highpass: bool) {
    p.send(Cmd::Set(gain, highpass));
}

#[tauri::command]
fn audio_state(p: State<'_, Player>) -> (f64, bool, String, String) {
    let i = &p.info;
    (i.position_seconds(), i.playing.load(Relaxed), i.device.lock().unwrap().clone(), i.error.lock().unwrap().clone())
}

#[derive(Default)]
struct Sniffer {
    capture: Mutex<Option<board::Capture>>,
    flash: flash::Progress,
}

#[tauri::command]
async fn serial_ports() -> Vec<(String, String)> {
    flash::ports()
}

#[tauri::command]
async fn flash_firmware(s: State<'_, Sniffer>, request: Request<'_>) -> Result<(), String> {
    let data = raw_body(&request)?;
    let h = |k| request.headers().get(k).and_then(|v| v.to_str().ok()).map(str::to_string).ok_or(format!("missing {k}"));
    let port = h("port")?;
    let list: Vec<(u32, usize)> = serde_json::from_str(&h("parts")?).map_err(|e| e.to_string())?;
    let mut parts = Vec::with_capacity(list.len());
    let mut at = 0usize;
    for (offset, len) in list {
        let end = at.checked_add(len).ok_or("part too large")?;
        parts.push((offset, data.get(at..end).ok_or("short body")?.to_vec()));
        at = end;
    }
    let p = s.flash.clone();
    tauri::async_runtime::spawn_blocking(move || flash::flash(&port, &parts, p)).await.map_err(|e| e.to_string())?
}

#[tauri::command]
fn flash_progress(s: State<'_, Sniffer>) -> (String, f32) {
    s.flash.lock().unwrap().clone()
}

/// Starts the version that an update has just installed.
#[tauri::command]
fn restart(app: tauri::AppHandle) {
    app.request_restart();
}

#[tauri::command]
async fn boards_find() -> Vec<serde_json::Value> {
    tauri::async_runtime::spawn_blocking(board::discover).await.unwrap_or_default()
}

#[tauri::command]
async fn board_status(addr: String) -> Result<serde_json::Value, String> {
    tauri::async_runtime::spawn_blocking(move || board::status(&addr)).await.map_err(|e| e.to_string())?
}

#[tauri::command]
async fn capture_start(s: State<'_, Sniffer>, boards: Vec<(String, i32)>) -> Result<(), String> {
    let old = s.capture.lock().unwrap().take();
    tauri::async_runtime::spawn_blocking(move || drop(old)).await.map_err(|e| e.to_string())?;
    let c = tauri::async_runtime::spawn_blocking(move || board::Capture::start(boards, sniff::new_watch()))
        .await
        .map_err(|e| e.to_string())??;
    *s.capture.lock().unwrap() = Some(c);
    Ok(())
}

#[tauri::command]
fn capture_poll(s: State<'_, Sniffer>) -> serde_json::Value {
    s.capture.lock().unwrap().as_ref().map_or(serde_json::json!(null), poll_json)
}

fn poll_json(c: &board::Capture) -> serde_json::Value {
    let mut sh = c.shared.lock().unwrap_or_else(PoisonError::into_inner);
    let boards: Vec<_> = sh.boards.iter().map(|b| serde_json::json!({"addr": b.addr, "center": b.center, "datagrams": b.datagrams, "lost": b.lost, "overruns": b.overruns, "packets": b.packets, "restarts": b.restarts, "error": b.error})).collect();
    serde_json::json!({"packets": std::mem::take(&mut sh.packets), "boards": boards})
}

fn json_u32(v: &serde_json::Value, key: &str) -> Result<Option<u32>, String> {
    match v.get(key) {
        None | Some(serde_json::Value::Null) => Ok(None),
        Some(n) => {
            n.as_u64().and_then(|n| u32::try_from(n).ok()).map(Some).ok_or_else(|| format!("{key} must be an unsigned 32-bit integer"))
        }
    }
}

fn link_from_json(v: &serde_json::Value) -> Result<(u32, sniff::LinkSpec), String> {
    let required = |key: &str| json_u32(v, key)?.ok_or_else(|| format!("{key} is required"));
    let defaults = sniff::LinkSpec::ble(required("crcInit")?);
    let crc_bits = match json_u32(v, "crcBits")? {
        Some(bits) => u8::try_from(bits).map_err(|_| format!("crcBits must be 8, 16, 24 or 32, got {bits}"))?,
        None => defaults.crc_bits,
    };
    let whiten_seed = match json_u32(v, "whitening")? {
        Some(seed) => Some(u8::try_from(seed).map_err(|_| format!("whitening must be at most 127, got {seed}"))?),
        None => None,
    };
    let spec = sniff::LinkSpec { crc_bits, crc_poly: json_u32(v, "crcPoly")?.unwrap_or(defaults.crc_poly), whiten_seed, ..defaults };
    spec.validate()?;
    Ok((required("aa")?, spec))
}

pub fn watch_links(watch: Option<&sniff::Watch>, list: &[serde_json::Value]) -> Result<(), String> {
    let links = list.iter().map(link_from_json).collect::<Result<Vec<_>, _>>()?;
    if let Some(watch) = watch {
        watch.write().unwrap_or_else(PoisonError::into_inner).extend(links);
    }
    Ok(())
}

#[tauri::command]
fn capture_watch(s: State<'_, Sniffer>, list: Vec<serde_json::Value>) -> Result<(), String> {
    watch_links(s.capture.lock().unwrap().as_ref().map(|c| &c.watch), &list)
}

#[tauri::command]
async fn capture_stop(s: State<'_, Sniffer>) -> Result<(), String> {
    let c = s.capture.lock().unwrap().take();
    if let Some(c) = c {
        tauri::async_runtime::spawn_blocking(move || drop(c)).await.map_err(|e| e.to_string())?;
    }
    Ok(())
}

fn capture_command(cap: &mut Option<board::Capture>, req: &serde_json::Value) -> Result<serde_json::Value, String> {
    let addr = || req["addr"].as_str().map(str::to_string).ok_or("addr is required");
    match req["cmd"].as_str().unwrap_or("") {
        "discover" => Ok(serde_json::json!(board::discover())),
        "status" => board::status(&addr()?),
        "start" => {
            drop(cap.take());
            let boards: Vec<(String, i32)> = serde_json::from_value(req["boards"].clone()).map_err(|e| format!("boards: {e}"))?;
            *cap = Some(board::Capture::start(boards, sniff::new_watch())?);
            Ok(serde_json::json!(null))
        }
        "poll" => Ok(cap.as_ref().map_or(serde_json::json!(null), poll_json)),
        "watch" => watch_links(cap.as_ref().map(|c| &c.watch), req["list"].as_array().map_or(&[][..], |v| v.as_slice()))
            .map(|_| serde_json::json!(null)),
        "stop" => {
            drop(cap.take());
            Ok(serde_json::json!(null))
        }
        other => Err(format!("unknown command {other:?}")),
    }
}

pub fn capture_server() {
    use std::io::{BufRead, Write};
    let mut cap = None;
    let mut out = std::io::stdout().lock();
    for line in std::io::stdin().lock().lines().map_while(Result::ok) {
        let req: serde_json::Value = serde_json::from_str(&line).unwrap_or_default();
        let reply = match capture_command(&mut cap, &req) {
            Ok(result) => serde_json::json!({"id": req["id"], "result": result}),
            Err(error) => serde_json::json!({"id": req["id"], "error": error}),
        };
        if writeln!(out, "{reply}").and_then(|_| out.flush()).is_err() {
            break;
        }
    }
}

/// Panics also go to ~/Library/Logs/OpenSnout.log: an app started from the Finder has no terminal for them.
/// The first PANICS_LOGGED are written, so a fault that repeats cannot fill the disk.
pub fn log_panics() {
    const PANICS_LOGGED: usize = 20;
    static LOGGED: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);
    let default = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        if LOGGED.fetch_add(1, Relaxed) >= PANICS_LOGGED {
            return;
        }
        default(info);
        let Some(home) = std::env::var_os("HOME") else { return };
        let path = std::path::Path::new(&home).join("Library/Logs/OpenSnout.log");
        if let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true).open(path) {
            let when = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_secs());
            let _ = std::io::Write::write_fmt(&mut f, format_args!("{when} {:?}: {info}\n", std::thread::current().name()));
        }
    }));
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let args: Vec<String> = std::env::args().skip(1).filter(|a| !a.starts_with('-')).collect();
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .manage(Opened::default())
        .setup(move |app| {
            queue_open(app.handle(), args.clone());
            Ok(())
        })
        .manage(Player::start())
        .manage(Sniffer::default())
        .invoke_handler(tauri::generate_handler![
            save_file,
            audio_devices,
            audio_load,
            audio_play,
            audio_seek,
            audio_pause,
            audio_set,
            audio_state,
            serial_ports,
            flash_firmware,
            flash_progress,
            restart,
            boards_find,
            board_status,
            capture_start,
            capture_poll,
            capture_watch,
            capture_stop,
            opened_files,
            read_opened
        ])
        .build(tauri::generate_context!())
        .expect("error while running OpenSnout")
        .run(|_app, _event| {
            #[cfg(target_os = "macos")]
            if let tauri::RunEvent::Opened { urls } = _event {
                queue_open(_app, urls.into_iter().filter_map(|u| u.to_file_path().ok()).map(|p| p.display().to_string()).collect());
            }
        });
}
