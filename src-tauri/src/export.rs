use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::fs;
use std::io::{BufRead, BufReader, Read};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use tauri::{AppHandle, Emitter};

use crate::{hide_console, tool};

// ---------------------------------------------------------------------------
// Wire types
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportRequest {
    pub id: String,
    pub wav_path: String,
    pub name_base: String,
    pub output_dir: String,
    pub start_sec: f64,
    pub end_sec: f64,
    pub preset: String,
    pub bitrate_kbps: Option<u32>,
    pub channels: u32,
    pub fade_in_sec: f64,
    pub fade_out_sec: f64,
    pub gain_db: f64,
    pub source: Option<SourceTrack>,
    #[serde(default)]
    pub whole: bool,
}

#[derive(Debug, Clone, Deserialize)]
pub struct SourceTrack {
    pub path: String,
    pub track: usize,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportResult {
    pub output_path: String,
    pub file_name: String,
    pub duration_sec: f64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportProgress {
    pub id: String,
    pub fraction: f64,
}

// ---------------------------------------------------------------------------
// Shared export state (running children + cancel flags)
// ---------------------------------------------------------------------------

#[derive(Clone)]
pub struct RunningExport {
    /// `None` until FFmpeg has been spawned: a cancel may arrive before that.
    pub child: Arc<Mutex<Option<Child>>>,
    pub cancelled: Arc<AtomicBool>,
    /// (temp_path, final output path) to remove if the app exits mid-export.
    pub cleanup_paths: Arc<(PathBuf, PathBuf)>,
}

impl RunningExport {
    fn cancel(&self) {
        self.cancelled.store(true, Ordering::SeqCst);
        if let Ok(mut slot) = self.child.lock() {
            if let Some(child) = slot.as_mut() {
                let _ = child.kill();
            }
        }
    }
}

#[derive(Clone, Default)]
pub struct ExportState {
    running: Arc<Mutex<HashMap<String, RunningExport>>>,
}

impl ExportState {
    fn register(&self, id: String, entry: RunningExport) {
        let mut map = self.running.lock().unwrap_or_else(|e| e.into_inner());
        map.insert(id, entry);
    }

    pub fn unregister(&self, id: &str) {
        let mut map = self.running.lock().unwrap_or_else(|e| e.into_inner());
        map.remove(id);
    }

    /// Mark a job cancelled and kill its child if it has been spawned already.
    /// Works while the job is still being prepared, so an immediate cancel is kept.
    fn request_cancel(&self, id: &str) {
        let target = {
            let map = self.running.lock().unwrap_or_else(|e| e.into_inner());
            map.get(id).cloned()
        };
        if let Some(entry) = target {
            entry.cancel();
        }
    }

    /// Kill any in-flight ffmpeg jobs and remove their placeholder/temp files
    /// (called when the app exits mid-export).
    pub fn kill_all(&self) {
        let entries: Vec<RunningExport> = {
            let map = self.running.lock().unwrap_or_else(|e| e.into_inner());
            map.values().cloned().collect()
        };
        for entry in entries {
            entry.cancel();
            cleanup(&entry.cleanup_paths.0, &entry.cleanup_paths.1);
        }
    }
}

// ---------------------------------------------------------------------------
// Pure planning helpers
// ---------------------------------------------------------------------------

pub const MAX_NAME_CHARS: usize = 60;

pub fn preset_ext(preset: &str) -> Result<&'static str, String> {
    match preset {
        "m4r" => Ok("m4r"),
        "m4a" => Ok("m4a"),
        "mp3" => Ok("mp3"),
        "ogg" => Ok("ogg"),
        "amr" => Ok("amr"),
        "wav" => Ok("wav"),
        _ => Err("不支持的导出格式".into()),
    }
}

/// Maximum allowed duration (seconds) for a preset.
pub fn max_duration(preset: &str) -> Option<f64> {
    match preset {
        "m4r" => Some(40.0),
        "amr" => Some(30.0),
        _ => None,
    }
}

pub fn clamp_duration(preset: &str, duration: f64) -> f64 {
    match max_duration(preset) {
        Some(max) => duration.min(max),
        None => duration,
    }
}

/// Validate the request and return the effective (clamped) export duration.
pub fn effective_duration(req: &ExportRequest) -> Result<f64, String> {
    preset_ext(&req.preset)?;

    if req.channels != 1 && req.channels != 2 {
        return Err("声道设置无效，仅支持单声道或双声道".into());
    }
    if let Some(b) = req.bitrate_kbps {
        if !(32..=512).contains(&b) {
            return Err("码率需要在 32 到 512 kbps 之间".into());
        }
    }
    if ![req.start_sec, req.end_sec, req.fade_in_sec, req.fade_out_sec, req.gain_db]
        .iter()
        .all(|v| v.is_finite())
    {
        return Err("导出参数无效".into());
    }
    if req.start_sec < 0.0 {
        return Err("开始时间不能小于 0".into());
    }
    if req.whole && (req.start_sec != 0.0 || max_duration(&req.preset).is_some()
        || req.fade_in_sec != 0.0 || req.fade_out_sec != 0.0 || req.gain_db != 0.0) {
        return Err("完整提取不支持截断或音效".into());
    }
    if let Some(source) = &req.source {
        if !req.whole || !crate::matches_preview(&source.path, source.track, &req.wav_path) {
            return Err("源视频已变化，请重新打开视频".into());
        }
    }
    let duration = req.end_sec - req.start_sec;
    // 0.2 s must be accepted even though 1.7 - 1.5 == 0.19999999999999996 in f64.
    if !(duration >= 0.2 - 1e-9) {
        return Err("选区太短，至少要 0.2 秒".into());
    }
    Ok(clamp_duration(&req.preset, duration))
}

/// Format a number with up to 3 decimals, stripping trailing zeros ("2.5", "0.25", "0").
pub fn fmt_num(value: f64) -> String {
    let rounded = (value * 1000.0).round() / 1000.0;
    let text = format!("{:.3}", rounded);
    let trimmed = text.trim_end_matches('0').trim_end_matches('.');
    if trimmed.is_empty() || trimmed == "-0" {
        "0".to_string()
    } else {
        trimmed.to_string()
    }
}

/// Clamp fades to [0, dur]; if they overlap, shrink fade-out so the sum fits.
pub fn normalize_fades(fade_in: f64, fade_out: f64, dur: f64) -> (f64, f64) {
    let fin = fade_in.clamp(0.0, dur);
    let mut fout = fade_out.clamp(0.0, dur);
    if fin + fout > dur {
        fout = (dur - fin).max(0.0);
    }
    (fin, fout)
}

/// Build the `-af` filter chain; `None` when no filter is needed.
pub fn build_filter(fade_in: f64, fade_out: f64, gain_db: f64, dur: f64) -> Option<String> {
    let mut parts: Vec<String> = Vec::new();
    let (fin, fout) = normalize_fades(fade_in, fade_out, dur);

    if fin >= 0.02 {
        parts.push(format!("afade=t=in:st=0:d={}", fmt_num(fin)));
    }
    if fout >= 0.02 {
        let start = (dur - fout).max(0.0);
        parts.push(format!("afade=t=out:st={}:d={}", fmt_num(start), fmt_num(fout)));
    }
    if gain_db.abs() >= 0.05 {
        // Boost/cut first, then a peak limiter with auto leveling disabled so the
        // gain actually takes effect while peaks stay below full scale.
        parts.push(format!("volume={}dB", fmt_num(gain_db)));
        parts.push("alimiter=limit=0.98:level=false".to_string());
    }

    if parts.is_empty() {
        None
    } else {
        Some(parts.join(","))
    }
}

/// Build the full ffmpeg argument list for an export.
pub fn build_args(req: &ExportRequest, temp_path: &str, duration: f64) -> Result<Vec<String>, String> {
    preset_ext(&req.preset)?;

    let mut args = ["-hide_banner", "-loglevel", "error", "-nostdin", "-progress", "pipe:1", "-nostats"]
        .map(String::from).to_vec();
    if let Some(source) = &req.source {
        let mux = match req.preset.as_str() {
            "m4a" => "ipod", "mp3" => "mp3", "ogg" => "ogg",
            _ => return Err("原音轨不支持该封装格式".into()),
        };
        args.extend(["-i", &source.path, "-vn", "-sn", "-dn", "-map", &format!("0:a:{}",source.track),
            "-map_metadata", "-1", "-map_chapters", "-1", "-c:a", "copy", "-f", mux, "-y", temp_path].map(String::from));
        return Ok(args);
    }
    if !req.whole {
        args.extend(["-ss".into(), fmt_num(req.start_sec), "-t".into(), fmt_num(duration)]);
    }
    args.extend(["-i", &req.wav_path, "-vn", "-sn", "-dn", "-map", "0:a:0", "-map_metadata", "-1"].map(String::from));

    if let Some(filter) = build_filter(req.fade_in_sec, req.fade_out_sec, req.gain_db, duration) {
        args.push("-af".into());
        args.push(filter);
    }

    let channels = req.channels.to_string();
    let encoded = |codec: &str, mux: &str| {
        let bitrate = format!("{}k", req.bitrate_kbps.unwrap_or(192));
        ["-c:a", codec, "-b:a", &bitrate, "-ar", "44100", "-ac", &channels, "-f", mux].map(String::from)
    };
    match req.preset.as_str() {
        "m4r" | "m4a" => args.extend(encoded("aac", "ipod")),
        "mp3" => args.extend(encoded("libmp3lame", "mp3")),
        "ogg" => args.extend(encoded("libvorbis", "ogg")),
        // AMR-NB ignores the requested channel count and bitrate; WAV has no bitrate option.
        "amr" => args.extend(["-c:a", "libopencore_amrnb", "-ar", "8000", "-ac", "1", "-b:a", "12.2k", "-f", "amr"].map(String::from)),
        "wav" => args.extend(["-c:a", "pcm_s16le", "-ar", "44100", "-ac", &channels, "-f", "wav"].map(String::from)),
        _ => return Err("不支持的导出格式".into()),
    }

    args.push("-y".into());
    args.push(temp_path.to_string());
    Ok(args)
}

/// Make a string safe as a Windows file name stem.
pub fn sanitize_base(input: &str) -> String {
    let mut replaced = String::with_capacity(input.len());
    for ch in input.trim().chars() {
        let invalid = ch.is_control() || matches!(ch, '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*');
        if invalid {
            replaced.push(' ');
        } else {
            replaced.push(ch);
        }
    }

    let collapsed = replaced.split_whitespace().collect::<Vec<_>>().join(" ");
    let trimmed = collapsed.trim_end_matches(['.', ' ']).trim();
    let truncated: String = trimmed.chars().take(MAX_NAME_CHARS).collect();
    let cleaned = truncated.trim_end_matches(['.', ' ']).trim();

    if cleaned.is_empty() {
        return "铃声".to_string();
    }
    if is_reserved_device_name(cleaned) {
        return format!("_{cleaned}");
    }
    cleaned.to_string()
}

fn is_reserved_device_name(name: &str) -> bool {
    let stem = name.split('.').next().unwrap_or(name).trim().to_ascii_uppercase();
    matches!(stem.as_str(), "CON" | "PRN" | "AUX" | "NUL")
        || ((stem.starts_with("COM") || stem.starts_with("LPT"))
            && stem.len() == 4
            && stem.as_bytes()[3].is_ascii_digit()
            && stem.as_bytes()[3] != b'0')
}

pub fn candidate_name(base: &str, ext: &str, index: u32) -> String {
    if index <= 1 {
        format!("{base}.{ext}")
    } else {
        format!("{base} ({index}).{ext}")
    }
}

fn candidate_names<'a>(base: &'a str, ext: &'a str) -> impl Iterator<Item = String> + 'a {
    (1..=999).map(move |i| candidate_name(base, ext, i))
}

/// FFmpeg may overwrite only the empty .part reserved by this job.
fn reserve_output_paths(dir: &Path, base: &str, ext: &str) -> Result<(PathBuf, PathBuf), String> {
    const WRITE_ERROR: &str = "无法写入输出目录，请检查权限或磁盘空间";
    for name in candidate_names(base, ext) {
        let output = dir.join(&name);
        let part = dir.join(format!("{name}.part"));
        if let Err(e) = fs::File::create_new(&output) {
            if e.kind() == std::io::ErrorKind::AlreadyExists { continue; }
            return Err(WRITE_ERROR.into());
        }
        if let Err(e) = fs::File::create_new(&part) {
            fs::remove_file(&output).map_err(|_| "无法释放刚创建的输出占位文件")?;
            if e.kind() == std::io::ErrorKind::AlreadyExists { continue; }
            return Err(WRITE_ERROR.into());
        }
        return Ok((output, part));
    }
    Err("输出目录里同名文件太多了".into())
}

#[derive(Debug, Clone)]
pub struct ExportPlan {
    pub args: Vec<String>,
    pub duration: f64,
    pub output_path: PathBuf,
    pub temp_path: PathBuf,
    pub file_name: String,
}

/// Validate the request, reserve an output name and build the ffmpeg plan.
/// On success an empty placeholder file exists at `output_path`.
pub fn prepare_export(req: &ExportRequest) -> Result<ExportPlan, String> {
    let duration = effective_duration(req)?;

    let wav = Path::new(&req.wav_path);
    if req.wav_path.is_empty() || !wav.is_file() {
        return Err("找不到预览音频，请重新打开文件".into());
    }
    if req.output_dir.trim().is_empty() {
        return Err("请选择输出目录".into());
    }
    let out_dir = Path::new(&req.output_dir);
    fs::create_dir_all(out_dir).map_err(|_| "无法创建输出目录，请检查路径是否可写".to_string())?;

    let ext = preset_ext(&req.preset)?;
    let base = sanitize_base(&req.name_base);
    let (output_path, temp_path) = reserve_output_paths(out_dir, &base, ext)?;
    let file_name = output_path
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| format!("{base}.{ext}"));
    let args = match build_args(req, &temp_path.to_string_lossy(), duration) {
        Ok(args) => args,
        Err(e) => {
            cleanup(&temp_path, &output_path);
            return Err(e);
        }
    };

