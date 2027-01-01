mod export;
mod spectrum;

use serde::Serialize;
use std::collections::hash_map::DefaultHasher;
use std::hash::{Hash, Hasher};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::UNIX_EPOCH;

#[cfg(windows)]
use std::os::windows::process::CommandExt;

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

/// Hide the console window of child processes on Windows.
fn hide_console(cmd: &mut Command) {
    #[cfg(windows)]
    {
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    #[cfg(not(windows))]
    {
        let _ = cmd;
    }
}

/// Locate ffmpeg.exe / ffprobe.exe:
/// 1. `JTONEHARBOR_FFMPEG_DIR` env var  2. next to the exe  3. exe_dir\resources  4. PATH
fn tool(exe: &str) -> Result<PathBuf, String> {
    const MISSING: &str = "找不到 FFmpeg 组件（ffmpeg.exe / ffprobe.exe），请把它们放到程序目录";

    if let Some(dir) = std::env::var_os("JTONEHARBOR_FFMPEG_DIR") {
        if !dir.is_empty() {
            let candidate = PathBuf::from(&dir).join(exe);
            if candidate.is_file() {
                return Ok(candidate);
            }
        }
    }

    if let Ok(current) = std::env::current_exe() {
        if let Some(dir) = current.parent() {
            let beside = dir.join(exe);
            if beside.is_file() {
                return Ok(beside);
            }
            let resources = dir.join("resources").join(exe);
            if resources.is_file() {
                return Ok(resources);
            }
        }
    }

    if let Some(paths) = std::env::var_os("PATH") {
        for dir in std::env::split_paths(&paths) {
            if dir.as_os_str().is_empty() {
                continue;
            }
            let candidate = dir.join(exe);
            if candidate.is_file() {
                return Ok(candidate);
            }
        }
    }

    Err(MISSING.to_string())
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MediaInfo {
    pub path: String,
    pub name: String,
    pub wav_path: String,
    pub pcm_offset: Option<usize>,
    pub lyrics: Option<String>,
    pub duration_sec: f64,
    pub sample_rate: u32,
    pub channels: u32,
    pub codec: String,
    pub bitrate_kbps: Option<u32>,
    pub container: String,
    pub has_video: bool,
    pub audio_tracks: Vec<String>,
    pub track: usize,
    pub size_bytes: u64,
}

/// Parse the duration (seconds) from a RIFF/WAVE header.
/// Uses `data` chunk size / `fmt ` byteRate so the timeline matches the preview WAV exactly.
pub fn parse_wav_duration(bytes: &[u8]) -> Option<f64> {
    wav_layout(bytes).map(|(duration, _)| duration)
}

fn wav_layout(bytes: &[u8]) -> Option<(f64, usize)> {
    if bytes.len() < 12 || &bytes[0..4] != b"RIFF" || &bytes[8..12] != b"WAVE" {
        return None;
    }
    let mut byte_rate: Option<u32> = None;
    let mut data = None;
    let mut off: usize = 12;

    while off + 8 <= bytes.len() {
        let id = &bytes[off..off + 4];
        let size = u32::from_le_bytes([bytes[off + 4], bytes[off + 5], bytes[off + 6], bytes[off + 7]]) as u64;
        let body = off + 8;

        if id == b"fmt " {
            if size >= 12 && body + 12 <= bytes.len() {
                let br = u32::from_le_bytes([
                    bytes[body + 8],
                    bytes[body + 9],
                    bytes[body + 10],
                    bytes[body + 11],
                ]);
                byte_rate = Some(br);
            }
        } else if id == b"data" {
            // Callers may pass only the header; payload validation belongs to the cache reader.
            if size != 0 && size != 0xFFFF_FFFF {
                data = Some((size, body));
            }
            if byte_rate.is_some() {
                break;
            }
        }

        let advance = 8u64.saturating_add(size).saturating_add(size & 1);
        match usize::try_from(advance).ok().and_then(|a| off.checked_add(a)) {
            Some(next) => off = next,
            None => break,
        }
    }

    match (byte_rate, data) {
        (Some(br), Some((ds, body))) if br > 0 => Some((ds as f64 / br as f64, body)),
        _ => None,
    }
}

// The generated stereo s16 WAV is seekable. Its declared PCM bytes must be present.
fn cached_layout(path: &Path, probe_duration: Option<f64>) -> Option<(f64, Option<usize>)> {
    let meta = path.symlink_metadata().ok()?;
    if !meta.is_file() { return None; }
    let mut header = Vec::with_capacity(65_536);
    std::fs::File::open(path).ok()?.take(65_536).read_to_end(&mut header).ok()?;
    // RIFF size fields can overflow at 4 GiB. Preserve the existing probe fallback there.
    if meta.len() > u32::MAX as u64 && header.get(8..12) == Some(b"WAVE") {
        return probe_duration.map(|seconds| (seconds, None));
    }
    let (seconds, offset) = wav_layout(&header)?;
    let bytes = meta.len().checked_sub(offset as u64)?;
    (bytes % 4 == 0 && seconds == bytes as f64 / 176_400.0).then_some((seconds, Some(offset)))
}

fn preview_dir() -> PathBuf {
    std::env::temp_dir().join("jtoneharbor-desktop-cache")
}

fn preview_name(name: &str) -> bool {
    name.strip_prefix("preview_").and_then(|s| s.strip_suffix(".wav"))
        .is_some_and(|id| id.len() == 16 && id.bytes().all(|b| b.is_ascii_hexdigit()))
}

// Prune after the new waveform is ready, never during speculative decoding.
fn prune_preview_cache(cache_dir: &Path, keep: &Path, budget: u64) {
    const KEEP_FILES: usize = 6;
    let Ok(current) = keep.metadata() else { return };
    let mut free = budget.saturating_sub(current.len());
    const PART_MAX_AGE_SECS: u64 = 3600;
    let Ok(entries) = std::fs::read_dir(cache_dir) else {
        return;
    };
    let now = std::time::SystemTime::now();
    let mut wavs = Vec::new();
    for entry in entries.flatten() {
        let path = entry.path();
        let name = match path.file_name().and_then(|n| n.to_str()) {
            Some(n) => n,
            None => continue,
        };
        if !preview_name(name.strip_suffix(".part").unwrap_or(name)) {
            continue;
        }
        let Ok(meta) = entry.metadata() else { continue };
        if !meta.is_file() {
            continue;
        }
        if name.ends_with(".part") {
            let old = meta
                .modified()
                .ok()
                .and_then(|m| now.duration_since(m).ok())
                .map(|d| d.as_secs() > PART_MAX_AGE_SECS)
                .unwrap_or(false);
            if old {
                let _ = std::fs::remove_file(&path);
            }
        } else if path != keep {
            wavs.push((meta.modified().unwrap_or(UNIX_EPOCH), path, meta.len()));
        }
    }
    wavs.sort_by(|a, b| b.0.cmp(&a.0));
    for (i, (_, path, size)) in wavs.into_iter().enumerate() {
        if i + 1 < KEEP_FILES && size <= free {
            free -= size;
        } else {
            let _ = std::fs::remove_file(path);
        }
    }
}

type ActivePreview = std::sync::Mutex<Option<std::fs::File>>;

#[tauri::command]
fn retain_preview(wav_path: String, active: tauri::State<'_, ActivePreview>) {
    let cache = preview_dir();
    let path = Path::new(&wav_path);
    if path.parent() != Some(cache.as_path()) || !path.file_name().and_then(|n| n.to_str()).is_some_and(preview_name) {
        return;
    }
    // Other instances may prune the same cache. Keep this WAV readable but not deletable.
    let mut options = std::fs::File::options();
    options.read(true);
    #[cfg(windows)]
    std::os::windows::fs::OpenOptionsExt::share_mode(&mut options, 1);
    if let Ok(file) = options.open(path) {
        *active.lock().unwrap_or_else(|e| e.into_inner()) = Some(file);
        prune_preview_cache(&cache, path, 128 * 1024 * 1024);
    }
}

// Only try adjacent, matching LRC names. Never enumerate a user's music folder.
fn companion_lyrics(src: &Path) -> Option<String> {
    let stem = src.file_stem()?.to_str()?;
    let spaces = stem.replace('+', " ");
    let escaped = spaces.replace('&', "&amp;");
    let mut names = vec![stem];
    if spaces != stem { names.push(&spaces); }
    if escaped != spaces { names.push(&escaped); }
    for base in names {
        for suffix in [".lrc", "-歌词.lrc"] {
            let path = src.with_file_name(format!("{base}{suffix}"));
            if !path.symlink_metadata().is_ok_and(|m| m.is_file() && m.len() <= 262144) { continue; }
            let mut text = String::new();
            if std::fs::File::open(path).and_then(|f| f.take(262145).read_to_string(&mut text)).is_ok()
                && text.len() <= 262144 && text.contains('[') { return Some(text); }
        }
    }
    None
}

fn preview_key(path: &str, track: usize, meta: &std::fs::Metadata) -> u64 {
    let modified_nanos: u128 = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_nanos())
        .unwrap_or(0);

    let mut hasher = DefaultHasher::new();
    path.as_bytes().hash(&mut hasher);
    meta.len().hash(&mut hasher);
    modified_nanos.hash(&mut hasher);
    if track != 0 { track.hash(&mut hasher); }
    hasher.finish()
}

fn matches_preview(path: &str, track: usize, wav: &str) -> bool {
    let Ok(meta) = std::fs::metadata(path) else { return false };
    let key = preview_key(path, track, &meta);
    meta.is_file() && preview_dir().join(format!("preview_{key:016x}.wav")) == Path::new(wav)
}

#[cfg(test)]
fn open_media_sync(path: String) -> Result<MediaInfo, String> { open_track(path, 0) }

fn open_track(path: String, track: usize) -> Result<MediaInfo, String> {
    let src = PathBuf::from(&path);
    let meta = match std::fs::metadata(&src) {
        Ok(m) if m.is_file() => m,
        _ => return Err("找不到这个文件".into()),
    };
    let size_bytes = meta.len();
    // ---- 1. Probe with ffprobe ----
    let ffprobe = tool("ffprobe.exe")?;
    let mut probe_cmd = Command::new(&ffprobe);
    probe_cmd
        .args(["-v", "error", "-print_format", "json", "-show_format", "-show_streams", "-i"])
        .arg(&src)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    hide_console(&mut probe_cmd);
    let probe_out = probe_cmd
        .output()
        .map_err(|_| "无法运行 FFmpeg 组件（ffprobe.exe）".to_string())?;

    let probe: serde_json::Value = serde_json::from_slice(&probe_out.stdout)
        .map_err(|_| "无法识别这个文件，可能不是音频文件".to_string())?;

    let streams = probe.get("streams")
        .and_then(|v| v.as_array())
        .map(Vec::as_slice)
        .unwrap_or_default();

    let audio_streams: Vec<_> = streams.iter().filter(|s| s["codec_type"] == "audio").collect();
    let audio = match audio_streams.get(track) {
        Some(a) => *a,
        None if streams.is_empty() => return Err("无法识别这个文件，可能不是音频文件".into()),
        None if audio_streams.is_empty() => return Err("这个文件里没有音轨".into()),
        None => return Err("所选音轨不存在，请重新打开视频".into()),
    };
    let audio_tracks = audio_streams.iter().enumerate().map(|(index, stream)| {
        let codec = stream["codec_name"].as_str().unwrap_or("未知").to_uppercase();
        let title = stream.pointer("/tags/title").and_then(|v| v.as_str()).filter(|s| !s.trim().is_empty());
        let lang = stream.pointer("/tags/language").and_then(|v| v.as_str()).unwrap_or("");
        let label = title.unwrap_or(match lang {
            "zho" | "chi" | "zh" => "中文", "eng" | "en" => "英语", "jpn" | "ja" => "日语", "und" => "", other => other,
        });
        format!("音轨 {} · {}{}{}", index+1, label, if label.is_empty() { "" } else { " · " }, codec)
    }).collect();

    let has_video = streams.iter().any(|s| {
        s.get("codec_type").and_then(|v| v.as_str()) == Some("video")
            && s.pointer("/disposition/attached_pic").and_then(|v| v.as_i64()).unwrap_or(0) != 1
    });

    let sample_rate = audio
        .get("sample_rate")
        .and_then(|v| v.as_str())
        .and_then(|s| s.parse::<u32>().ok())
        .unwrap_or(0);
    let channels = audio.get("channels").and_then(|v| v.as_u64()).unwrap_or(0) as u32;
    let codec_raw = audio.get("codec_name").and_then(|v| v.as_str()).unwrap_or("").trim();
    let codec = if codec_raw.is_empty() { "未知".to_string() } else { codec_raw.to_string() };

    let format = probe.get("format");
    let bit_rate = |v: &serde_json::Value| v.get("bit_rate")?.as_str()?.parse::<u64>().ok().filter(|b| *b > 0);
    let bitrate_kbps = format.and_then(bit_rate).or_else(|| bit_rate(audio))
        .map(|v| (v as f64 / 1000.0).round() as u32);

    let container = format
        .and_then(|f| f.get("format_name"))
        .and_then(|v| v.as_str())
        .and_then(|s| s.split(',').next())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| {
            src.extension()
                .and_then(|e| e.to_str())
                .unwrap_or("")
                .to_ascii_lowercase()
        });

    // ---- 2. Decode a cached preview WAV (44.1 kHz / stereo / s16le) ----
    let cache_dir = preview_dir();
    std::fs::create_dir_all(&cache_dir).map_err(|_| "无法创建缓存目录，请检查临时目录权限".to_string())?;

    let key = preview_key(&path, track, &meta);

    let wav_path = cache_dir.join(format!("preview_{:016x}.wav", key));
    let probe_duration = format.and_then(|f| f.get("duration")?.as_str()?.parse::<f64>().ok())
        .filter(|d| d.is_finite() && *d > 0.0);
    let mut layout = cached_layout(&wav_path, probe_duration);
    if layout.is_none() {
        let tmp_path = cache_dir.join(format!("preview_{:016x}.wav.part", key));
        let _ = std::fs::remove_file(&tmp_path);

        let ffmpeg = tool("ffmpeg.exe")?;
        let mut dec_cmd = Command::new(&ffmpeg);
        dec_cmd
            .args(["-hide_banner", "-loglevel", "error", "-nostdin", "-y", "-i"])
            .arg(&src)
            .args(["-vn", "-sn", "-dn", "-map", &format!("0:a:{track}"), "-ar", "44100", "-ac", "2", "-c:a", "pcm_s16le", "-f", "wav"])
            .arg(&tmp_path)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::piped());
        hide_console(&mut dec_cmd);
        let dec_out = dec_cmd
            .output()
            .map_err(|_| "无法运行 FFmpeg 组件（ffmpeg.exe）".to_string())?;

        layout = cached_layout(&tmp_path, probe_duration);
        if !dec_out.status.success() || layout.is_none() {
            let _ = std::fs::remove_file(&tmp_path);
            return Err("无法解码这个文件，可能格式损坏或不受支持".into());
        }
        if std::fs::rename(&tmp_path, &wav_path).is_err() {
            // Another instance may have published a complete preview first.
            let _ = std::fs::remove_file(&tmp_path);
            layout = cached_layout(&wav_path, probe_duration);
        }
    }
    let (duration, pcm_offset) = layout.ok_or("无法写入预览缓存，请检查临时目录权限")?;

    let name = src
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| "未命名".to_string());

    Ok(MediaInfo {
        path,
        name,
        wav_path: wav_path.to_string_lossy().into_owned(),
        pcm_offset,
        lyrics: companion_lyrics(&src),
        duration_sec: duration,
        sample_rate,
        channels,
        codec,
        bitrate_kbps,
        container,
        has_video,
        audio_tracks,
        track,
        size_bytes,
    })
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

