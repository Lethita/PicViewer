#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod library;
mod watch;

use library::LibraryState;

fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .manage(LibraryState::default())
        .setup(|app| {
            // Keep the debounce pump alive for the whole app lifetime.
            watch::start(app.handle().clone());
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            library::pick_folder,
            library::scan_folder,
            library::make_thumbnail,
            library::video_poster,
            library::hash_files,
            library::dhash_files,
            library::trash_files,
            library::reveal_in_folder,
            library::allow_folder,
            library::watch_folder,
            library::unwatch_folder,
        ])
        .run(tauri::generate_context!())
        .expect("error while running PicViewer");
}
