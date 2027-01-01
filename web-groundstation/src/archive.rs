use super::*;
use axum::extract::{OriginalUri, Path, Request};
use serde::Deserialize;
use std::{
    process::Stdio,
    time::{SystemTime, UNIX_EPOCH},
};
use subtle::ConstantTimeEq;
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader},
    process::Command,
    sync::oneshot,
};
use tower_http::services::ServeFile;

#[derive(Default)]
pub struct Archive {
    pub directory: Option<PathBuf>,
    active: Mutex<StateData>,
    readers: Mutex<VecDeque<(String, Instant)>>,
    pub writer: tokio::sync::Mutex<()>,
}
#[derive(Default)]
struct StateData {
    started: Option<Instant>,
    last_video: Option<Instant>,
    stop_key: Option<String>,
    stop: Option<oneshot::Sender<()>>,
    name: Option<String>,
    sound: bool,
    mic: bool,
    notice: String,
}
#[derive(Deserialize)]
pub struct Options {
    rotated: bool,
    mirrored: bool,
    mic: bool,
}

pub(crate) fn authorized(app: &App, headers: &HeaderMap) -> bool {
    let Some(key) = headers.get("x-openfpv-operator") else {
        return false;
    };
    app.audio_key
        .borrow()
        .as_ref()
        .is_some_and(|expected| bool::from(expected.as_bytes().ct_eq(key.as_bytes())))
}

fn clip(name: &str) -> bool {
    name.strip_suffix(".webm")
        .and_then(|s| s.strip_prefix("openfpv-"))
        .is_some_and(|s| s.len() == 30 && s.bytes().all(|c| c.is_ascii_hexdigit() || c == b'-'))
}

fn media_cookie(key: &str) -> String {
    format!("fpv_media={key}; Path=/api/v1/recordings; Secure; HttpOnly; SameSite=Strict")
}

fn has_stop_cookie(state: &StateData, headers: &HeaderMap) -> bool {
    let Some(key) = &state.stop_key else {
        return false;
    };
    headers
        .get_all(header::COOKIE)
        .iter()
        .filter_map(|value| value.to_str().ok())
        .flat_map(|value| value.split(';'))
        .filter_map(|cookie| cookie.trim().strip_prefix("fpv_recording="))
        .any(|value| bool::from(key.as_bytes().ct_eq(value.as_bytes())))
}

fn can_read(app: &App, headers: &HeaderMap) -> bool {
    let readers = app.archive.readers.lock().unwrap();
    headers
        .get_all(header::COOKIE)
        .iter()
        .filter_map(|v| v.to_str().ok())
        .flat_map(|v| v.split(';'))
        .filter_map(|s| s.trim().strip_prefix("fpv_media="))
        .any(|v| {
            let matches = |k: &String| bool::from(v.as_bytes().ct_eq(k.as_bytes()));
            app.audio_key.borrow().as_ref().is_some_and(matches)
                || readers
                    .iter()
                    .any(|(k, t)| t.elapsed() < Duration::from_secs(1800) && matches(k))
        })
}

pub async fn unlock(
    State(app): State<App>,
    OriginalUri(uri): OriginalUri,
    headers: HeaderMap,
    passphrase: String,
) -> Response {
    if !same_origin(&headers, &uri, &app)
        || !bool::from(passphrase.as_bytes().ct_eq(app.passphrase.as_bytes()))
    {
        return StatusCode::FORBIDDEN.into_response();
    }
    let key = format!("{:032x}", rand::random::<u128>());
    let mut readers = app.archive.readers.lock().unwrap();
    if readers.len() >= 16 {
        readers.pop_front();
    }
    readers.push_back((key.clone(), Instant::now()));
    (
        StatusCode::NO_CONTENT,
        [(header::SET_COOKIE, media_cookie(&key))],
    )
        .into_response()
}

