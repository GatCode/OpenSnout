use espflash::connection::{Connection, ResetAfterOperation, ResetBeforeOperation};
use espflash::flasher::Flasher;
use espflash::image_format::Segment;
use espflash::target::{Chip, ProgressCallbacks};
use serialport::{SerialPortType, UsbPortInfo};
use std::sync::{Arc, Mutex};

const CONNECT_BAUD: u32 = 115_200;
const FLASH_BAUD: u32 = 460_800;
const MACOS_DUPLICATE_PORT_PREFIX: &str = "/dev/tty.";

/// Silicon Labs, which makes the board's USB serial chip: such ports come first in the list.
const BOARD_UART_VID: u16 = 0x10c4;

/// The chip's own USB Serial/JTAG port. Restarting over its RTS line leaves the ESP32-S31 stuck, the watchdog works.
const USB_JTAG_PID: u16 = 0x1001;

pub fn ports() -> Vec<(String, String)> {
    let mut v: Vec<_> = serialport::available_ports()
        .unwrap_or_default()
        .into_iter()
        .filter(|p| !p.port_name.starts_with(MACOS_DUPLICATE_PORT_PREFIX))
        .filter_map(|p| match p.port_type {
            SerialPortType::UsbPort(u) => {
                let what = [u.manufacturer, u.product].into_iter().flatten().collect::<Vec<_>>().join(" ");
                Some((
                    u.vid != BOARD_UART_VID,
                    p.port_name,
                    if what.is_empty() { format!("USB {:04x}:{:04x}", u.vid, u.pid) } else { what },
                ))
            }
            _ => None,
        })
        .collect();
    v.sort();
    v.into_iter().map(|(_, port, what)| (port, what)).collect()
}

pub type Progress = Arc<Mutex<(String, f32)>>;

struct Report {
    progress: Progress,
    part: usize,
    parts: usize,
    total: usize,
}

impl ProgressCallbacks for Report {
    fn init(&mut self, _addr: u32, total: usize) {
        self.part += 1;
        self.total = total.max(1);
        *self.progress.lock().unwrap() = (format!("Writing part {} of {}", self.part, self.parts), 0.0);
    }
    fn update(&mut self, current: usize) {
        self.progress.lock().unwrap().1 = current as f32 / self.total as f32;
    }
    fn verifying(&mut self) {
        *self.progress.lock().unwrap() = (format!("Checking part {} of {}", self.part, self.parts), 1.0);
    }
    fn finish(&mut self, _skipped: bool) {}
}

pub fn flash(port: &str, parts: &[(u32, Vec<u8>)], progress: Progress) -> Result<(), String> {
    *progress.lock().unwrap() = ("Connecting".into(), 0.0);
    let info = serialport::available_ports()
        .unwrap_or_default()
        .into_iter()
        .find(|x| x.port_name == port)
        .ok_or_else(|| format!("{port} is gone. Is the cable still in?"))?;
    let usb = match info.port_type {
        SerialPortType::UsbPort(u) => u,
        _ => UsbPortInfo { vid: 0, pid: 0, serial_number: None, manufacturer: None, product: None },
    };
    let serial = serialport::new(port, CONNECT_BAUD)
        .flow_control(serialport::FlowControl::None)
        .open_native()
        .map_err(|e| format!("Could not open {port}: {e}"))?;
    let conn = Connection::new(serial, usb, ResetAfterOperation::NoResetNoStub, ResetBeforeOperation::DefaultReset, CONNECT_BAUD);
    let mut f = Flasher::connect(conn, true, true, false, Some(Chip::Esp32s31), Some(FLASH_BAUD)).map_err(|e| {
        format!("No ESP32-S31 answered on {port} ({e}). Use the board's UART connector, or hold BOOT while pressing RESET and try again.")
    })?;
    let segments: Vec<_> = parts.iter().map(|(offset, data)| Segment::new(*offset, data)).collect();
    f.write_bins_to_flash(&segments, &mut Report { progress: progress.clone(), part: 0, parts: segments.len(), total: 1 })
        .map_err(|e| e.to_string())?;
    // Everything is written and verified, so an error from here on is not a failed install.
    if f.connection().usb_pid() == USB_JTAG_PID {
        Chip::Esp32s31.rtc_wdt_reset(f.connection()).ok();
    } else {
        f.connection().reset().ok();
    }
    *progress.lock().unwrap() = ("Done".into(), 1.0);
    Ok(())
}
