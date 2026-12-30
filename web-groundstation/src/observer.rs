use std::{
    env, fs,
    os::unix::fs::DirBuilderExt,
    path::PathBuf,
    process::Stdio,
    sync::{Arc, Mutex},
    time::Duration,
};

use axum::{
    Json,
    extract::{OriginalUri, State},
    http::{HeaderMap, StatusCode, header},
    response::{IntoResponse, Response},
};
use bytes::Bytes;
use serde::{Deserialize, Serialize};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    process::Command,
    sync::Semaphore,
    time::Instant,
};

use crate::{App, ControlState, archive, same_origin};

const PREVIEW_AGE: Duration = Duration::from_secs(30);

pub struct Observer {
    worker: PathBuf,
    codex: PathBuf,
    profile: PathBuf,
    preview: Mutex<Option<Preview>>,
    running: Semaphore,
}

struct WorkDirectory(PathBuf);

impl Drop for WorkDirectory {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

struct Preview {
    id: String,
    owner: String,
    jpeg: Bytes,
    captured: Instant,
    orientation: Orientation,
}

#[derive(Clone, Copy, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Orientation {
    rotated: bool,
    mirrored: bool,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Question {
    id: String,
    question: String,
    language: String,
    watch_height: Option<u16>,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Answer {
    answer: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    matched: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    image_bytes: Option<u32>,
}

impl Observer {
    pub fn configured() -> Option<Self> {
        let path = |key| {
            env::var_os(key)
                .map(PathBuf::from)
                .filter(|p| p.is_absolute())
        };
        Some(Self {
            worker: path("OPENFPV_OBSERVER_WORKER")?,
            codex: path("OPENFPV_OBSERVER_CODEX")?,
            profile: path("OPENFPV_OBSERVER_PROFILE")?,
            preview: Mutex::new(None),
            running: Semaphore::new(1),
        })
    }

    async fn run(&self, photo: Preview, question: Question) -> anyhow::Result<Answer> {
        let path =
            env::temp_dir().join(format!("openfpv-observer-{:032x}", rand::random::<u128>()));
        fs::DirBuilder::new().mode(0o700).create(&path)?;
        let scratch = WorkDirectory(path);
        let mut worker = Command::new(&self.worker)
            .env_clear()
            .env("PATH", "/usr/bin:/bin")
            .arg(&self.codex)
            .arg(&self.profile)
            .arg(&scratch.0)
            .kill_on_drop(true)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()?;
        let mut input = worker.stdin.take().unwrap();
        let mut output = worker.stdout.take().unwrap().take(8193);
        let metadata = serde_json::to_vec(&serde_json::json!({
            "question": question.question.trim(),
            "language": question.language,
            "orientation": photo.orientation,
            "watch_height": question.watch_height,
        }))?;
        input.write_all(&metadata).await?;
        input.write_all(b"\n").await?;
        input.write_all(&photo.jpeg).await?;
        drop(input);
        let mut result = Vec::new();
        output.read_to_end(&mut result).await?;
        anyhow::ensure!(result.len() <= 8192 && worker.wait().await?.success());
        let answer: Answer = serde_json::from_slice(&result)?;
        anyhow::ensure!(!answer.answer.trim().is_empty() && answer.answer.chars().count() <= 500);
        if question.watch_height.is_some() {
            anyhow::ensure!(answer.matched.is_some() && answer.image_bytes.is_some_and(|n| n > 0));
        }
        Ok(answer)
    }
}

fn allowed(app: &App, headers: &HeaderMap, uri: &axum::http::Uri) -> bool {
    same_origin(headers, uri, app) && archive::authorized(app, headers)
}

fn idle(app: &App) -> bool {
    matches!(*app.rover.control.borrow(), ControlState::Idle)
}

fn owner(headers: &HeaderMap) -> &str {
    headers
        .get("x-openfpv-operator")
        .and_then(|value| value.to_str().ok())
        .unwrap_or("")
}

pub async fn capture(
    State(app): State<App>,
    OriginalUri(uri): OriginalUri,
    headers: HeaderMap,
    Json(orientation): Json<Orientation>,
) -> Result<Response, StatusCode> {
    let observer = app.observer.as_ref().ok_or(StatusCode::NOT_FOUND)?;
    if !allowed(&app, &headers, &uri) {
        return Err(StatusCode::FORBIDDEN);
    }
    if !idle(&app) {
        return Err(StatusCode::CONFLICT);
    }
    let frame = app
        .rover
        .fresh_frame()
        .ok_or(StatusCode::SERVICE_UNAVAILABLE)?;
    let id = format!("{:032x}", rand::random::<u128>());
    *observer.preview.lock().unwrap() = Some(Preview {
        id: id.clone(),
        owner: owner(&headers).to_owned(),
        jpeg: frame.jpeg.clone(),
        captured: frame.received,
        orientation,
    });
    let observer = Arc::downgrade(observer);
    let expires = frame.received + PREVIEW_AGE;
    let expires_id = id.clone();
    tokio::spawn(async move {
        tokio::time::sleep_until(expires).await;
        if let Some(observer) = observer.upgrade() {
            let mut preview = observer.preview.lock().unwrap();
            if preview.as_ref().is_some_and(|photo| photo.id == expires_id) {
                *preview = None;
            }
        }
    });
    let mut response = (
        [
            (header::CONTENT_TYPE.as_str(), "image/jpeg"),
            (header::CACHE_CONTROL.as_str(), "no-store"),
            ("x-openfpv-preview", &id),
        ],
        frame.jpeg,
    )
        .into_response();
    if headers.contains_key("x-openfpv-watch") {
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default();
        let location = app
            .rover
            .navigation
            .lock()
            .unwrap()
            .observation_fix(frame.received);
        let data = serde_json::json!({
            "frame": frame.id,
            "time": now.saturating_sub(frame.received.elapsed()).as_millis(),
            "location": location,
        });
        if let Ok(value) = axum::http::HeaderValue::from_str(&data.to_string()) {
            response
                .headers_mut()
                .insert("x-openfpv-observation", value);
        }
    }
    Ok(response)
}

pub async fn ask(
    State(app): State<App>,
    OriginalUri(uri): OriginalUri,
    headers: HeaderMap,
    Json(question): Json<Question>,
) -> Result<Response, StatusCode> {
    let observer = app.observer.as_ref().ok_or(StatusCode::NOT_FOUND)?;
    if !allowed(&app, &headers, &uri) {
        return Err(StatusCode::FORBIDDEN);
    }
    if !idle(&app) {
        return Err(StatusCode::CONFLICT);
    }
    if question.question.trim().is_empty()
        || question.question.chars().count() > 500
        || question
            .watch_height
            .is_some_and(|n| !matches!(n, 120 | 240 | 480))
        || !matches!(
            question.language.as_str(),
            "ja" | "en" | "zh-CN" | "ko" | "es" | "fr" | "de" | "pt-BR"
        )
    {
        return Err(StatusCode::BAD_REQUEST);
    }
    let _slot = observer
        .running
        .try_acquire()
        .map_err(|_| StatusCode::TOO_MANY_REQUESTS)?;
    let photo = {
        let mut saved = observer.preview.lock().unwrap();
        let valid = saved.as_ref().is_some_and(|p| {
            p.id == question.id && p.owner == owner(&headers) && p.captured.elapsed() < PREVIEW_AGE
        });
        if !valid {
            return Err(StatusCode::GONE);
        }
        saved.take().unwrap()
    };
    let mut session = app.audio_key.subscribe();
    let mut control = app.rover.control.subscribe();
    if !archive::authorized(&app, &headers) || !idle(&app) {
        return Err(StatusCode::CONFLICT);
    }
    let answer = tokio::select! {
        biased;
        _ = session.changed() => return Err(StatusCode::FORBIDDEN),
        _ = control.wait_for(|state| !matches!(state, ControlState::Idle)) => return Err(StatusCode::CONFLICT),
        reply = tokio::time::timeout(Duration::from_secs(75), observer.run(photo, question)) => {
            reply.map_err(|_| StatusCode::GATEWAY_TIMEOUT)?
                .map_err(|_| StatusCode::BAD_GATEWAY)?
        }
    };
    Ok(Json(answer).into_response())
}