pub async fn list(State(app): State<App>, headers: HeaderMap) -> Response {
    if !authorized(&app, &headers) && !can_read(&app, &headers) {
        return StatusCode::FORBIDDEN.into_response();
    }
    let Some(dir) = &app.archive.directory else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let mut entries = match tokio::fs::read_dir(dir).await {
        Ok(e) => e,
        Err(_) => return StatusCode::INTERNAL_SERVER_ERROR.into_response(),
    };
    let mut files = Vec::new();
    while let Ok(Some(entry)) = entries.next_entry().await {
        let name = entry.file_name().to_string_lossy().into_owned();
        if clip(&name)
            && let Ok(meta) = entry.metadata().await
            && meta.is_file()
        {
            files.push((name, meta.len()));
        }
    }
    files.sort_unstable_by(|a, b| b.0.cmp(&a.0));
    if authorized(&app, &headers) {
        let Ok(key) = headers["x-openfpv-operator"].to_str() else {
            return StatusCode::FORBIDDEN.into_response();
        };
        return ([(header::SET_COOKIE, media_cookie(key))], Json(files)).into_response();
    }
    Json(files).into_response()
}

pub async fn media(State(app): State<App>, Path(name): Path<String>, req: Request) -> Response {
    let Some(dir) = &app.archive.directory else {
        return StatusCode::NOT_FOUND.into_response();
    };
    if !can_read(&app, req.headers()) {
        return StatusCode::FORBIDDEN.into_response();
    }
    if !clip(&name) {
        return StatusCode::NOT_FOUND.into_response();
    }
    let path = dir.join(&name);
    if !tokio::fs::symlink_metadata(&path)
        .await
        .is_ok_and(|m| m.is_file())
    {
        return StatusCode::NOT_FOUND.into_response();
    }
    let save = req.uri().query() == Some("download");
    let Ok(file) = ServeFile::new(path).try_call(req).await else {
        return StatusCode::INTERNAL_SERVER_ERROR.into_response();
    };
    let mut response = file.into_response();
    if save {
        response.headers_mut().insert(
            header::CONTENT_DISPOSITION,
            HeaderValue::from_str(&format!("attachment; filename=\"{name}\"")).unwrap(),
        );
    }
    response
}

pub(crate) fn available_bytes(path: &std::path::Path) -> Option<u64> {
    use std::os::unix::ffi::OsStrExt;
    let path = std::ffi::CString::new(path.as_os_str().as_bytes()).ok()?;
    let mut info = std::mem::MaybeUninit::<libc::statvfs>::uninit();
    // SAFETY: path stays NUL-terminated and statvfs initializes info on success.
    let info = unsafe {
        if libc::statvfs(path.as_ptr(), info.as_mut_ptr()) != 0 {
            return None;
        }
        info.assume_init()
    };
    (info.f_bavail as u64).checked_mul(info.f_frsize as u64)
}

impl Archive {
    pub fn new(directory: Option<PathBuf>) -> Self {
        Self {
            directory,
            ..Default::default()
        }
    }
    pub fn status(&self, headers: &HeaderMap) -> Option<serde_json::Value> {
        let free_bytes = available_bytes(self.directory.as_ref()?);
        let s = self.active.lock().unwrap();
        Some(
            serde_json::json!({"free_bytes":free_bytes,"elapsed_ms":s.started.map(age_ms),"name":s.name,"finishing":s.name.is_some() && s.stop.is_none(),"mic":s.mic,"sound":s.sound,"notice":s.notice,
                "can_stop":s.stop.is_some() && has_stop_cookie(&s, headers),
                "video_waiting":s.stop.is_some() && s.last_video.is_some_and(|at| at.elapsed() >= VIDEO_AGE)}),
        )
    }
}

pub async fn stop(
    State(app): State<App>,
    OriginalUri(uri): OriginalUri,
    headers: HeaderMap,
) -> StatusCode {
    if !same_origin(&headers, &uri, &app) {
        return StatusCode::FORBIDDEN;
    }
    let mut state = app.archive.active.lock().unwrap();
    if !authorized(&app, &headers) && !has_stop_cookie(&state, &headers) {
        return StatusCode::FORBIDDEN;
    }
    if let Some(stop) = state.stop.take() {
        let _ = stop.send(());
    }
    StatusCode::ACCEPTED
}