#[tauri::command]
fn get_startup_file() -> Option<String> {
    std::env::args_os().skip(1).find_map(|arg| {
        let text = arg.to_string_lossy();
        if text.starts_with('-') {
            return None;
        }
        let p = PathBuf::from(&arg);
        if p.is_file() {
            Some(p.to_string_lossy().into_owned())
        } else {
            None
        }
    })
}

#[tauri::command]
fn default_output_dir() -> Result<String, String> {
    let profile = std::env::var_os("USERPROFILE").filter(|v| !v.is_empty());
    let base = match profile {
        Some(dir) => PathBuf::from(dir).join("Music"),
        None => std::env::current_exe()
            .ok()
            .and_then(|p| p.parent().map(|d| d.to_path_buf()))
            .ok_or_else(|| "无法确定默认输出目录".to_string())?,
    };
    let dir = base.join("铃声台");
    std::fs::create_dir_all(&dir).map_err(|_| "无法创建默认输出目录".to_string())?;
    Ok(dir.to_string_lossy().into_owned())
}

#[tauri::command]
async fn open_media(path: String, track: Option<usize>) -> Result<MediaInfo, String> {
    tauri::async_runtime::spawn_blocking(move || open_track(path, track.unwrap_or(0)))
        .await
        .map_err(|_| "读取文件失败".to_string())?
}

