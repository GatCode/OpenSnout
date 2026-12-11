#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    opensnout_lib::log_panics();
    if std::env::args().nth(1).as_deref() == Some("--capture-server") {
        return opensnout_lib::capture_server();
    }
    opensnout_lib::run()
}