pub async fn start(
    State(app): State<App>,
    OriginalUri(uri): OriginalUri,
    headers: HeaderMap,
    Json(opts): Json<Options>,
) -> Response {
    if !same_origin(&headers, &uri, &app) || !authorized(&app, &headers) {
        return StatusCode::FORBIDDEN.into_response();
    }
    let Some(initial) = app
        .rover
        .fresh_frame()
        .filter(|_| app.archive.directory.is_some())
    else {
        return StatusCode::SERVICE_UNAVAILABLE.into_response();
    };
    let mut s = app.archive.active.lock().unwrap();
    if s.name.is_some() {
        return StatusCode::CONFLICT.into_response();
    }
    let ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis();
    let name = format!("openfpv-{ms:013}-{:016x}.webm", rand::random::<u64>());
    let (tx, rx) = oneshot::channel();
    let key = format!("{:032x}", rand::random::<u128>());
    *s = StateData {
        started: Some(Instant::now()),
        last_video: Some(initial.received),
        stop_key: Some(key.clone()),
        stop: Some(tx),
        name: Some(name.clone()),
        mic: opts.mic,
        ..Default::default()
    };
    drop(s);
    tokio::spawn(async move {
        let _writer = app.archive.writer.lock().await;
        let notice = match record(&app, &name, opts, rx, initial).await {
            Ok(message) => message,
            Err(e) => {
                eprintln!("Recording failed: {e:#}");
                "録画を保存できませんでした。基地局の空き容量とログを確認してください。"
            }
        };
        *app.archive.active.lock().unwrap() = StateData {
            notice: notice.into(),
            ..Default::default()
        };
    });
    let cookie = format!("fpv_recording={key}; Path=/api/v1; Secure; HttpOnly; SameSite=Strict");
    (StatusCode::ACCEPTED, [(header::SET_COOKIE, cookie)]).into_response()
}

async fn record(
    app: &App,
    name: &str,
    opts: Options,
    mut stop: oneshot::Receiver<()>,
    initial: Frame,
) -> Result<&'static str> {
    let dir = app.archive.directory.as_ref().unwrap();
    let partial = dir.join(format!("{name}.part"));
    let flip = match (opts.rotated, opts.mirrored) {
        (false, false) => 0,
        (true, false) => 2,
        (false, true) => 4,
        (true, true) => 5,
    };
    let mut shutdown = app.shutdown.clone();
    let mut child = Command::new("/usr/bin/python3")
        .arg(env::current_exe()?.with_file_name("record.py"))
        .arg(&partial)
        .arg(flip.to_string())
        .arg(if opts.mic { "1" } else { "0" })
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .kill_on_drop(true)
        .spawn()?;
    let mut input = child.stdin.take().unwrap();
    let mut reports = BufReader::new(child.stdout.take().unwrap()).lines();
    let mut timer = tokio::time::interval(Duration::from_millis(50));
    timer.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    let mut initial = Some(initial);
    let mut id = 0;
    let mut notice = "基地局に保存しました";
    loop {
        tokio::select! {
            _ = &mut stop => break,
            _ = shutdown.changed() => break,
            line = reports.next_line() => {
                let Some(line)=line? else {break};
                app.archive.active.lock().unwrap().sound=line=="audio";
            }
            _ = timer.tick()=>{
                let first = initial.take();
                let Some(frame)=app.rover.fresh_frame().or(first) else {continue};
                if frame.id==id {continue}
                id=frame.id;
                app.archive.active.lock().unwrap().last_video=Some(frame.received);
                if !matches!(timeout(Duration::from_secs(2),async {
                    input.write_u32_le(frame.jpeg.len() as u32).await?;
                    input.write_all(&frame.jpeg).await
                }).await,Ok(Ok(()))) {notice="録画処理が遅れたため途中まで保存しました";break}
            }
        }
    }
    app.archive.active.lock().unwrap().stop.take();
    drop(input);
    let status = timeout(Duration::from_secs(9), child.wait()).await??;
    if status.code() == Some(3) && !partial.exists() {
        return Ok("基地局の空き容量が2 GiB未満のため録画できません");
    }
    if !status.success() && status.code() != Some(3) {
        bail!("encoder exited {status}")
    }
    let file = tokio::fs::File::open(&partial).await?;
    if file.metadata().await?.len() == 0 {
        bail!("empty recording")
    }
    file.sync_all().await?;
    tokio::fs::rename(&partial, dir.join(name)).await?;
    Ok(if status.code() == Some(3) {
        "空き容量が少ないため途中まで保存しました"
    } else {
        notice
    })
}
