mod archive;
mod audio;
mod control;
mod field;
mod navigation;
#[cfg(unix)]
mod rover_api;
mod settings;
mod video;

use std::{
    collections::VecDeque,
    env, io,
    net::{Ipv4Addr, SocketAddrV4},
    path::PathBuf,
    sync::{Arc, Mutex},
    time::Duration,
};

use anyhow::{Context, Result, bail};
use axum::{
    Json, Router,
    extract::{
        State, WebSocketUpgrade,
        ws::{Message, WebSocket},
    },
    http::{HeaderMap, HeaderValue, StatusCode, header},
    response::{IntoResponse, Response},
    routing::get,
};
use bytes::{BufMut, BytesMut};
use serde::Serialize;
use tokio::{
    net::UdpSocket,
    sync::{Semaphore, broadcast, watch},
    time::{Instant, timeout},
};
use tower_http::{services::ServeDir, set_header::SetResponseHeaderLayer};

use control::DriveProfile;
use video::{Frame, Reassembly, VIDEO_AGE};

#[derive(Clone)]
struct App {
    settings: Arc<settings::Settings>,
    archive: Arc<archive::Archive>,
    rover: Arc<Rover>,
    operator: Arc<Semaphore>,
    rover_api: rover_api::Coordination,
    gps_drive: Option<rover_api::GpsDriveConfig>,
    tickets: Arc<field::Tickets>,
    audio_key: watch::Sender<Option<String>>,
    passphrase: Arc<str>,
    origin: Arc<str>,
    authority: Arc<str>,
    max_pwm: u8,
    drive_profile: DriveProfile,
    shutdown: watch::Receiver<bool>,
}

#[derive(Clone, Copy, Default, Serialize)]
#[serde(rename_all = "snake_case")]
enum ControlState {
    #[default]
    Idle,
    Arming,
    Armed,
    Hold,
    Ready,
    Reconnecting,
    Stopping,
}

type Measurement<T> = Option<(T, Instant)>;

#[derive(Clone, Default)]
struct Telemetry {
    rssi: Measurement<i32>,
    pwm: Measurement<[i16; 2]>,
}

impl Telemetry {
    fn receive(&mut self, text: &str, now: Instant) {
        for line in text.lines() {
            let mut words = line.split_ascii_whitespace();
            match words.next() {
                Some("RSSI") => {
                    if let Some(value) = words.next().and_then(|value| value.parse().ok()) {
                        self.rssi = Some((value, now));
                    }
                }
                Some("SPD") => {
                    let left = words.next().and_then(|word| word.strip_prefix("L="));
                    let right = words.next().and_then(|word| word.strip_prefix("R="));
                    if let (Some(left), Some(right)) = (left, right)
                        && let (Ok(left), Ok(right)) = (left.parse(), right.parse())
                    {
                        self.pwm = Some(([left, right], now));
                    }
                }
                _ => {}
            }
        }
    }
}

struct Rover {
    command: Option<UdpSocket>,
    replies: broadcast::Sender<String>,
    pong: watch::Sender<Option<Instant>>,
    stop_ack: watch::Sender<Option<Instant>>,
    control: watch::Sender<ControlState>,
    frame: watch::Sender<Option<Frame>>,
    frame_times: Mutex<VecDeque<(u64, Instant)>>,
    telemetry: watch::Sender<Telemetry>,
    navigation: Mutex<navigation::History>,
}

impl Rover {
    async fn send(&self, command: &str) -> io::Result<()> {
        let Some(socket) = &self.command else {
            return Err(io::ErrorKind::NotConnected.into());
        };
        timeout(Duration::from_millis(15), socket.send(command.as_bytes()))
            .await
            .map_err(io::Error::from)??;
        Ok(())
    }

    async fn stop(&self) {
        let _ = self.send("STOP").await;
    }

