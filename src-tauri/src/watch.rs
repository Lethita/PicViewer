//! Debounces filesystem events from `library::watch_folder` into a single
//! frontend notification per folder, so a batch copy does not trigger a rescan
//! per file.

use std::path::PathBuf;
use std::sync::mpsc::{channel, RecvTimeoutError};
use std::time::{Duration, Instant};

use tauri::{AppHandle, Emitter, Manager};

use crate::library::LibraryState;

const DEBOUNCE: Duration = Duration::from_millis(700);

pub fn start(app: AppHandle) {
    let (sender, receiver) = channel::<PathBuf>();

    match app.try_state::<LibraryState>() {
        Some(state) => {
            if let Ok(mut slot) = state.events.lock() {
                *slot = Some(sender);
            }
        }
        None => return,
    }

    std::thread::spawn(move || {
        while let Ok(first) = receiver.recv() {
            let mut pending = vec![first];
            let deadline = Instant::now() + DEBOUNCE;

            loop {
                let now = Instant::now();
                if now >= deadline {
                    break;
                }
                match receiver.recv_timeout(deadline - now) {
                    Ok(path) => {
                        if !pending.contains(&path) {
                            pending.push(path);
                        }
                    }
                    Err(RecvTimeoutError::Timeout) => break,
                    Err(RecvTimeoutError::Disconnected) => return,
                }
            }

            for path in pending {
                let _ = app.emit("library://changed", path.to_string_lossy().to_string());
            }
        }
    });
}
