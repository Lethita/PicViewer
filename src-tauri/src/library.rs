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
use sha2::{Digest, Sha256};
use std::io::{Read, Seek, SeekFrom};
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

/// Decodes an image with size limits and EXIF orientation applied.
fn decode_image(path: &Path) -> Result<image::DynamicImage, String> {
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
    Ok(decoded)
}

fn render_thumbnail(path: &Path, width: u32) -> Result<(Vec<u8>, u32, u32), String> {
    let mut decoded = decode_image(path)?;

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

/// Moves files to the OS trash / recycle bin. One entry per input: `None` on
/// success, `Some(error)` when that file could not be moved.
#[tauri::command(async)]
pub fn trash_files(paths: Vec<String>) -> Vec<Option<String>> {
    paths
        .iter()
        .map(|path| trash::delete(Path::new(path)).err().map(|error| error.to_string()))
        .collect()
}

/// Reveals a file in the system file manager.
#[tauri::command]
pub fn reveal_in_folder(path: String) -> Result<(), String> {
    let path = Path::new(&path);
    if !path.exists() {
        return Err(format!("{} does not exist", path.display()));
    }
    reveal_impl(path)
}

#[cfg(target_os = "macos")]
fn reveal_impl(path: &Path) -> Result<(), String> {
    std::process::Command::new("open")
        .arg("-R")
        .arg(path)
        .status()
        .map_err(|error| error.to_string())
        .and_then(|status| if status.success() { Ok(()) } else { Err("open -R failed".to_string()) })
}

#[cfg(target_os = "windows")]
fn reveal_impl(path: &Path) -> Result<(), String> {
    use std::os::windows::process::CommandExt;
    // explorer expects the raw `/select,"path"` argument, so bypass quoting.
    std::process::Command::new("explorer")
        .creation_flags(0x0800_0000)
        .raw_arg(format!("/select,\"{}\"", path.display()))
        .status()
        .map_err(|error| error.to_string())
        .and_then(|status| if status.success() { Ok(()) } else { Err("explorer failed".to_string()) })
}

#[cfg(target_os = "linux")]
fn reveal_impl(path: &Path) -> Result<(), String> {
    let folder = path.parent().ok_or_else(|| "no parent folder".to_string())?;
    std::process::Command::new("xdg-open")
        .arg(folder)
        .status()
        .map_err(|error| error.to_string())
        .and_then(|status| if status.success() { Ok(()) } else { Err("xdg-open failed".to_string()) })
}

/* -------------------------------------------------------------------------- */
/* duplicate detection                                                        */
/* -------------------------------------------------------------------------- */

/// Bytes read from each end of a file for the cheap "probably identical" hash.
const QUICK_HASH_WINDOW: u64 = 64 * 1024;

/// SHA-256 of a whole file; streamed so large files never sit in memory.
fn full_hash(path: &Path) -> Result<String, String> {
    let mut file = fs::File::open(path).map_err(|error| error.to_string())?;
    let mut hasher = Sha256::new();
    let mut buffer = vec![0u8; 64 * 1024];
    loop {
        let read = file.read(&mut buffer).map_err(|error| error.to_string())?;
        if read == 0 {
            break;
        }
        hasher.update(&buffer[..read]);
    }
    Ok(hex::encode(hasher.finalize()))
}

/// SHA-256 of `[size][first 64KB][last 64KB]`. Two files with different sizes
/// or different edges cannot be byte-identical, so this is enough to prune.
fn quick_hash(path: &Path) -> Result<String, String> {
    let mut file = fs::File::open(path).map_err(|error| error.to_string())?;
    let size = file.metadata().map_err(|error| error.to_string())?.len();
    let mut hasher = Sha256::new();
    hasher.update(size.to_le_bytes());

    let mut head = vec![0u8; (size.min(QUICK_HASH_WINDOW)) as usize];
    file.read_exact(&mut head).map_err(|error| error.to_string())?;
    hasher.update(&head);

    if size > QUICK_HASH_WINDOW {
        let tail_start = size.saturating_sub(QUICK_HASH_WINDOW);
        file.seek(SeekFrom::Start(tail_start)).map_err(|error| error.to_string())?;
        let mut tail = vec![0u8; QUICK_HASH_WINDOW as usize];
        file.read_exact(&mut tail).map_err(|error| error.to_string())?;
        hasher.update(&tail);
    }
    Ok(hex::encode(hasher.finalize()))
}

/// Content hashes for the given paths. `full = false` only hashes the edges
/// (cheap pre-filter); `full = true` streams the whole file.
#[tauri::command(async)]
pub fn hash_files(paths: Vec<String>, full: bool) -> Vec<Option<String>> {
    paths
        .iter()
        .map(|path| -> Result<String, String> {
            let path = Path::new(path);
            if full {
                full_hash(path)
            } else {
                quick_hash(path)
            }
        })
        .map(|result| result.ok())
        .collect()
}

#[derive(Serialize)]
pub struct DhashResult {
    /// 16 hex characters (64 bit difference hash).
    pub hash: String,
    pub width: u32,
    pub height: u32,
    /// True for flat images (solid colour), which would otherwise all collide.
    pub flat: bool,
}

/// Perceptual (difference) hash of the given images, computed at 9x8 grayscale.
#[tauri::command(async)]
pub fn dhash_files(paths: Vec<String>) -> Vec<Option<DhashResult>> {
    paths
        .iter()
        .map(|path| -> Result<DhashResult, String> {
            let decoded = decode_image(Path::new(path))?;
            let width = decoded.width();
            let height = decoded.height();
            let small = image::imageops::resize(&decoded.to_luma8(), 9, 8, image::imageops::FilterType::Triangle);
            let grid: Vec<i32> = small.pixels().map(|pixel| i32::from(pixel[0])).collect();
            let lowest = grid.iter().min().copied().unwrap_or(0);
            let highest = grid.iter().max().copied().unwrap_or(0);
            let mut nibbles = String::with_capacity(16);
            let mut nibble = 0u8;
            let mut bits = 0u8;
            for row in 0..8 {
                for column in 0..8 {
                    let brighter = grid[row * 9 + column] > grid[row * 9 + column + 1];
                    nibble = (nibble << 1) | u8::from(brighter);
                    bits += 1;
                    if bits == 4 {
                        nibbles.push(char::from_digit(u32::from(nibble), 16).unwrap());
                        nibble = 0;
                        bits = 0;
                    }
                }
            }
            Ok(DhashResult {
                hash: nibbles,
                width,
                height,
                flat: highest - lowest <= 6,
            })
        })
        .map(|result| result.ok())
        .collect()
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
        // `-an -sn` drops audio/subtitles; the explicit pixel format matters for
        // 10-bit / HDR sources where the mjpeg encoder would otherwise reject the
        // frame (a common reason a few videos had no poster).
        command
            .args(["-v", "error", "-an", "-sn", "-ss", seek, "-i"])
            .arg(path)
            .args([
                "-frames:v",
                "1",
                "-vf",
                &format!("scale={width}:-2,format=yuvj420p"),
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
    use super::{
        dhash_files, ffmpeg_poster, full_hash, media_kind, quick_hash, render_thumbnail, reveal_in_folder,
        trash_files,
    };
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
    fn quick_hash_reads_only_the_edges_and_full_hash_reads_everything() {
        let unique = format!("picviewer-hash-{}", std::process::id());
        let original = std::env::temp_dir().join(format!("{unique}-a.bin"));
        let copy = std::env::temp_dir().join(format!("{unique}-copy.bin"));
        let edited = std::env::temp_dir().join(format!("{unique}-edited.bin"));

        let payload: Vec<u8> = (0..200_000u32).map(|value| (value % 251) as u8).collect();
        std::fs::write(&original, &payload).unwrap();
        std::fs::write(&copy, &payload).unwrap();
        let mut changed = payload.clone();
        changed[100_000] = changed[100_000].wrapping_add(1); // inside the gap between the two windows
        std::fs::write(&edited, &changed).unwrap();

        assert_eq!(quick_hash(&original).unwrap(), quick_hash(&copy).unwrap());
        assert_eq!(quick_hash(&original).unwrap(), quick_hash(&edited).unwrap(), "quick hash only covers the edges");
        assert_eq!(full_hash(&original).unwrap(), full_hash(&copy).unwrap());
        assert_ne!(full_hash(&original).unwrap(), full_hash(&edited).unwrap(), "full hash sees the middle byte");

        for path in [&original, &copy, &edited] {
            let _ = std::fs::remove_file(path);
        }
    }

    #[test]
    fn dhash_is_deterministic_and_flags_flat_images() {
        let unique = format!("picviewer-dhash-{}", std::process::id());
        let rising = std::env::temp_dir().join(format!("{unique}-rising.png"));
        let falling = std::env::temp_dir().join(format!("{unique}-falling.png"));
        let flat = std::env::temp_dir().join(format!("{unique}-flat.png"));

        let paint = |inverted: bool| {
            let mut image = RgbImage::new(90, 80);
            for (x, _, pixel) in image.enumerate_pixels_mut() {
                let ratio = x * 255 / 89;
                let value = if inverted { (255 - ratio) as u8 } else { ratio as u8 };
                *pixel = Rgb([value, value, value]);
            }
            image
        };
        paint(false).save(&rising).unwrap();
        paint(true).save(&falling).unwrap();
        RgbImage::from_pixel(90, 80, Rgb([120, 120, 120])).save(&flat).unwrap();

        let results = dhash_files(vec![
            rising.to_string_lossy().to_string(),
            falling.to_string_lossy().to_string(),
            flat.to_string_lossy().to_string(),
            "/nonexistent/picviewer-image.png".to_string(),
        ]);

        let rising_hash = results[0].as_ref().expect("rising hash");
        assert_eq!(rising_hash.hash, "0000000000000000", "brighter to the right hashes to all zeroes");
        assert_eq!((rising_hash.width, rising_hash.height), (90, 80));
        assert!(!rising_hash.flat);

        let falling_hash = results[1].as_ref().expect("falling hash");
        assert_eq!(falling_hash.hash, "ffffffffffffffff");

        let flat_hash = results[2].as_ref().expect("flat hash");
        assert!(flat_hash.flat, "a solid colour image must be flagged as flat");

        assert!(results[3].is_none(), "unreadable files are skipped");

        for path in [&rising, &falling, &flat] {
            let _ = std::fs::remove_file(path);
        }
    }

    #[test]
    fn trash_files_reports_failures_per_path() {
        let results = trash_files(vec!["/nonexistent/picviewer-file.jpg".to_string()]);
        assert_eq!(results.len(), 1);
        assert!(results[0].is_some(), "a missing file must report an error");
        assert!(trash_files(vec![]).is_empty());
    }

    #[test]
    fn reveal_in_folder_rejects_missing_files() {
        assert!(reveal_in_folder("/nonexistent/picviewer-file.jpg".to_string()).is_err());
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
