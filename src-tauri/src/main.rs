#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    jukebox::run(tauri::generate_context!());
}