const PREVIEW_CHUNK: usize = 4 * 1024 * 1024;

fn preview_chunk(path: &Path, offset: u64) -> std::io::Result<Vec<u8>> {
    use std::io::{Seek, SeekFrom};
    let mut file = std::fs::File::open(path)?;
    let size = file.metadata()?.len().saturating_sub(offset).min(PREVIEW_CHUNK as u64);
    let mut bytes = vec![0; size as usize];
    file.seek(SeekFrom::Start(offset))?;
    file.read_exact(&mut bytes)?;
    Ok(bytes)
}

#[tauri::command]
async fn read_preview(wav_path: String, offset: u64) -> Result<tauri::ipc::Response, String> {
    const FAIL: &str = "预览音频读取失败";
    tauri::async_runtime::spawn_blocking(move || {
        let path = Path::new(&wav_path);
        if path.parent() != Some(preview_dir().as_path())
            || !path.file_name().and_then(|s| s.to_str()).is_some_and(preview_name)
            || !path.symlink_metadata().is_ok_and(|m| m.is_file()) {
            return Err(FAIL.into());
        }
        preview_chunk(path, offset).map(tauri::ipc::Response::new).map_err(|_| FAIL.to_string())
    }).await.map_err(|_| FAIL.to_string())?
}

#[tauri::command]
fn reveal_in_folder(path: String) -> Result<(), String> {
    let given = PathBuf::from(path);
    if given.as_os_str().is_empty() {
        return Err("找不到文件".into());
    }
    let absolute = if given.is_absolute() {
        given
    } else {
        std::env::current_dir().map(|d| d.join(&given)).unwrap_or(given)
    };

    let mut cmd = Command::new("explorer");
    if absolute.exists() {
        // explorer.exe expects the raw `/select,"<path>"` form (no backslash escaping).
        #[cfg(windows)]
        cmd.raw_arg(format!("/select,\"{}\"", absolute.to_string_lossy()));
        #[cfg(not(windows))]
        cmd.arg(&absolute);
    } else if let Some(parent) = absolute.parent().filter(|d| d.is_dir()) {
        #[cfg(windows)]
        cmd.raw_arg(format!("\"{}\"", parent.to_string_lossy()));
        #[cfg(not(windows))]
        cmd.arg(parent);
    } else {
        return Err("找不到文件".into());
    }

    cmd.spawn().map_err(|_| "无法打开资源管理器".to_string())?;
    Ok(())
}