    fn frame_time(&self, id: u64) -> Option<Instant> {
        self.frame_times
            .lock()
            .unwrap()
            .iter()
            .rev()
            .find_map(|&(key, time)| (key == id).then_some(time))
    }

    fn fresh_frame(&self) -> Option<Frame> {
        self.frame
            .borrow()
            .clone()
            .filter(|frame| frame.received.elapsed() < VIDEO_AGE)
    }
}

fn age_ms(time: Instant) -> u64 {
    time.elapsed().as_millis().try_into().unwrap_or(u64::MAX)
}

#[derive(Serialize)]
struct Status {
    failsafe: settings::Failsafe,
    archive: Option<serde_json::Value>,
    connected: bool,
    control: ControlState,
    control_available: bool,
    max_pwm: u8,
    drive_profile: DriveProfile,
    pong_age_ms: Option<u64>,
    stop_ack_age_ms: Option<u64>,
    frame_age_ms: Option<u64>,
    rssi_dbm: Option<i32>,
    rssi_age_ms: Option<u64>,
    pwm: Option<[i16; 2]>,
    pwm_age_ms: Option<u64>,
}

async fn status(State(app): State<App>, headers: HeaderMap) -> Json<Status> {
    let rover = &app.rover;
    let pong = *rover.pong.borrow();
    let telemetry = rover.telemetry.borrow().clone();
    Json(Status {
        failsafe: *app.settings.current.lock().unwrap(),
        archive: app.archive.status(&headers),
        connected: pong.is_some_and(|value| value.elapsed() < Duration::from_secs(3)),
        control: *rover.control.borrow(),
        control_available: rover.command.is_some(),
        max_pwm: app.max_pwm,
        drive_profile: app.drive_profile,
        pong_age_ms: pong.map(age_ms),
        stop_ack_age_ms: rover.stop_ack.borrow().map(age_ms),
        frame_age_ms: rover
            .frame
            .borrow()
            .as_ref()
            .map(|frame| age_ms(frame.received)),
        rssi_dbm: telemetry.rssi.map(|(value, _)| value),
        rssi_age_ms: telemetry.rssi.map(|(_, time)| age_ms(time)),
        pwm: telemetry.pwm.map(|(value, _)| value),
        pwm_age_ms: telemetry.pwm.map(|(_, time)| age_ms(time)),
    })
}

async fn snapshot(State(app): State<App>) -> Response {
    match app.rover.fresh_frame() {
        Some(frame) => ([(header::CONTENT_TYPE, "image/jpeg")], frame.jpeg).into_response(),
        None => StatusCode::SERVICE_UNAVAILABLE.into_response(),
    }
}

fn same_origin(headers: &HeaderMap, uri: &axum::http::Uri, app: &App) -> bool {
    // HTTP/2 carries :authority on the URI and may omit Host.
    // If both are supplied they must agree with the configured station.
    let host = headers.get(header::HOST);
    let authority = uri.authority();
    headers.get(header::ORIGIN).and_then(|v| v.to_str().ok()) == Some(app.origin.as_ref())
        && (host.is_some() || authority.is_some())
        && host.is_none_or(|v| v.as_bytes() == app.authority.as_bytes())
        && authority.is_none_or(|v| v.as_str() == app.authority.as_ref())
}

async fn control_ws(
    State(app): State<App>,
    axum::extract::OriginalUri(uri): axum::extract::OriginalUri,
    headers: HeaderMap,
    ws: WebSocketUpgrade,
) -> Response {
    if !same_origin(&headers, &uri, &app) {
        return StatusCode::FORBIDDEN.into_response();
    }
    if app.rover.command.is_none() {
        return StatusCode::SERVICE_UNAVAILABLE.into_response();
    }
    ws.max_message_size(1024)
        .max_frame_size(1024)
        .on_upgrade(move |socket| control::serve(socket, app))
}

