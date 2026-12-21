//! Tells whether the network adapter that reaches a board is a USB adapter running at USB 2 speed, which is too slow for the samples.
use std::net::{IpAddr, Ipv4Addr};

/// None if the adapter is not on USB, or if the system does not say.
pub fn is_usb2(board: Ipv4Addr) -> Option<bool> {
    let interface = if_addrs::get_if_addrs().ok()?.into_iter().find(|i| {
        let if_addrs::IfAddr::V4(a) = &i.addr else { return false };
        let mask = u32::from(a.netmask);
        i.ip() != IpAddr::V4(board) && mask != 0 && u32::from(a.ip) & mask == u32::from(board) & mask
    })?;
    adapter_is_usb2(&interface)
}

#[cfg(target_os = "macos")]
fn adapter_is_usb2(interface: &if_addrs::Interface) -> Option<bool> {
    let out = std::process::Command::new("/usr/sbin/ioreg").args(["-r", "-c", "IOUSBHostDevice", "-l", "-w0"]).output().ok()?;
    ioreg_is_usb2(&String::from_utf8_lossy(&out.stdout), &interface.name)
}

/// Finds the USB device a network interface belongs to in ioreg's tree. Speeds: 0 low, 1 full, 2 high (USB 2), 3 and up USB 3.
#[cfg(any(target_os = "macos", test))]
fn ioreg_is_usb2(tree: &str, name: &str) -> Option<bool> {
    let bsd_name = format!("\"BSD Name\" = \"{name}\"");
    // The USB devices around the current line: indentation and speed
    let mut devices: Vec<(usize, Option<u32>)> = vec![];
    for line in tree.lines() {
        if let Some(indent) = line.find("+-o ") {
            devices.retain(|d| d.0 < indent);
            if line.contains("<class IOUSBHostDevice,") {
                devices.push((indent, None));
            }
        } else if let Some((_, speed)) = line.split_once("\"Device Speed\" = ") {
            if let Some(d) = devices.last_mut() {
                d.1 = speed.trim().parse().ok();
            }
        } else if line.contains(&bsd_name) {
            return devices.last()?.1.map(|speed| speed <= 2);
        }
    }
    None
}

#[cfg(target_os = "linux")]
fn adapter_is_usb2(interface: &if_addrs::Interface) -> Option<bool> {
    // "device" is the USB interface; the USB device above it has the speed in Mbit/s.
    let usb_interface = std::fs::canonicalize(format!("/sys/class/net/{}/device", interface.name)).ok()?;
    let speed: f32 = std::fs::read_to_string(usb_interface.parent()?.join("speed")).ok()?.trim().parse().ok()?;
    Some(speed <= 480.0)
}

#[cfg(windows)]
fn adapter_is_usb2(interface: &if_addrs::Interface) -> Option<bool> {
    use nusb::{MaybeFuture, Speed};
    const NETWORK_ADAPTERS: &str = r"SYSTEM\CurrentControlSet\Control\Network\{4D36E972-E325-11CE-BFC1-08002BE10318}";
    let key = format!(r"{NETWORK_ADAPTERS}\{}\Connection", interface.adapter_name);
    let instance: String =
        winreg::RegKey::predef(winreg::enums::HKEY_LOCAL_MACHINE).open_subkey(key).ok()?.get_value("PnpInstanceID").ok()?;
    // shortcut: an adapter that is one function of a composite USB device is not found, add its parent device if one turns up
    let device = nusb::list_devices().wait().ok()?.find(|d| d.instance_id().to_string_lossy().eq_ignore_ascii_case(&instance))?;
    Some(matches!(device.speed()?, Speed::Low | Speed::Full | Speed::High))
}

#[cfg(not(any(target_os = "macos", target_os = "linux", windows)))]
fn adapter_is_usb2(_: &if_addrs::Interface) -> Option<bool> {
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    // Shortened ioreg output: a USB 2 hub with an adapter behind it, then a USB 3 adapter and a disk
    const TREE: &str = r#"+-o USB2.1 Hub@01100000  <class IOUSBHostDevice, id 0x1, registered>
  |   "Device Speed" = 2
  +-o AppleUSB20Hub@01100000  <class AppleUSB20Hub, id 0x2, registered>
  | +-o AppleUSB20HubPort@01130000  <class AppleUSB20HubPort, id 0x3, registered>
  |   +-o AX88179B@01130000  <class IOUSBHostDevice, id 0x4, registered>
  |     |   "Device Speed" = 2
  |     +-o CDC NCM Data@1  <class IOUSBHostInterface, id 0x5, registered>
  |       +-o en8  <class IOEthernetInterface, id 0x6, registered>
  |             "BSD Name" = "en8"
  +-o en7  <class IOEthernetInterface, id 0x7, registered>
        "BSD Name" = "en7"
+-o AX88179B@02100000  <class IOUSBHostDevice, id 0x8, registered>
  |   "Device Speed" = 3
  +-o en9  <class IOEthernetInterface, id 0x9, registered>
        "BSD Name" = "en9"
"#;

    #[test]
    fn finds_the_speed_of_the_adapter_not_of_its_neighbours() {
        assert_eq!(ioreg_is_usb2(TREE, "en8"), Some(true));
        assert_eq!(ioreg_is_usb2(TREE, "en7"), Some(true));
        assert_eq!(ioreg_is_usb2(TREE, "en9"), Some(false));
        assert_eq!(ioreg_is_usb2(TREE, "en0"), None);
    }
}