    Ok(ExportPlan {
        args,
        duration,
        output_path,
        temp_path,
        file_name,
    })
}

fn cleanup(temp_path: &Path, output_path: &Path) {
    let _ = fs::remove_file(temp_path);
    let _ = fs::remove_file(output_path);
}

pub fn truncate_chars(text: &str, max: usize) -> String {
    if text.chars().count() <= max {
        return text.to_string();
    }
    let mut out: String = text.chars().take(max.saturating_sub(1)).collect();
    out.push('…');
    out
}

fn failure_detail(stderr_text: &str) -> String {
    let line = stderr_text
        .lines()
        .rev()
        .map(|l| l.trim())
        .find(|l| !l.is_empty())
        .unwrap_or("FFmpeg 返回了错误");
    truncate_chars(line, 160)
}

// ---------------------------------------------------------------------------
// Execution
// ---------------------------------------------------------------------------

/// Remove the reserved placeholder and partial file on every error or unwind.
/// Disarm only after the atomic rename succeeds.
struct PlanCleanup<'a> {
    plan: &'a ExportPlan,
    armed: bool,
}

impl Drop for PlanCleanup<'_> {
    fn drop(&mut self) {
        if self.armed {
            cleanup(&self.plan.temp_path, &self.plan.output_path);
        }
    }
}

