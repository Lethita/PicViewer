//! Native folder access: recursive scanning, thumbnail rendering, folder
//! watching and asset-protocol scope management.
//!
//! The web layer keeps its File System Access implementation for the browser
//! build; these commands are used when the app runs inside Tauri, which removes
//! the per-launch permission prompt and the cost of reading every file through
//! the webview.

use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::mpsc::Sender;
use std::sync::Mutex;
use std::time::UNIX_EPOCH;

use notify::{RecommendedWatcher, RecursiveMode, Watcher};
use serde::Serialize;
use tauri::ipc::Response;
use tauri::{AppHandle, Emitter, Manager, State};
use tauri_plugin_dialog::DialogExt;

/// Media extensions the gallery accepts. Keep in sync with `IMAGE_EXTENSIONS`
/// and `VIDEO_EXTENSIONS` in shared.js (a unit test checks both sides).
const IMAGE_EXTENSIONS: &[&str] = &["jpg", "jpeg", "png", "gif", "webp", "bmp", "avif", "svg"];
const VIDEO_EXTENSIONS: &[&str] = &["mp4", "m4v", "mov", "webm", "mkv", "avi"];

/// Thumbnails are rendered in Rust, so the size classes are shared with the
/// web build (see `THUMBNAIL_TIERS` in shared.js).
const MIN_THUMBNAIL_WIDTH: u32 = 64;
const MAX_THUMBNAIL_WIDTH: u32 = 2048;
const THUMBNAIL_QUALITY: u8 = 82;

/// How many entries are collected between progress events.
const PROGRESS_STEP: usize = 200;

/// Refuse absurd decodes instead of letting one file exhaust memory. The web
/// layer falls back to the original through the asset protocol on failure.
const MAX_IMAGE_SIDE: u32 = 30000;
const MAX_DECODE_BYTES: u64 = 512 * 1024 * 1024;

#[derive(Default)]
pub struct LibraryState {
    /// folder path -> OS watcher keeping it alive
    pub watchers: Mutex<HashMap<String, RecommendedWatcher>>,
    /// debounced change pump started in `watch::start`
    pub events: Mutex<Option<Sender<PathBuf>>>,
}

#[derive(Serialize)]
pub struct ImageEntry {
    pub name: String,
    /// "image" or "video"; the web layer skips image decoding for videos.
    pub kind: String,
    /// Path relative to the scanned folder, used as a stable cache key.
    pub relative: String,
    /// Absolute path, handed to the asset protocol / thumbnail renderer.
    pub path: String,
    pub size: u64,
    pub modified: u64,
}

#[derive(Serialize)]
pub struct ScanResult {
    pub name: String,
    pub entries: Vec<ImageEntry>,
}

#[derive(Clone, Serialize)]
struct ScanProgress {
    path: String,
    found: usize,
}

/// Mirrors `mediaKindFor` in shared.js.
fn media_kind(name: &str) -> Option<&'static str> {
    let (stem, extension) = name.rsplit_once('.')?;
    if stem.is_empty() {
        return None;
    }
    let extension = extension.to_ascii_lowercase();
    if IMAGE_EXTENSIONS.contains(&extension.as_str()) {
        Some("image")
    } else if VIDEO_EXTENSIONS.contains(&extension.as_str()) {
        Some("video")
    } else {
        None
    }
}

fn modified_millis(metadata: &fs::Metadata) -> u64 {
    metadata
        .modified()
        .ok()
        .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
        .map(|duration| duration.as_millis() as u64)
        .unwrap_or(0)
}

/// Walks `root` depth-first without following symlinks.
#[tauri::command(async)]
pub fn scan_folder(app: AppHandle, path: String) -> Result<ScanResult, String> {
    let root = PathBuf::from(&path);
    let metadata = fs::metadata(&root).map_err(|error| format!("{path}: {error}"))?;
    if !metadata.is_dir() {
        return Err(format!("{path} is not a folder"));
    }

    let name = root
        .file_name()
        .map(|value| value.to_string_lossy().to_string())
        .unwrap_or_else(|| path.clone());

    let mut entries = Vec::new();
    let mut stack = vec![root.clone()];
    let mut last_reported = 0usize;

    while let Some(directory) = stack.pop() {
        let reader = match fs::read_dir(&directory) {
            Ok(reader) => reader,
            // An unreadable subfolder must not abort the scan.
            Err(_) => continue,
        };
        for item in reader.flatten() {
            let file_type = match item.file_type() {
                Ok(file_type) => file_type,
                Err(_) => continue,
            };
            if file_type.is_symlink() {
                continue;
            }
            if file_type.is_dir() {
                stack.push(item.path());
                continue;
            }
            if !file_type.is_file() {
                continue;
            }
            let file_name = item.file_name().to_string_lossy().to_string();
            let Some(kind) = media_kind(&file_name) else {
                continue;
            };
            let file_path = item.path();
            let relative = file_path
                .strip_prefix(&root)
                .map(|value| value.to_string_lossy().replace('\\', "/"))
                .unwrap_or_else(|_| file_name.clone());
            let (size, modified) = match item.metadata() {
                Ok(metadata) => (metadata.len(), modified_millis(&metadata)),
                Err(_) => (0, 0),
            };
            entries.push(ImageEntry {
                name: file_name,
                kind: kind.to_string(),
                relative,
                path: file_path.to_string_lossy().to_string(),
                size,
                modified,
            });
            if entries.len() >= last_reported + PROGRESS_STEP {
                last_reported = entries.len();
                let _ = app.emit(
                    "library://scan-progress",
                    ScanProgress {
                        path: path.clone(),
                        found: entries.len(),
                    },
                );
            }
        }
    }

    // Stable order keeps shuffling reproducible between scans and platforms.
    entries.sort_by(|left, right| left.relative.cmp(&right.relative));

    Ok(ScanResult { name, entries })
}