async fn video_ws(
    State(app): State<App>,
    axum::extract::OriginalUri(uri): axum::extract::OriginalUri,
    headers: HeaderMap,
    ws: WebSocketUpgrade,
) -> Response {
    if !same_origin(&headers, &uri, &app) {
        return StatusCode::FORBIDDEN.into_response();
    }
    ws.max_message_size(64)
        .max_frame_size(64)
        .max_write_buffer_size(video::MAX_JPEG + 4096)
        .on_upgrade(move |socket| serve_video(socket, app.rover.clone(), app.shutdown))
}

async fn serve_video(
    mut socket: WebSocket,
    rover: Arc<Rover>,
    mut shutdown: watch::Receiver<bool>,
) {
    let mut frames = rover.frame.subscribe();
    let mut previous = 0;
    loop {
        if *shutdown.borrow() {
            return;
        }
        let incoming = tokio::select! {
            _ = shutdown.changed() => return,
            incoming = socket.recv() => incoming,
        };
        match incoming {
            Some(Ok(Message::Text(text))) if text == "next" => {}
            Some(Ok(Message::Ping(_) | Message::Pong(_))) => continue,
            _ => return,
        }
        // A client requests its next frame only after decoding and drawing the current one.
        let next = tokio::select! {
            _ = shutdown.changed() => return,
            next = timeout(Duration::from_secs(1), frames.wait_for(|frame| frame.as_ref().is_some_and(
                |frame| frame.id > previous && frame.received.elapsed() < VIDEO_AGE
            ))) => next.ok().and_then(Result::ok).and_then(|frame| frame.clone()),
        };
        let message = match next {
            Some(frame) => {
                previous = frame.id;
                let mut data = BytesMut::with_capacity(8 + frame.jpeg.len());
                data.put_u64(frame.id);
                data.extend_from_slice(&frame.jpeg);
                Message::Binary(data.freeze())
            }
            None => Message::Text("waiting".into()),
        };
        if !matches!(timeout(VIDEO_AGE, socket.send(message)).await, Ok(Ok(()))) {
            return;
        }
    }
}

async fn receive_frames(
    rover: Arc<Rover>,
    socket: UdpSocket,
    source: Option<Ipv4Addr>,
) -> io::Result<()> {
    let mut receiver = Reassembly::default();
    let mut data = [0; 2048];
    let mut id = 0;
    loop {
        let (count, peer) = socket.recv_from(&mut data).await?;
        if !matches!(source, Some(source) if peer.ip() == source) {
            continue;
        }
        let received = Instant::now();
        if let Some(jpeg) = receiver.push(&data[..count], peer, received) {
            id += 1;
            {
                let mut frames = rover.frame_times.lock().unwrap();
                while frames
                    .front()
                    .is_some_and(|&(_, time)| received.duration_since(time) >= VIDEO_AGE)
                    || frames.len() >= 128
                {
                    frames.pop_front();
                }
                frames.push_back((id, received));
            }
            rover.frame.send_replace(Some(Frame { id, jpeg, received }));
        }
    }
}

async fn receive_telemetry(
    rover: Arc<Rover>,
    socket: UdpSocket,
    source: Option<Ipv4Addr>,
) -> io::Result<()> {
    let mut data = [0; 1024];
    loop {
        let (count, peer) = socket.recv_from(&mut data).await?;
        if matches!(source, Some(source) if peer.ip() == source)
            && let Ok(text) = std::str::from_utf8(&data[..count])
        {
            if let Some(packet) = text.strip_prefix("NAV1 ") {
                if count < data.len()
                    && let Ok(sample) = serde_json::from_str(packet)
                {
                    rover
                        .navigation
                        .lock()
                        .unwrap()
                        .push(sample, Instant::now());
                }
                continue;
            }
            let now = Instant::now();
            rover
                .telemetry
                .send_modify(|telemetry| telemetry.receive(text, now));
            if rover
                .telemetry
                .borrow()
                .pwm
                .is_some_and(|(pwm, t)| t == now && pwm != [0, 0])
            {
                rover.navigation.lock().unwrap().motor_activity(now);
            }
        }
    }
}