pub fn run() {
    let app = tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .manage(export::ExportState::default())
        .manage(ActivePreview::default())
        .invoke_handler(tauri::generate_handler![
            retain_preview,
            spectrum::chorus_spectrum,
            get_startup_file,
            default_output_dir,
            open_media,
            read_preview,
            export::preview_ringtone,
            export::export_ringtone,
            export::cancel_export,
            reveal_in_folder
        ])
        .build(tauri::generate_context!())
        .expect("error while building 铃声台");
    app.run(|handle, event| {
        if let tauri::RunEvent::Exit = event {
            use tauri::Manager;
            handle.state::<export::ExportState>().kill_all();
        }
    });
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;

    fn wav_bytes(byte_rate: u32, data_size: u32, extra_list_chunk: bool) -> Vec<u8> {
        let mut b = Vec::new();
        b.extend_from_slice(b"RIFF");
        b.extend_from_slice(&0u32.to_le_bytes());
        b.extend_from_slice(b"WAVE");
        if extra_list_chunk {
            b.extend_from_slice(b"LIST");
            b.extend_from_slice(&5u32.to_le_bytes()); // odd size -> 1 pad byte
            b.extend_from_slice(b"INFOx");
            b.push(0);
        }
        b.extend_from_slice(b"fmt ");
        b.extend_from_slice(&16u32.to_le_bytes());
        b.extend_from_slice(&1u16.to_le_bytes()); // PCM
        b.extend_from_slice(&2u16.to_le_bytes()); // channels
        b.extend_from_slice(&44100u32.to_le_bytes()); // sample rate
        b.extend_from_slice(&byte_rate.to_le_bytes());
        b.extend_from_slice(&4u16.to_le_bytes()); // block align
        b.extend_from_slice(&16u16.to_le_bytes()); // bits
        b.extend_from_slice(b"data");
        b.extend_from_slice(&data_size.to_le_bytes());
        b.extend_from_slice(&vec![0u8; data_size.min(16) as usize]);
        b
    }

    #[test]
    fn wav_duration_from_header() {
        let b = wav_bytes(176_400, 882_000, false);
        let d = parse_wav_duration(&b).unwrap();
        assert!((d - 5.0).abs() < 1e-9, "got {d}");
    }

    #[test]
    fn wav_duration_with_extra_chunk_before_data() {
        let b = wav_bytes(176_400, 352_800, true);
        assert_eq!(wav_layout(&b[..58]), Some((2.0, 58)));
        let d = parse_wav_duration(&b).unwrap();
        assert!((d - 2.0).abs() < 1e-9, "got {d}");
    }

    #[test]
    fn wav_duration_rejects_non_wav() {
        assert!(parse_wav_duration(b"not a wav file at all").is_none());
        assert!(parse_wav_duration(b"").is_none());
        assert!(parse_wav_duration(b"RIFF\x00\x00\x00\x00WAVE").is_none());
    }

    fn temp_test_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("jtoneharbor-unit-{}-{}", tag, std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn cache_budget_keeps_active_file_and_ignores_unrelated_files() {
        let dir = temp_test_dir("budget");
        let current = dir.join("preview_0000000000000001.wav");
        let stale = dir.join("preview_0000000000000002.wav");
        let other = dir.join("preview_recording.wav");
        for path in [&current, &stale, &other] { std::fs::write(path, [0u8; 64]).unwrap(); }
        prune_preview_cache(&dir, &current, 128);
        assert!(stale.exists());
        prune_preview_cache(&dir, &current, 100);
        assert!(current.exists() && other.exists() && !stale.exists());
        prune_preview_cache(&dir, &current, 1);
        assert!(current.exists());
        for path in [&current, &other] { std::fs::remove_file(path).unwrap(); }
        std::fs::remove_dir(dir).unwrap();
    }

    #[test]
    fn companion_lyrics_are_optional_and_limited() {
        let dir = temp_test_dir("lrc");
        let song = dir.join("Test+Track-A&B.mp3");
        assert!(companion_lyrics(&song).is_none());
        let file = dir.join("Test Track-A&amp;B-歌词.lrc");
        std::fs::write(&file, "[00:03.2]sample").unwrap();
        assert_eq!(companion_lyrics(&song).as_deref(), Some("[00:03.2]sample"));
        std::fs::write(&file, vec![b'x'; 262145]).unwrap();
        assert!(companion_lyrics(&song).is_none());
        std::fs::remove_file(file).unwrap();
        std::fs::remove_dir(dir).unwrap();
    }

    #[test]
    fn spectrum_preserves_block_alignment_and_energy() {
        let mut samples = vec![0_u8; (11 * 512 * 2 + 77) * 4];
        samples[..4].copy_from_slice(&0.5_f32.to_le_bytes());
        let bins = crate::spectrum::extract(&samples).unwrap();
        assert_eq!(bins.len(), 2 * 30 * 8);
        let value = |i: usize| f64::from_le_bytes(bins[i*8..i*8+8].try_into().unwrap());
        assert!((value(0) - 0.25 / 512.0 / 11.0).abs() < 1e-12);
        assert_eq!(value(30), 0.0);
        assert!(crate::spectrum::extract(&samples[1..]).is_err());
    }

    #[test]
    fn video_tracks_are_distinct_and_bound_to_their_preview() {
        let Some(path) = std::env::var_os("JTONEHARBOR_TEST_DUAL") else { return };
        let path = path.to_string_lossy().into_owned();
        let first = open_track(path.clone(), 0).unwrap();
        let second = open_track(path.clone(), 1).unwrap();
        assert_eq!(first.audio_tracks.len(), 2);
        assert_ne!(first.wav_path, second.wav_path);
        assert_eq!(second.codec, "mp3");
        assert!(matches_preview(&path, 1, &second.wav_path));
        assert!(!matches_preview(&path, 0, &second.wav_path));
        assert!(open_track(path, 2).is_err());
    }

    #[test]
    fn open_media_missing_file() {
        let err = open_media_sync("Z:/definitely/not/here.mp3".into()).unwrap_err();
        assert_eq!(err, "找不到这个文件");
    }

    #[test]
    fn open_media_end_to_end_with_local_ffmpeg() {
        let ffmpeg = match tool("ffmpeg.exe") {
            Ok(p) => p,
            Err(_) => return, // ffmpeg not installed: skip
        };
        let dir = temp_test_dir("media");
        let wav = dir.join("测试 tone.wav");

        let status = Command::new(&ffmpeg)
            .args(["-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "sine=frequency=440:duration=2", "-ar", "48000", "-ac", "1", "-c:a", "pcm_s16le", "-y"])
            .arg(&wav)
            .status()
            .unwrap();
        assert!(status.success());

        let info = open_media_sync(wav.to_string_lossy().into_owned()).unwrap();
        assert_eq!(info.name, "测试 tone.wav");
        assert!((info.duration_sec - 2.0).abs() < 0.01, "duration {}", info.duration_sec);
        assert_eq!(info.sample_rate, 48000);
        assert_eq!(info.channels, 1);
        assert_eq!(info.codec, "pcm_s16le");
        assert_eq!(info.container, "wav");
        assert!(!info.has_video);
        assert!(info.size_bytes > 44);
        assert!(Path::new(&info.wav_path).is_file());
        assert!(tauri::async_runtime::block_on(read_preview(info.wav_path.clone(), 0)).is_ok());

        // The preview must be 44.1 kHz stereo s16le and its header duration must match.
        let preview = std::fs::read(&info.wav_path).unwrap();
        let preview_dur = parse_wav_duration(&preview).unwrap();
        assert!((preview_dur - info.duration_sec).abs() < 1e-9);
        let mut bytes = [0u8; 4];
        bytes.copy_from_slice(&preview[24..28]);
        assert_eq!(u32::from_le_bytes(bytes), 44_100);
        let mut ch = [0u8; 2];
        ch.copy_from_slice(&preview[22..24]);
        assert_eq!(u16::from_le_bytes(ch), 2);

        // Second call hits the cache and returns the same preview path.
        let info2 = open_media_sync(wav.to_string_lossy().into_owned()).unwrap();
        assert_eq!(info.wav_path, info2.wav_path);

        // A truncated cache can still have a valid WAV header. Reopen must rebuild it.
        std::fs::write(&info.wav_path, &preview[..128]).unwrap();
        let rebuilt = open_media_sync(wav.to_string_lossy().into_owned()).unwrap();
        assert_eq!(std::fs::metadata(&rebuilt.wav_path).unwrap().len(), preview.len() as u64);

        // The audio-only build can read a video track but cannot create one.
        let mp4 = std::env::var_os("JTONEHARBOR_TEST_VIDEO").map(PathBuf::from).unwrap_or_else(|| {
            let clip = dir.join("clip.mp4");
            let status = Command::new(&ffmpeg)
                .args(["-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "testsrc=size=64x64:rate=10:duration=1", "-f", "lavfi", "-i", "sine=frequency=440:duration=1", "-c:v", "mpeg4", "-c:a", "aac", "-shortest", "-y"])
                .arg(&clip).status().unwrap();
            assert!(status.success(), "supply JTONEHARBOR_TEST_VIDEO for audio-only builds");
            clip
        });
        let vinfo = open_media_sync(mp4.to_string_lossy().into_owned()).unwrap();
        assert!(vinfo.has_video && vinfo.duration_sec > 0.5);

        // A plain text file is rejected with a user-facing error.
        let txt = dir.join("note.txt");
        std::fs::write(&txt, "hello, not audio").unwrap();
        let err = open_media_sync(txt.to_string_lossy().into_owned()).unwrap_err();
        assert!(err == "这个文件里没有音轨" || err == "无法识别这个文件，可能不是音频文件", "unexpected: {err}");

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn preview_reads_are_bounded_and_reassemble_exactly() {
        let dir = temp_test_dir("chunks");
        let path = dir.join("sample.wav");
        let mut data = vec![123; PREVIEW_CHUNK + 7];
        data[PREVIEW_CHUNK..].fill(7);
        std::fs::write(&path, &data).unwrap();
        let mut result = preview_chunk(&path, 0).unwrap();
        assert_eq!(result.len(), PREVIEW_CHUNK);
        result.extend(preview_chunk(&path, PREVIEW_CHUNK as u64).unwrap());
        assert_eq!(result, data);
        assert!(preview_chunk(&path, data.len() as u64).unwrap().is_empty());
        std::fs::remove_file(path).unwrap();
        std::fs::remove_dir(dir).unwrap();
    }

    #[test]
    fn read_preview_rejects_non_wav() {
        let dir = temp_test_dir("preview");
        let txt = dir.join("a.txt");
        std::fs::write(&txt, b"abc").unwrap();
        let read = |p: &Path| tauri::async_runtime::block_on(read_preview(p.to_string_lossy().into_owned(), 0));
        assert_eq!(read(&txt).err().unwrap(), "预览音频读取失败");
        assert_eq!(read(&dir.join("missing.wav")).err().unwrap(), "预览音频读取失败");
        let wav = dir.join("preview_1234567890abcdef.wav");
        std::fs::write(&wav, b"RIFFdata").unwrap();
        assert!(read(&wav).is_err(), "reject paths outside the preview cache");
        let _ = std::fs::remove_dir_all(&dir);
    }
}