/// Renders a JPEG thumbnail.
///
/// The payload is `[natural width u32 LE][natural height u32 LE][jpeg bytes]`
/// so the web layer can reserve the right aspect ratio before the image loads.
#[tauri::command(async)]
pub fn make_thumbnail(path: String, width: u32) -> Result<Response, String> {
    let width = width.clamp(MIN_THUMBNAIL_WIDTH, MAX_THUMBNAIL_WIDTH);
    let (jpeg, natural_width, natural_height) = render_thumbnail(Path::new(&path), width)?;
    let mut payload = Vec::with_capacity(8 + jpeg.len());
    payload.extend_from_slice(&natural_width.to_le_bytes());
    payload.extend_from_slice(&natural_height.to_le_bytes());
    payload.extend_from_slice(&jpeg);
    Ok(Response::new(payload))
}

fn render_thumbnail(path: &Path, width: u32) -> Result<(Vec<u8>, u32, u32), String> {
    use image::ImageDecoder;

    let file = fs::File::open(path).map_err(|error| error.to_string())?;
    let mut reader = image::ImageReader::new(std::io::BufReader::new(file))
        .with_guessed_format()
        .map_err(|error| error.to_string())?;
    let mut limits = image::Limits::default();
    limits.max_image_width = Some(MAX_IMAGE_SIDE);
    limits.max_image_height = Some(MAX_IMAGE_SIDE);
    limits.max_alloc = Some(MAX_DECODE_BYTES);
    reader.limits(limits);
    let mut decoder = reader.into_decoder().map_err(|error| error.to_string())?;
    // Honour EXIF orientation so portrait photos are not rendered sideways.
    let orientation = decoder.orientation().map_err(|error| error.to_string())?;
    let mut decoded = image::DynamicImage::from_decoder(decoder).map_err(|error| error.to_string())?;
    decoded.apply_orientation(orientation);

    let natural_width = decoded.width();
    let natural_height = decoded.height();

    if decoded.width() > width {
        let height = ((decoded.height() as f64) * (width as f64) / (decoded.width() as f64)).round().max(1.0) as u32;
        decoded = decoded.resize_exact(width, height, image::imageops::FilterType::Lanczos3);
    }

    let mut jpeg = Vec::new();
    let encoder = image::codecs::jpeg::JpegEncoder::new_with_quality(&mut jpeg, THUMBNAIL_QUALITY);
    decoded.write_with_encoder(encoder).map_err(|error| error.to_string())?;
    Ok((jpeg, natural_width, natural_height))
}

/// Renders a first-frame poster for a video. Uses `ffmpeg` when it is installed;
/// otherwise the web layer keeps the placeholder card (the video still plays).
#[tauri::command(async)]
pub fn video_poster(path: String, width: u32) -> Result<Response, String> {
    let width = width.clamp(MIN_THUMBNAIL_WIDTH, MAX_THUMBNAIL_WIDTH);
    let jpeg = ffmpeg_poster(Path::new(&path), width)?;
    let poster = image::load_from_memory(&jpeg).map_err(|error| error.to_string())?;
    let mut payload = Vec::with_capacity(8 + jpeg.len());
    payload.extend_from_slice(&poster.width().to_le_bytes());
    payload.extend_from_slice(&poster.height().to_le_bytes());
    payload.extend_from_slice(&jpeg);
    Ok(Response::new(payload))
}

fn ffmpeg_poster(path: &Path, width: u32) -> Result<Vec<u8>, String> {
    // Grab a frame slightly into the clip (avoids black intro frames), falling
    // back to the very first frame for very short videos.
    for seek in ["0.5", "0"] {
        let mut command = std::process::Command::new("ffmpeg");
        command.args(["-v", "error", "-ss", seek, "-i"]).arg(path).args([
            "-frames:v",
            "1",
            "-vf",
            &format!("scale={width}:-2"),
            "-f",
            "image2pipe",
            "-vcodec",
            "mjpeg",
            "-",
        ]);
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            command.creation_flags(CREATE_NO_WINDOW);
        }
        let output = command.output().map_err(|error| format!("ffmpeg unavailable: {error}"))?;
        if output.status.success() && !output.stdout.is_empty() {
            return Ok(output.stdout);
        }
    }
    Err("ffmpeg could not extract a poster frame".to_string())
}