async fn exchange(rover: Arc<Rover>) {
    let Some(command) = &rover.command else {
        return std::future::pending().await;
    };
    let mut ping = tokio::time::interval(Duration::from_millis(500));
    ping.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    let mut data = [0; 256];
    loop {
        tokio::select! {
            _ = ping.tick() => { let _ = rover.send("PING").await; }
            response = command.recv(&mut data) => {
                let Ok(count) = response else {
                    // An unreachable peer may deliver repeated UDP socket errors.
                    tokio::time::sleep(Duration::from_millis(40)).await;
                    continue;
                };
                let Ok(text) = std::str::from_utf8(&data[..count]) else { continue; };
                match text.trim() {
                    "PONG" => { rover.pong.send_replace(Some(Instant::now())); }
                    "OK STOP" => {
                        rover.stop_ack.send_replace(Some(Instant::now()));
                        let _ = rover.replies.send(text.to_owned());
                    }
                    text => { let _ = rover.replies.send(text.to_owned()); }
                }
            }
        }
    }
}

fn required(name: &str) -> Result<String> {
    env::var(name).with_context(|| format!("{name} is required"))
}

async fn stop_signal() {
    #[cfg(unix)]
    {
        if let Ok(mut terminate) =
            tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
        {
            tokio::select! {
                _ = tokio::signal::ctrl_c() => {}
                _ = terminate.recv() => {}
            }
            return;
        }
    }
    let _ = tokio::signal::ctrl_c().await;
}