fn run_export(
    app: &AppHandle,
    state: &ExportState,
    req: &ExportRequest,
    plan: &ExportPlan,
    entry: &RunningExport,
) -> Result<ExportResult, String> {
    let mut guard = PlanCleanup { plan, armed: true };

    // Cancel pressed while the job was still being prepared: never spawn FFmpeg.
    if entry.cancelled.load(Ordering::SeqCst) {
        state.unregister(&req.id);
        return Err("已取消导出".into());
    }

    let ffmpeg = tool("ffmpeg.exe").inspect_err(|_| state.unregister(&req.id))?;
    let mut cmd = Command::new(&ffmpeg);
    cmd.args(&plan.args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    hide_console(&mut cmd);

    let mut child = cmd.spawn().map_err(|_| {
        state.unregister(&req.id);
        "无法启动 FFmpeg 组件（ffmpeg.exe）"
    })?;

    let stdout = child.stdout.take();
    let stderr = child.stderr.take();

    let stderr_thread = std::thread::spawn(move || {
        let mut buf = Vec::new();
        if let Some(mut s) = stderr {
            let _ = s.read_to_end(&mut buf);
        }
        String::from_utf8_lossy(&buf).into_owned()
    });

    // Publish the child so a cancel arriving now can kill it; if the cancel
    // landed while we were spawning, kill it right away.
    {
        let mut slot = entry.child.lock().unwrap_or_else(|e| e.into_inner());
        *slot = Some(child);
        if entry.cancelled.load(Ordering::SeqCst) {
            if let Some(c) = slot.as_mut() {
                let _ = c.kill();
            }
        }
    }

    // Read progress lines from stdout until the pipe closes.
    if let Some(out) = stdout {
        let mut reader = BufReader::new(out);
        let mut line = String::new();
        loop {
            line.clear();
            match reader.read_line(&mut line) {
                Ok(0) => break,
                Ok(_) => {
                    let trimmed = line.trim();
                    let value = trimmed
                        .strip_prefix("out_time_us=")
                        .or_else(|| trimmed.strip_prefix("out_time_ms="));
                    if let Some(v) = value {
                        if let Ok(us) = v.trim().parse::<i64>() {
                            if us >= 0 && plan.duration > 0.0 {
                                let seconds = us as f64 / 1_000_000.0;
                                let fraction = (seconds / plan.duration).clamp(0.0, 1.0);
                                if fraction.is_finite() {
                                    let _ = app.emit(
                                        "export-progress",
                                        ExportProgress {
                                            id: req.id.clone(),
                                            fraction,
                                        },
                                    );
                                }
                            }
                        }
                    }
                }
                Err(_) => break,
            }
        }
    }

    // Poll without holding the child lock for long, so cancel_export can grab it and kill.
    let status = loop {
        let polled = {
            let mut slot = entry.child.lock().unwrap_or_else(|e| e.into_inner());
            match slot.as_mut() {
                Some(child) => child.try_wait(),
                None => Ok(None),
            }
        };
        match polled {
            Ok(Some(s)) => break Ok(s),
            Ok(None) => std::thread::sleep(std::time::Duration::from_millis(20)),
            Err(e) => break Err(e),
        }
    };

    let stderr_text = stderr_thread.join().unwrap_or_default();
    state.unregister(&req.id);

    if entry.cancelled.load(Ordering::SeqCst) {
        return Err("已取消导出".into());
    }
    if !status.map_err(|_| "导出失败：无法等待 FFmpeg 进程")?.success() {
        return Err(format!("导出失败：{}", failure_detail(&stderr_text)));
    }

    let produced = fs::metadata(&plan.temp_path).map(|m| m.len()).unwrap_or(0);
    if produced < 64 {
        return Err("导出失败：没有生成有效的音频文件".into());
    }

    if fs::rename(&plan.temp_path, &plan.output_path).is_err() {
        // Antivirus / indexer may briefly hold the fresh file; retry once.
        std::thread::sleep(std::time::Duration::from_millis(80));
        fs::rename(&plan.temp_path, &plan.output_path)
            .map_err(|_| "无法保存导出文件，请检查文件是否被占用")?;
    }

    guard.armed = false;
    Ok(ExportResult {
        output_path: plan.output_path.to_string_lossy().into_owned(),
        file_name: plan.file_name.clone(),
        duration_sec: plan.duration,
    })
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

#[tauri::command]
pub async fn export_ringtone(
    app: AppHandle,
    state: tauri::State<'_, ExportState>,
    req: ExportRequest,
) -> Result<ExportResult, String> {
    let plan = prepare_export(&req)?;
    let shared = state.inner().clone();
    let id = req.id.clone();

    // Register before spawning the blocking task: a cancel that arrives while
    // FFmpeg is still starting must be remembered instead of silently ignored.
    let entry = RunningExport {
        child: Arc::new(Mutex::new(None)),
        cancelled: Arc::new(AtomicBool::new(false)),
        cleanup_paths: Arc::new((plan.temp_path.clone(), plan.output_path.clone())),
    };
    shared.register(id.clone(), entry.clone());

    let worker_state = shared.clone();
    let worker_entry = entry.clone();
    let joined = tauri::async_runtime::spawn_blocking(move || {
        run_export(&app, &worker_state, &req, &plan, &worker_entry)
    })
    .await;
    match joined {
        Ok(result) => result,
        Err(_) => {
            // The blocking task died before its own cleanup ran.
            shared.unregister(&id);
            cleanup(&entry.cleanup_paths.0, &entry.cleanup_paths.1);
            Err("导出任务异常终止".into())
        }
    }
}

// Encode with exactly the same muxer and filters as a saved file. Decode the
// result locally because WebView2 cannot play every output codec (notably AMR).
struct AuditionDir(PathBuf, &'static str);

impl Drop for AuditionDir {
    fn drop(&mut self) {
        // Only our private, exclusively-created job directory. Never touch outputDir.
        let _ = fs::remove_file(self.0.join("listen.wav"));
        let _ = fs::remove_file(self.0.join(format!("clip.{}", self.1)));
        let _ = fs::remove_file(self.0.join(format!("clip.{}.part", self.1)));
        let _ = fs::remove_dir(&self.0);
    }
}

#[tauri::command]
pub async fn preview_ringtone(
    app: AppHandle,
    state: tauri::State<'_, ExportState>,
    mut req: ExportRequest,
) -> Result<tauri::ipc::Response, String> {
    let duration = effective_duration(&req)?;
    if req.whole && duration > 900.0 {
        return Err("长音轨请用左侧播放试听，完整导出不受影响".into());
    }
    // Bound the IPC buffer, independently of the compressed file size.
    if duration > 900.0 {
        return Err("成品试听最多 15 分钟，请缩短选区；正常导出不受影响".into());
    }
    let stamp = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH)
        .map_err(|_| "无法创建试听任务")?.as_nanos();
    let dir = std::env::temp_dir().join(format!("jtoneharbor-listen-{}-{stamp}", std::process::id()));
    fs::create_dir(&dir).map_err(|_| "无法创建试听临时目录")?;
    let guard = AuditionDir(dir, preset_ext(&req.preset)?);
    req.output_dir = guard.0.to_string_lossy().into_owned();
    req.name_base = "clip".into();
    let result = export_ringtone(app, state, req).await?;
    tauri::async_runtime::spawn_blocking(move || {
        // WAV exports are already the exact PCM format required by the player.
        let wav = if guard.1 == "wav" {
            PathBuf::from(result.output_path)
        } else {
            let path = guard.0.join("listen.wav");
            let mut cmd = Command::new(tool("ffmpeg.exe")?);
            cmd.args(["-hide_banner", "-loglevel", "error", "-nostdin", "-n", "-i"])
                .arg(result.output_path)
                .args(["-vn", "-c:a", "pcm_s16le", "-f", "wav"])
                .arg(&path);
            hide_console(&mut cmd);
            let out = cmd.output().map_err(|_| "无法启动试听解码")?;
            if !out.status.success() {
                return Err(format!("无法试听：{}", failure_detail(&String::from_utf8_lossy(&out.stderr))));
            }
            path
        };
        let bytes = fs::read(wav).map_err(|_| "无法读取试听音频")?;
        if crate::parse_wav_duration(&bytes).is_none() {
            return Err("试听音频为空".to_owned());
        }
        Ok(tauri::ipc::Response::new(bytes))
    }).await.map_err(|_| "试听任务异常终止".to_owned())?
}

#[tauri::command]
pub fn cancel_export(state: tauri::State<'_, ExportState>, id: String) -> Result<(), String> {
    state.request_cancel(&id);
    Ok(())
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;

    fn req(preset: &str) -> ExportRequest {
        ExportRequest {
            id: "job-1".into(),
            source: None,
            whole: false,
            wav_path: "C:/tmp/preview.wav".into(),
            name_base: "我的铃声".into(),
            output_dir: "C:/tmp/out".into(),
            start_sec: 1.5,
            end_sec: 11.5,
            preset: preset.into(),
            bitrate_kbps: None,
            channels: 2,
            fade_in_sec: 0.0,
            fade_out_sec: 0.0,
            gain_db: 0.0,
        }
    }

    fn tail_after(args: &[String], marker: &str) -> Vec<String> {
        let pos = args.iter().position(|a| a == marker).expect("marker missing");
        args[pos..].to_vec()
    }

    fn has_seq(args: &[String], seq: &[&str]) -> bool {
        args.windows(seq.len()).any(|w| w.iter().zip(seq).all(|(a, b)| a == b))
    }

    #[test]
    fn raw_track_copy_maps_only_the_selected_stream_without_trim_or_effects() {
        let mut r = req("m4a");
        r.start_sec = 0.0;
        r.whole = true;
        r.source = Some(SourceTrack { path: "movie.mkv".into(), track: 1 });
        let args = build_args(&r, "music.m4a.part", 10.0).unwrap();
        assert!(has_seq(&args, &["-i", "movie.mkv"]));
        assert!(has_seq(&args, &["-map", "0:a:1"]));
        assert!(has_seq(&args, &["-c:a", "copy", "-f", "ipod"]));
        assert!(!args.iter().any(|x| matches!(x.as_str(), "-af"|"-t"|"-ss"|"-ac"|"-ar")));
        r.preset = "m4r".into();
        assert!(build_args(&r, "out.part", 10.0).is_err());
    }

    #[test]
    fn whole_track_does_not_clip_fractional_tail_or_accept_ringtone_caps() {
        let mut r = req("wav");
        r.whole = true;
        r.start_sec = 0.0;
        let args = build_args(&r, "out.wav.part", 11.5).unwrap();
        assert!(!args.iter().any(|s| matches!(s.as_str(), "-t" | "-ss" | "-af")));
        for p in ["m4r", "amr"] {
            r.preset = p.into();
            assert!(effective_duration(&r).is_err());
        }
    }

    #[test]
    fn common_prefix_and_output_flags() {
        let args = build_args(&req("mp3"), "C:/out/a.mp3.part", 10.0).unwrap();
        let expected_prefix = [
            "-hide_banner", "-loglevel", "error", "-nostdin", "-progress", "pipe:1", "-nostats",
            "-ss", "1.5", "-t", "10", "-i", "C:/tmp/preview.wav",
            "-vn", "-sn", "-dn", "-map", "0:a:0", "-map_metadata", "-1",
        ];
        assert_eq!(&args[..expected_prefix.len()], &expected_prefix);
        assert_eq!(args[args.len() - 2], "-y");
        assert_eq!(args[args.len() - 1], "C:/out/a.mp3.part");
        assert!(!args.iter().any(|a| a == "-af"), "no filter when fade/gain are zero");
    }

    #[test]
    fn preset_m4r_args() {
        let args = build_args(&req("m4r"), "x.m4r.part", 10.0).unwrap();
        assert!(has_seq(&args, &["-c:a", "aac", "-b:a", "192k", "-ar", "44100", "-ac", "2", "-f", "ipod"]), "{args:?}");
        assert!(!args.iter().any(|a| a == "-af"));
        assert_eq!(preset_ext("m4r").unwrap(), "m4r");
    }

    #[test]
    fn preset_m4a_args_respects_bitrate_and_channels() {
        let mut r = req("m4a");
        r.bitrate_kbps = Some(128);
        r.channels = 1;
        let args = build_args(&r, "x.m4a.part", 10.0).unwrap();
        assert!(has_seq(&args, &["-c:a", "aac", "-b:a", "128k", "-ar", "44100", "-ac", "1", "-f", "ipod"]), "{args:?}");
        assert_eq!(preset_ext("m4a").unwrap(), "m4a");
        assert_eq!(max_duration("m4a"), None);
    }

    #[test]
    fn preset_mp3_args() {
        let mut r = req("mp3");
        r.bitrate_kbps = Some(320);
        let args = build_args(&r, "x.mp3.part", 10.0).unwrap();
        assert!(has_seq(&args, &["-c:a", "libmp3lame", "-b:a", "320k", "-ar", "44100", "-ac", "2", "-f", "mp3"]), "{args:?}");
        assert_eq!(preset_ext("mp3").unwrap(), "mp3");
    }

    #[test]
    fn preset_ogg_args() {
        let args = build_args(&req("ogg"), "x.ogg.part", 10.0).unwrap();
        assert!(has_seq(&args, &["-c:a", "libvorbis", "-b:a", "192k", "-ar", "44100", "-ac", "2", "-f", "ogg"]), "{args:?}");
        let mut r = req("ogg");
        r.bitrate_kbps = Some(96);
        let args = build_args(&r, "x.ogg.part", 10.0).unwrap();
        assert!(has_seq(&args, &["-c:a", "libvorbis", "-b:a", "96k"]), "{args:?}");
        assert_eq!(preset_ext("ogg").unwrap(), "ogg");
    }

    #[test]
    fn preset_amr_args_override_channels_and_bitrate() {
        let mut r = req("amr");
        r.channels = 2;
        r.bitrate_kbps = Some(320);
        let args = build_args(&r, "x.amr.part", 10.0).unwrap();
        assert!(
            has_seq(&args, &["-c:a", "libopencore_amrnb", "-ar", "8000", "-ac", "1", "-b:a", "12.2k", "-f", "amr"]),
            "{args:?}"
        );
        assert!(!args.iter().any(|a| a == "320k"));
        assert!(!args.iter().any(|a| a == "2"));
        assert_eq!(preset_ext("amr").unwrap(), "amr");
    }

    #[test]
    fn preset_wav_args_ignore_bitrate() {
        let mut r = req("wav");
        r.channels = 1;
        r.bitrate_kbps = Some(320);
        let args = build_args(&r, "x.wav.part", 10.0).unwrap();
        assert!(has_seq(&args, &["-c:a", "pcm_s16le", "-ar", "44100", "-ac", "1", "-f", "wav"]), "{args:?}");
        assert!(!args.iter().any(|a| a == "-b:a"));
        assert_eq!(preset_ext("wav").unwrap(), "wav");
    }

    #[test]
    fn fade_and_gain_filter_chain() {
        let mut r = req("m4r");
        r.fade_in_sec = 0.5;
        r.fade_out_sec = 1.0;
        r.gain_db = 3.0;
        let args = build_args(&r, "x.m4r.part", 10.0).unwrap();
        let af = tail_after(&args, "-af");
        assert_eq!(
            af[1],
            "afade=t=in:st=0:d=0.5,afade=t=out:st=9:d=1,volume=3dB,alimiter=limit=0.98:level=false"
        );
        // -af must come before the codec arguments.
        let af_pos = args.iter().position(|a| a == "-af").unwrap();
        let codec_pos = args.iter().position(|a| a == "-c:a").unwrap();
        assert!(af_pos < codec_pos);
    }

    #[test]
    fn gain_only_uses_volume_and_limiter() {
        let mut r = req("mp3");
        r.gain_db = -6.0;
        let args = build_args(&r, "x.mp3.part", 4.0).unwrap();
        let af = tail_after(&args, "-af");
        assert_eq!(af[1], "volume=-6dB,alimiter=limit=0.98:level=false");
        // Tiny values are treated as no-ops.
        assert_eq!(build_filter(0.0, 0.0, 0.04, 4.0), None);
        assert_eq!(build_filter(0.01, 0.01, -0.01, 4.0), None);
    }

    #[test]
    fn fade_normalization_when_fades_exceed_duration() {
        // 8 + 5 > 10  =>  fade-out shrinks to 2
        assert_eq!(normalize_fades(8.0, 5.0, 10.0), (8.0, 2.0));
        // fade-in longer than the clip is clamped to dur, fade-out becomes 0
        assert_eq!(normalize_fades(12.0, 3.0, 10.0), (10.0, 0.0));
        // negative values clamp to 0
        assert_eq!(normalize_fades(-1.0, 2.0, 10.0), (0.0, 2.0));
        assert_eq!(normalize_fades(0.0, 99.0, 10.0), (0.0, 10.0));

        assert_eq!(
            build_filter(8.0, 5.0, 0.0, 10.0).unwrap(),
            "afade=t=in:st=0:d=8,afade=t=out:st=8:d=2"
        );
        assert_eq!(
            build_filter(12.0, 3.0, 0.0, 10.0).unwrap(),
            "afade=t=in:st=0:d=10"
        );
        assert_eq!(
            build_filter(0.25, 1.5, 0.0, 5.0).unwrap(),
            "afade=t=in:st=0:d=0.25,afade=t=out:st=3.5:d=1.5"
        );
    }

    #[test]
    fn duration_is_clamped_for_m4r_and_amr() {
        assert_eq!(clamp_duration("m4r", 55.3), 40.0);
        assert_eq!(clamp_duration("m4r", 12.0), 12.0);
        assert_eq!(clamp_duration("amr", 44.0), 30.0);
        assert_eq!(clamp_duration("amr", 30.0), 30.0);
        assert_eq!(clamp_duration("mp3", 200.0), 200.0);
        assert_eq!(clamp_duration("m4a", 400.0), 400.0);
        assert_eq!(clamp_duration("ogg", 90.0), 90.0);
        assert_eq!(clamp_duration("wav", 75.0), 75.0);

        let mut r = req("m4r");
        r.start_sec = 0.0;
        r.end_sec = 55.3;
        assert_eq!(effective_duration(&r).unwrap(), 40.0);
        r.preset = "amr".into();
        assert_eq!(effective_duration(&r).unwrap(), 30.0);
        r.preset = "mp3".into();
        assert!((effective_duration(&r).unwrap() - 55.3).abs() < 1e-9);

        // The clamped value is what gets passed to -t.
        let args = build_args(&req("m4r"), "x.m4r.part", clamp_duration("m4r", 55.3)).unwrap();
        assert!(has_seq(&args, &["-t", "40"]), "{args:?}");
    }

    #[test]
    fn validation_errors_are_chinese_and_specific() {
        let mut r = req("mp3");
        r.end_sec = r.start_sec + 0.1;
        assert_eq!(effective_duration(&r).unwrap_err(), "选区太短，至少要 0.2 秒");

        let mut r = req("mp3");
        r.end_sec = r.start_sec;
        assert_eq!(effective_duration(&r).unwrap_err(), "选区太短，至少要 0.2 秒");

        let mut r = req("mp3");
        r.start_sec = -1.0;
        assert_eq!(effective_duration(&r).unwrap_err(), "开始时间不能小于 0");

        let r = req("flac");
        assert_eq!(effective_duration(&r).unwrap_err(), "不支持的导出格式");

        let mut r = req("mp3");
        r.channels = 6;
        assert!(effective_duration(&r).is_err());

        let mut r = req("mp3");
        r.bitrate_kbps = Some(16);
        assert!(effective_duration(&r).is_err());
        r.bitrate_kbps = Some(1024);
        assert!(effective_duration(&r).is_err());
        r.bitrate_kbps = Some(32);
        assert!(effective_duration(&r).is_ok());
        r.bitrate_kbps = Some(512);
        assert!(effective_duration(&r).is_ok());

        let mut r = req("mp3");
        r.gain_db = f64::NAN;
        assert_eq!(effective_duration(&r).unwrap_err(), "导出参数无效");

        let mut r = req("mp3");
        r.fade_out_sec = f64::INFINITY;
        assert_eq!(effective_duration(&r).unwrap_err(), "导出参数无效");

        // Exactly 0.2 s is allowed.
        let mut r = req("mp3");
        r.end_sec = r.start_sec + 0.2;
        assert!(effective_duration(&r).is_ok());
    }

    #[test]
    fn sanitize_replaces_invalid_windows_chars() {
        assert_eq!(sanitize_base("  我的:铃声/测试?*<>|\"\\  "), "我的 铃声 测试");
        assert_eq!(sanitize_base("a<b>c:d\"e/f\\g|h?i*j"), "a b c d e f g h i j");
        assert_eq!(sanitize_base("line1\nline2\tline3"), "line1 line2 line3");
        assert_eq!(sanitize_base("测试音轨 - 示例 (Live).mp3"), "测试音轨 - 示例 (Live).mp3");
        assert_eq!(sanitize_base("   "), "铃声");
        assert_eq!(sanitize_base("???"), "铃声");
        assert_eq!(sanitize_base(""), "铃声");
        assert_eq!(sanitize_base("铃声...  "), "铃声");
        assert_eq!(sanitize_base("铃声. . ."), "铃声");
        assert_eq!(sanitize_base("  .hidden  "), ".hidden");
        assert_eq!(sanitize_base("CON"), "_CON");
        assert_eq!(sanitize_base("nul.txt"), "_nul.txt");
        assert_eq!(sanitize_base("COM1"), "_COM1");
        assert_eq!(sanitize_base("COM0"), "COM0");
        assert_eq!(sanitize_base("console"), "console");

        let long: String = "铃".repeat(80);
        let cleaned = sanitize_base(&long);
        assert_eq!(cleaned.chars().count(), 60);
        let long_mixed = format!("{}...", "a".repeat(59));
        assert_eq!(sanitize_base(&long_mixed), "a".repeat(59));
    }

    #[test]
    fn fmt_num_formats_for_ffmpeg() {
        assert_eq!(fmt_num(0.0), "0");
        assert_eq!(fmt_num(2.0), "2");
        assert_eq!(fmt_num(0.25), "0.25");
        assert_eq!(fmt_num(2.5), "2.5");
        assert_eq!(fmt_num(0.2), "0.2");
        assert_eq!(fmt_num(1.23456), "1.235");
        assert_eq!(fmt_num(-6.0), "-6");
        assert_eq!(fmt_num(-0.0001), "0");
    }

    #[test]
    fn unique_name_increments() {
        let existing = ["铃声.mp3", "铃声 (2).mp3", "铃声 (4).mp3"];
        let name = candidate_names("铃声", "mp3").find(|n| !existing.contains(&n.as_str())).unwrap();
        assert_eq!(name, "铃声 (3).mp3");
        let names: Vec<_> = candidate_names("a", "mp3").collect();
        assert_eq!(names.len(), 999);
        assert_eq!(names[0], "a.mp3");
        assert_eq!(names[1], "a (2).mp3");
        assert_eq!(names[998], "a (999).mp3");
    }

    #[test]
    fn reserve_output_path_creates_unique_files() {
        let dir = std::env::temp_dir().join(format!("jtoneharbor-unit-name-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();

        let p1 = reserve_output_paths(&dir, "铃声", "mp3").unwrap().0;
        assert_eq!(p1.file_name().unwrap().to_string_lossy(), "铃声.mp3");
        assert!(p1.is_file());

        let p2 = reserve_output_paths(&dir, "铃声", "mp3").unwrap().0;
        assert_eq!(p2.file_name().unwrap().to_string_lossy(), "铃声 (2).mp3");

        // Pre-existing files with content are never chosen.
        fs::write(&p2, b"user data").unwrap();
        let p3 = reserve_output_paths(&dir, "铃声", "mp3").unwrap().0;
        assert_eq!(p3.file_name().unwrap().to_string_lossy(), "铃声 (3).mp3");
        assert_eq!(fs::read(&p2).unwrap(), b"user data");

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn occupied_part_is_never_used_or_cleaned_by_another_export() {
        let dir = std::env::temp_dir().join(format!("jtoneharbor-pair-{}", std::process::id()));
        fs::create_dir(&dir).unwrap();
        let old = dir.join("clip.wav.part");
        let source = dir.join("source.wav");
        fs::write(&old, b"existing download").unwrap();
        fs::write(&source, b"RIFF....WAVE").unwrap();
        let mut r = req("wav");
        r.name_base = "clip".into();
        r.output_dir = dir.to_string_lossy().into_owned();
        r.wav_path = source.to_string_lossy().into_owned();
        let plan = prepare_export(&r).unwrap();
        assert_eq!(plan.file_name, "clip (2).wav");
        assert!(!dir.join("clip.wav").exists());
        assert!(plan.temp_path.is_file());
        drop(PlanCleanup { plan: &plan, armed: true });
        assert_eq!(fs::read(&old).unwrap(), b"existing download");
        assert!(!plan.output_path.exists() && !plan.temp_path.exists());
        for path in [old, source] { fs::remove_file(path).unwrap(); }
        fs::remove_dir(dir).unwrap();
    }

    #[test]
    fn failed_job_releases_only_its_own_reservation() {
        let dir = std::env::temp_dir().join(format!("jtoneharbor-guard-{}", std::process::id()));
        fs::create_dir(&dir).unwrap();
        let original = dir.join("clip.wav");
        fs::write(&original, b"untouched").unwrap();
        let mut r = req("wav");
        r.name_base = "clip".into();
        r.output_dir = dir.to_string_lossy().into_owned();
        r.wav_path = original.to_string_lossy().into_owned();
        let plan = prepare_export(&r).unwrap();
        fs::write(&plan.temp_path, b"partial").unwrap();
        drop(PlanCleanup { plan: &plan, armed: true });
        assert!(!plan.output_path.exists() && !plan.temp_path.exists());
        assert_eq!(fs::read(&original).unwrap(), b"untouched");
        fs::remove_file(original).unwrap();
        fs::remove_dir(dir).unwrap();
    }

    #[test]
    fn truncate_chars_is_char_safe() {
        let s = "铃".repeat(200);
        let t = truncate_chars(&s, 160);
        assert_eq!(t.chars().count(), 160);
        assert!(t.ends_with('…'));
        assert_eq!(truncate_chars("short", 160), "short");
    }

    #[test]
    fn cancel_before_spawn_is_recorded() {
        let state = ExportState::default();
        let entry = RunningExport {
            child: Arc::new(Mutex::new(None)),
            cancelled: Arc::new(AtomicBool::new(false)),
            cleanup_paths: Arc::new((PathBuf::from("x.part"), PathBuf::from("x"))),
        };
        state.register("job-early".into(), entry.clone());
        state.request_cancel("job-early");
        assert!(entry.cancelled.load(Ordering::SeqCst));
        // Unknown ids and repeated cancels are harmless.
        state.request_cancel("missing");
        state.request_cancel("job-early");
        state.unregister("job-early");
        assert!(state.running.lock().unwrap().is_empty());
    }

    #[test]
    fn prepare_export_reserves_placeholder_and_clamps() {
        let dir = std::env::temp_dir().join(format!("jtoneharbor-unit-prepare-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let wav = dir.join("preview.wav");
        fs::write(&wav, b"RIFF....WAVE").unwrap();
        let out_dir = dir.join("输出 目录");

        let mut r = req("m4r");
        r.wav_path = wav.to_string_lossy().into_owned();
        r.output_dir = out_dir.to_string_lossy().into_owned();
        r.name_base = "  A/B:C*D?  ".into();
        r.start_sec = 0.0;
        r.end_sec = 50.0;

        let plan = prepare_export(&r).unwrap();
        assert_eq!(plan.duration, 40.0);
        assert_eq!(plan.file_name, "A B C D.m4r");
        assert!(plan.output_path.is_file(), "placeholder reserved");
        assert_eq!(plan.temp_path.to_string_lossy(), format!("{}.part", plan.output_path.to_string_lossy()));
        assert!(has_seq(&plan.args, &["-t", "40"]), "{:?}", plan.args);
        assert_eq!(plan.args.last().unwrap(), &plan.temp_path.to_string_lossy());

        // A second identical request must pick " (2)".
        let plan2 = prepare_export(&r).unwrap();
        assert_eq!(plan2.file_name, "A B C D (2).m4r");

        // Missing preview WAV is rejected.
        r.wav_path = dir.join("nope.wav").to_string_lossy().into_owned();
        assert_eq!(prepare_export(&r).unwrap_err(), "找不到预览音频，请重新打开文件");

        let _ = fs::remove_dir_all(&dir);
    }
}