/// Native folder picker. Returns an absolute path, so the web layer never has
/// to ask the browser for permission again.
#[tauri::command]
pub async fn pick_folder(app: AppHandle) -> Result<Option<String>, String> {
    let picked = tauri::async_runtime::spawn_blocking(move || app.dialog().file().blocking_pick_folder())
        .await
        .map_err(|error| error.to_string())?;

    Ok(picked
        .and_then(|path| path.into_path().ok())
        .map(|path| path.to_string_lossy().to_string()))
}

/// Lets the webview load originals through the `asset:` protocol.
#[tauri::command]
pub fn allow_folder(app: AppHandle, path: String) -> Result<(), String> {
    app.asset_protocol_scope()
        .allow_directory(&path, true)
        .map_err(|error| error.to_string())
}

#[tauri::command]
pub fn watch_folder(state: State<'_, LibraryState>, path: String) -> Result<(), String> {
    let sender = state
        .events
        .lock()
        .map_err(|_| "watch state unavailable".to_string())?
        .clone()
        .ok_or_else(|| "watcher is not running".to_string())?;

    let mut watchers = state.watchers.lock().map_err(|_| "watch state unavailable".to_string())?;
    if watchers.contains_key(&path) {
        return Ok(());
    }

    let target = PathBuf::from(&path);
    let mut watcher = notify::recommended_watcher(move |event: Result<notify::Event, notify::Error>| {
        let Ok(event) = event else { return };
        if event.kind.is_modify() || event.kind.is_create() || event.kind.is_remove() {
            let _ = sender.send(target.clone());
        }
    })
    .map_err(|error| error.to_string())?;

    watcher
        .watch(Path::new(&path), RecursiveMode::Recursive)
        .map_err(|error| error.to_string())?;

    watchers.insert(path, watcher);
    Ok(())
}

#[tauri::command]
pub fn unwatch_folder(state: State<'_, LibraryState>, path: String) -> Result<(), String> {
    let mut watchers = state.watchers.lock().map_err(|_| "watch state unavailable".to_string())?;
    // Dropping the watcher stops the OS subscription.
    watchers.remove(&path);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::{ffmpeg_poster, media_kind, render_thumbnail};
    use image::{Rgb, RgbImage};
    use std::path::{Path, PathBuf};

    fn temp_png(width: u32, height: u32) -> PathBuf {
        let path = std::env::temp_dir().join(format!(
            "picviewer-thumb-{}-{}x{}.png",
            std::process::id(),
            width,
            height
        ));
        RgbImage::from_pixel(width, height, Rgb([30, 60, 120]))
            .save(&path)
            .expect("write fixture");
        path
    }

    #[test]
    fn classifies_images_case_insensitively() {
        assert_eq!(media_kind("a.JPG"), Some("image"));
        assert_eq!(media_kind("a.webp"), Some("image"));
        assert_eq!(media_kind("a.svg"), Some("image"));
    }

    #[test]
    fn classifies_videos() {
        assert_eq!(media_kind("clip.mp4"), Some("video"));
        assert_eq!(media_kind("CLIP.MOV"), Some("video"));
        assert_eq!(media_kind("a.webm"), Some("video"));
        assert_eq!(media_kind("a.mkv"), Some("video"));
    }

    #[test]
    fn rejects_other_files() {
        assert_eq!(media_kind("a.txt"), None);
        assert_eq!(media_kind("archive.tar.gz"), None);
        assert_eq!(media_kind(".gitignore"), None);
        assert_eq!(media_kind("no-extension"), None);
        assert_eq!(media_kind(""), None);
        assert_eq!(media_kind(".jpg"), None);
    }

    #[test]
    fn video_poster_fails_cleanly_for_a_missing_file() {
        let error = ffmpeg_poster(Path::new("/nonexistent/picviewer-clip.mp4"), 320).unwrap_err();
        assert!(!error.is_empty());
    }

    #[test]
    fn renders_jpeg_at_the_requested_width_and_keeps_the_aspect_ratio() {
        let path = temp_png(800, 400);
        let (jpeg, natural_width, natural_height) = render_thumbnail(&path, 320).expect("render");
        assert_eq!((natural_width, natural_height), (800, 400));
        assert_eq!(&jpeg[..2], &[0xFF, 0xD8], "payload must start with a JPEG SOI marker");
        let decoded = image::load_from_memory(&jpeg).expect("decode thumbnail");
        assert_eq!(decoded.width(), 320);
        assert_eq!(decoded.height(), 160);
        std::fs::remove_file(path).ok();
    }

    #[test]
    fn never_upscales_a_small_image() {
        let path = temp_png(120, 80);
        let (jpeg, ..) = render_thumbnail(&path, 720).expect("render");
        let decoded = image::load_from_memory(&jpeg).expect("decode thumbnail");
        assert_eq!(decoded.width(), 120);
        assert_eq!(decoded.height(), 80);
        std::fs::remove_file(path).ok();
    }
}
