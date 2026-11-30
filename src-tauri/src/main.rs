// Tauri 2 entry point: no plugins, no filesystem/shell access.
// The frontend is the same static player, staged into desktop/dist.
// All audio, catalog and DSP behaviour lives in js/*.js.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    tauri::Builder::default()
        .run(tauri::generate_context!())
        .expect("error while running the SONORA desktop application");
}