#[tokio::main]
async fn main() -> Result<()> {
    if std::env::args().nth(1).as_deref() == Some("--replay-rth") {
        return navigation::rth::replay();
    }
    let bind: SocketAddrV4 = required("OPENFPV_LISTEN")?
        .parse()
        .context("invalid OPENFPV_LISTEN")?;
    let peer: Option<Ipv4Addr> = env::var("OPENFPV_ROVER_IP")
        .ok()
        .filter(|value| !value.is_empty())
        .map(|value| value.parse())
        .transpose()
        .context("invalid OPENFPV_ROVER_IP")?;
    if bind.ip().is_unspecified()
        || bind.ip().is_multicast()
        || bind.ip().is_broadcast()
        || peer.is_some_and(|peer| {
            peer.is_unspecified()
                || peer.is_multicast()
                || peer.is_broadcast()
                || bind.ip() == &peer
        })
    {
        bail!("configure distinct, unicast station and rover addresses");
    }
    let maximum: u8 = env::var("OPENFPV_MAX_PWM")
        .unwrap_or_else(|_| "200".to_owned())
        .parse()
        .context("invalid OPENFPV_MAX_PWM")?;
    if maximum == 0 {
        bail!("OPENFPV_MAX_PWM must be 1–255");
    }
    let drive_profile = DriveProfile {
        start_pwm: env::var("OPENFPV_START_PWM")
            .unwrap_or_else(|_| "0".to_owned())
            .parse::<u8>()
            .context("invalid OPENFPV_START_PWM")?
            .min(maximum),
        curve: env::var("OPENFPV_THROTTLE_CURVE")
            .unwrap_or_else(|_| "1.0".to_owned())
            .parse()
            .context("invalid OPENFPV_THROTTLE_CURVE")?,
    };
    if !drive_profile.is_valid(maximum) {
        bail!("OPENFPV_THROTTLE_CURVE must be 0.5–3.0");
    }
    // The public address stays in the browser origin and UDP configuration.
    // In split deployments a separate socket proxy owns the public HTTPS port.
    let web_bind = env::var("OPENFPV_WEB_BIND")
        .ok()
        .map(|v| v.parse::<SocketAddrV4>())
        .transpose()
        .context("invalid OPENFPV_WEB_BIND")?
        .unwrap_or(bind);
    if web_bind != bind && !web_bind.ip().is_loopback() {
        bail!("an alternate OPENFPV_WEB_BIND must use loopback");
    }
    let headless = env::var("OPENFPV_HEADLESS").as_deref() == Ok("1");
    let api_path = env::var_os("OPENFPV_CONTROL_SOCKET").map(PathBuf::from);
    if headless && api_path.is_none() {
        bail!("OPENFPV_HEADLESS requires OPENFPV_CONTROL_SOCKET");
    }
    let api = if let Some(path) = api_path {
        let gid = env::var("OPENFPV_CONTROL_GID")
            .ok()
            .map(|v| v.parse())
            .transpose()
            .context("invalid OPENFPV_CONTROL_GID")?;
        Some((rover_api::bind(&path, gid)?, path))
    } else {
        None
    };
    let web = if headless {
        None
    } else {
        let credential = PathBuf::from(required("OPENFPV_PASSPHRASE_FILE")?);
        let passphrase =
            std::fs::read_to_string(credential).context("reading operator passphrase file")?;
        let passphrase = passphrase.trim_end_matches(['\r', '\n']);
        if !(16..=256).contains(&passphrase.len()) {
            bail!("operator passphrase must be 16–256 bytes");
        }
        let ui = PathBuf::from(required("OPENFPV_UI")?);
        if !ui.join("index.html").is_file() {
            bail!("build the UI and configure OPENFPV_UI");
        }
        let tls = axum_server::tls_rustls::RustlsConfig::from_pem_file(
            required("OPENFPV_TLS_CERT")?,
            required("OPENFPV_TLS_KEY")?,
        )
        .await
        .context("reading HTTPS certificate and key")?;
        Some((passphrase.to_owned(), ui, tls))
    };

    let local = |port| SocketAddrV4::new(*bind.ip(), port);
    let video = UdpSocket::bind(local(5000))
        .await
        .context("binding rover video UDP 5000")?;
    let telemetry = UdpSocket::bind(local(8890))
        .await
        .context("binding rover telemetry UDP 8890")?;
    let command = if let Some(peer) = peer {
        let socket = UdpSocket::bind(local(0))
            .await
            .context("binding rover command UDP")?;
        socket
            .connect(SocketAddrV4::new(peer, 8888))
            .await
            .context("connecting rover command UDP")?;
        Some(socket)
    } else {
        None
    };
    let settings = Arc::new(settings::Settings::load()?);
    let mut navigation = navigation::History::default();
    navigation.apply(navigation::calibration::Book::open(&settings.directory));
    let rover = Arc::new(Rover {
        command,
        replies: broadcast::channel(128).0,
        pong: watch::channel(None).0,
        stop_ack: watch::channel(None).0,
        control: watch::channel(ControlState::Idle).0,
        frame: watch::channel(None).0,
        frame_times: Mutex::new(VecDeque::new()),
        telemetry: watch::channel(Telemetry::default()).0,
        navigation: Mutex::new(navigation),
    });
    let (shutdown, signal) = watch::channel(false);
    let authority = if bind.port() == 443 {
        bind.ip().to_string()
    } else {
        bind.to_string()
    };
    let tickets = Arc::new(field::Tickets::default());
    if web.is_some() {
        tickets.start(&settings.directory)?;
    }
    let archive = Arc::new(archive::Archive::new(
        env::var_os("OPENFPV_RECORDINGS").map(PathBuf::from),
    ));
    let app = App {
        settings,
        archive: archive.clone(),
        tickets,
        rover: rover.clone(),
        operator: Arc::new(Semaphore::new(1)),
        rover_api: rover_api::Coordination::default(),
        gps_drive: rover_api::GpsDriveConfig::from_env()?,
        audio_key: watch::channel(None).0,
        passphrase: Arc::from(
            web.as_ref()
                .map_or("", |(passphrase, _, _)| passphrase.as_str()),
        ),
        origin: Arc::from(format!("https://{authority}")),
        authority: Arc::from(authority),
        max_pwm: maximum,
        drive_profile,
        shutdown: signal,
    };
    let api_task = api.map(|(listener, path)| {
        let app = app.clone();
        let cleanup = path.clone();
        let task = tokio::spawn(async move { rover_api::listen(listener, app).await });
        (task, cleanup)
    });
    let web_task = web.map(|(_, ui, tls)| tokio::spawn(async move {
    let router = Router::new()
        .route("/api/v1/recordings", get(archive::list))
        .route("/api/v1/recordings/unlock", axum::routing::post(archive::unlock))
        .route("/api/v1/recordings/start", axum::routing::post(archive::start))
        .route("/api/v1/recordings/stop", axum::routing::post(archive::stop))
        .route("/api/v1/recordings/{name}", get(archive::media))
        .route("/api/v1/navigation", get(navigation::read).post(navigation::start))
        .route("/api/v1/navigation/stop", axum::routing::post(navigation::stop))
        .route("/api/v1/navigation/logs", get(navigation::list))
        .route("/api/v1/navigation/logs/{name}", get(navigation::download))
        .route("/api/v1/status", get(status))
        .route("/api/v1/snapshot.jpg", get(snapshot))
        .route("/ws/audio", get(audio::upgrade))
        .route("/ws/video", get(video_ws))
        .route("/ws/control", get(control_ws))
        .fallback_service(ServeDir::new(ui))
        .layer(SetResponseHeaderLayer::overriding(
            header::CACHE_CONTROL, HeaderValue::from_static("no-store"),
        ))
        .layer(SetResponseHeaderLayer::overriding(
            header::CONTENT_SECURITY_POLICY,
            HeaderValue::from_static("default-src 'self'; img-src 'self' blob: https://tile.openstreetmap.org; connect-src 'self' wss: https://overpass-api.de/api/interpreter; frame-ancestors 'none'; base-uri 'none'; form-action 'none'"),
        ))
        .with_state(app);

    let result = axum_server::bind_rustls(std::net::SocketAddr::V4(web_bind), tls)
        .serve(router.into_make_service()).await;
    if let Err(err) = &result {
        eprintln!("HTTPS listener stopped: {err}");
    }
    result
    }));
    let web_exit = async {
        match web_task.as_ref() {
            None => std::future::pending::<()>().await,
            Some(_) if api_task.is_some() => std::future::pending::<()>().await,
            Some(_) => loop {
                if web_task.as_ref().unwrap().is_finished() {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(100)).await;
            },
        }
    };
    let api_exit = async {
        if let Some((task, _)) = &api_task {
            while !task.is_finished() {
                tokio::time::sleep(Duration::from_millis(100)).await;
            }
        } else {
            std::future::pending::<()>().await;
        }
    };
    let frames = receive_frames(rover.clone(), video, peer);
    let telemetry = receive_telemetry(rover.clone(), telemetry, peer);
    let outcome = tokio::select! {
        _ = web_exit => Err(anyhow::anyhow!("HTTPS listener stopped")),
        _ = api_exit => Err(anyhow::anyhow!("local control listener stopped")),
        result = frames => result.context("video UDP receiver"),
        result = telemetry => result.context("telemetry UDP receiver"),
        _ = exchange(rover.clone()) => Ok(()),
        _ = stop_signal() => Ok(()),
    };
    shutdown.send_replace(true);
    // Allow the operator task to exit before the final STOP sends.
    for _ in 0..3 {
        rover.stop().await;
        tokio::time::sleep(Duration::from_millis(40)).await;
    }
    if let Some((task, path)) = api_task {
        task.abort();
        let _ = std::fs::remove_file(path);
    }
    if let Some(task) = web_task {
        task.abort();
    }
    let _writer = archive.writer.lock().await;
    outcome
}
