// SONORA shared entry point for desktop and mobile.
//
// The desktop binary (src/main.rs) keeps its own entry point and is
// unchanged. Mobile targets (Android/iOS) have no main(): the Tauri
// runtime calls this library entry point instead, so the builder
// lives here behind `mobile_entry_point`. The two entry points run
// the same builder with the same generated context; keep them in
// sync if the builder ever gains plugins or setup steps.
#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .run(tauri::generate_context!())
        .expect("error while running the SONORA desktop application");
}
