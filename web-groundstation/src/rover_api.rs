//! Local JSON-lines API. A connection owns the authorization to move, while
//! the vehicle itself is armed only for a single timed motion.
use std::{
    ffi::CString,
    io,
    os::unix::{
        ffi::OsStrExt,
        fs::{FileTypeExt, PermissionsExt},
    },
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    time::Duration,
};

use anyhow::{Context, Result, anyhow, bail};
use base64::{Engine, engine::general_purpose::STANDARD};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    net::{UnixListener, UnixStream},
    sync::{OwnedSemaphorePermit, Semaphore, broadcast, watch},
    time::{Instant, timeout},
};

use crate::{
    App, ControlState, Rover, age_ms,
    control::Gate,
    navigation::waypoint::{self, Arrival, Goal, Guidance},
};

const LINE_LIMIT: u64 = 4096;
const RUN_LIMIT: Duration = Duration::from_secs(90);
const FRAME_FOR_PROPOSAL: Duration = Duration::from_secs(15);
const ARM_TIMEOUT: Duration = Duration::from_millis(400);
const STOP_TIMEOUT: Duration = Duration::from_millis(550);

#[derive(Clone)]
pub(crate) struct Coordination {
    pub abort: watch::Sender<u64>,
    agent: Arc<AtomicBool>,
    last_stop: watch::Sender<Option<&'static str>>,
}

impl Default for Coordination {
    fn default() -> Self {
        Self {
            abort: watch::channel(0).0,
            agent: Arc::new(AtomicBool::new(false)),
            last_stop: watch::channel(None).0,
        }
    }
}

impl Coordination {
    pub fn agent_present(&self) -> bool {
        self.agent.load(Ordering::Acquire)
    }

    pub fn intervene(&self) {
        self.abort
            .send_modify(|value| *value = value.wrapping_add(1));
    }
}

struct Lease {
    _permit: OwnedSemaphorePermit,
    coordination: Coordination,
    expires: Instant,
}
impl Drop for Lease {
    fn drop(&mut self) {
        self.coordination.agent.store(false, Ordering::Release);
    }
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
enum Direction {
    Forward,
    Backward,
    Left,
    Right,
}

impl Direction {
    fn outputs(self, pwm: i16) -> (i16, i16) {
        match self {
            Self::Forward => (pwm, pwm),
            Self::Backward => (-pwm, -pwm),
            Self::Left => (-pwm, pwm),
            Self::Right => (pwm, -pwm),
        }
    }
}

#[derive(Deserialize)]
#[serde(tag = "method", rename_all = "snake_case", deny_unknown_fields)]
enum Request {
    Status,
    CameraSnapshot,
    Gps,
    GpsPlan {
        lat: f64,
        lon: f64,
    },
    GpsArm {
        lat: f64,
        lon: f64,
    },
    Arm,
    Move {
        direction: Direction,
        duration_ms: u64,
        frame_id: u64,
    },
    GpsMove {
        direction: Direction,
        duration_ms: u64,
        frame_id: u64,
    },
    Stop,
}

#[derive(Clone, Copy)]
pub(crate) struct GpsDriveConfig {
    reversed: bool,
    forward_ms: u64,
}
impl GpsDriveConfig {
    pub fn from_env() -> Result<Option<Self>> {
        let turn = std::env::var("OPENFPV_GPS_TURN_SIGN").ok();
        let forward = std::env::var("OPENFPV_GPS_FORWARD_MS").ok();
        match (turn.as_deref(), forward.as_deref()) {
            (None, None) => Ok(None),
            (Some(turn @ ("normal" | "reversed")), Some(ms @ ("120" | "250" | "500"))) => {
                Ok(Some(Self {
                    reversed: turn == "reversed",
                    forward_ms: ms.parse()?,
                }))
            }
            _ => bail!(
                "configure both OPENFPV_GPS_TURN_SIGN (normal or reversed) and OPENFPV_GPS_FORWARD_MS (120, 250 or 500) after calibration"
            ),
        }
    }

    fn command(self, plan: waypoint::Plan) -> Option<(Direction, u64)> {
        match plan.guidance {
            Guidance::Forward => Some((Direction::Forward, self.forward_ms)),
            Guidance::Left => Some((
                if self.reversed {
                    Direction::Right
                } else {
                    Direction::Left
                },
                80,
            )),
            Guidance::Right => Some((
                if self.reversed {
                    Direction::Left
                } else {
                    Direction::Right
                },
                80,
            )),
            Guidance::WithinRadius => None,
        }
    }
}

struct GpsMission {
    goal: Goal,
    boot: u32,
    remaining: u8,
    arrival: Arrival,
}

fn gps_fix(app: &App) -> Result<waypoint::Fix> {
    app.rover
        .navigation
        .lock()
        .unwrap()
        .waypoint_fix(Instant::now())
        .map_err(|e| anyhow!(e))
}

fn gps_command(app: &App, mission: &GpsMission) -> Result<Option<(Direction, u64)>> {
    let config = app
        .gps_drive
        .ok_or_else(|| anyhow!("gps_drive_not_calibrated"))?;
    let fix = gps_fix(app)?;
    if fix.epoch.0 != mission.boot {
        bail!("rover_rebooted");
    }
    if mission.remaining == 0 {
        bail!("gps_step_limit");
    }
    Ok(config.command(waypoint::plan(fix, mission.goal)))
}

#[derive(Debug)]
struct GpsPlanChanged;

impl std::fmt::Display for GpsPlanChanged {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("gps_plan_changed_or_arrived")
    }
}

impl std::error::Error for GpsPlanChanged {}

fn gps_move(app: &App, mission: &GpsMission, direction: Direction, duration_ms: u64) -> Result<()> {
    if gps_command(app, mission)? != Some((direction, duration_ms)) {
        return Err(GpsPlanChanged.into());
    }
    Ok(())
}

#[derive(Default)]
struct Session {
    lease: Option<Lease>,
    observed: Option<(u64, Instant)>,
    after_frame: u64,
    requires_new_session: bool,
    gps: Option<GpsMission>,
}

impl Session {
    fn revoke(&mut self) {
        if self.lease.take().is_some() {
            self.requires_new_session = true;
        }
        self.observed = None;
        self.gps = None;
    }
}

fn linked(rover: &Rover) -> bool {
    rover
        .pong
        .borrow()
        .is_some_and(|at| at.elapsed() < Duration::from_millis(1500))
}

async fn confirmed_stop(rover: &Rover) -> bool {
    rover.control.send_replace(ControlState::Stopping);
    rover.stop_ack.send_replace(None);
    let mut replies = rover.replies.subscribe();
    let confirmed = timeout(STOP_TIMEOUT, async {
        loop {
            rover.send("STOP").await.ok();
            let answer = timeout(
                Duration::from_millis(100),
                wait_reply(&mut replies, |line| line == "OK STOP"),
            )
            .await;
            if matches!(answer, Ok(Ok(_))) {
                return true;
            }
        }
    })
    .await
    .unwrap_or(false);
    // The firmware watchdog bounds an unacknowledged pulse. Keep the ACK
    // separate from the command result and require one before another arm.
    rover.control.send_replace(ControlState::Idle);
    confirmed
}

async fn wait_reply(
    rx: &mut broadcast::Receiver<String>,
    matches: impl Fn(&str) -> bool,
) -> Result<String> {
    loop {
        let line = rx.recv().await.context("vehicle reply channel")?;
        if matches(line.trim()) {
            return Ok(line);
        }
        if line.starts_with("ERR ") {
            bail!("vehicle rejected operation");
        }
    }
}

async fn pulse(
    app: &App,
    direction: Direction,
    duration: Duration,
    mission: Option<&GpsMission>,
) -> Result<u64> {
    let rover = &app.rover;
    rover.control.send_replace(ControlState::Arming);
    let mut replies = rover.replies.subscribe();
    let token = timeout(ARM_TIMEOUT, async {
        let request = format!("{:032X}", rand::random::<u128>());
        let mut gate = Gate::Pending {
            request: request.clone(),
            token: None,
            since: Instant::now(),
            profile: app.drive_profile,
        };
        rover.send(&format!("ARM? {request}")).await?;
        loop {
            let line = replies.recv().await?;
            if let Some(command) = gate.reply(&line) {
                if command == "STOP" {
                    bail!("vehicle refused ARM");
                }
                rover.send(&command).await?;
            }
            if let Gate::Armed { token, .. } = gate {
                break Ok(token);
            }
            if line.starts_with("ERR ") {
                bail!("vehicle refused ARM");
            }
        }
    })
    .await
    .context("ARM response timeout")??;
    if !linked(rover) || rover.fresh_frame().is_none() {
        bail!("fresh link and video required");
    }

    if let Some(mission) = mission {
        gps_move(app, mission, direction, duration.as_millis() as u64)?;
    }
    let (left, right) = direction.outputs(i16::from(app.max_pwm.min(200)));
    rover.control.send_replace(ControlState::Armed);
    let started = Instant::now();
    let deadline = started + duration;
    let mut seq = 0;
    loop {
        let now = Instant::now();
        if now >= deadline {
            break;
        }
        if let Some(mission) = mission {
            // A fresh image authorizes the step before the first DRIVE.
            // During the timed step, each DRIVE has its own response deadline.
            if gps_command(app, mission)? != Some((direction, duration.as_millis() as u64)) {
                if seq == 0 {
                    return Err(GpsPlanChanged.into());
                }
                break;
            }
        }
        seq += 1;
        rover
            .send(&format!("DRIVE {token} {seq} {left} {right}"))
            .await?;
        let ack = format!("OK DRIVE {token} {seq}");
        let next = if mission.is_some() {
            (now + Duration::from_millis(100)).min(deadline)
        } else {
            deadline
        };
        timeout(
            next.saturating_duration_since(Instant::now()),
            wait_reply(&mut replies, |line| line == ack),
        )
        .await
        .context("motion response timeout")??;
        tokio::time::sleep_until(next).await;
    }
    Ok(age_ms(started))
}

async fn reply_json(out: &mut tokio::net::unix::OwnedWriteHalf, value: Value) -> io::Result<()> {
    let mut data = serde_json::to_vec(&value)?;
    data.push(b'\n');
    timeout(Duration::from_secs(3), out.write_all(&data))
        .await
        .map_err(|_| io::Error::new(io::ErrorKind::TimedOut, "API write timed out"))?
}

async fn serve(socket: UnixStream, app: App) -> Result<()> {
    let (input, mut output) = socket.into_split();
    let mut input = BufReader::new(input);
    let mut abort = app.rover_api.abort.subscribe();
    let mut shutdown = app.shutdown.clone();
    let mut session = Session::default();
    let mut health = tokio::time::interval(Duration::from_millis(100));
    health.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    let mut line = Vec::new();
    loop {
        let expires = session.lease.as_ref().map(|l| l.expires);
        let read = {
            let mut limited = (&mut input).take(LINE_LIMIT.saturating_sub(line.len() as u64));
            tokio::select! {
                biased;
                _ = shutdown.changed() => break,
                _ = health.tick(), if session.lease.is_some() => {
                    if !linked(&app.rover) {
                        session.revoke();
                        app.rover_api.last_stop.send_replace(Some("link_lost"));
                    } else if session.gps.as_ref().is_some_and(|mission| {
                        gps_fix(&app).map_or(true, |fix| fix.epoch.0 != mission.boot)
                    }) {
                        session.revoke();
                        app.rover_api.last_stop.send_replace(Some("gps_or_heading_lost"));
                    }
                    continue;
                }
                _ = abort.changed(), if session.lease.is_some() => {
                    app.rover_api.last_stop.send_replace(Some("intervention"));
                    session.revoke();
                    continue;
                }
                _ = tokio::time::sleep_until(expires.unwrap_or_else(Instant::now)), if expires.is_some() => {
                    session.revoke();
                    app.rover_api.last_stop.send_replace(Some("lease_expired"));
                    continue;
                }
                result = limited.read_until(b'\n', &mut line) => result?,
            }
        };
        if read == 0 || line.last() != Some(&b'\n') {
            break;
        }
        let request = serde_json::from_slice::<Request>(&line);
        line.clear();
        if session.lease.is_some() && !linked(&app.rover) {
            session.revoke();
            app.rover_api.last_stop.send_replace(Some("link_lost"));
        }
        let result: Result<Value> = match request {
            Ok(Request::Status) => Ok(json!({
                "connected": linked(&app.rover), "vehicle": *app.rover.control.borrow(),
                "owner": if app.rover_api.agent_present() { "agent" } else if app.operator.available_permits() == 0 { "manual" } else { "none" },
                "authorized": session.lease.is_some(), "requires_new_session": session.requires_new_session, "last_stop": *app.rover_api.last_stop.borrow(),
                "frame_age_ms": app.rover.frame.borrow().as_ref().map(|f| age_ms(f.received)),
            })),
            Ok(Request::Gps) => Ok(app.rover.navigation.lock().unwrap().api_gps(Instant::now())),
            Ok(Request::CameraSnapshot) => {
                let mut frames = app.rover.frame.subscribe();
                if session.after_frame > 0 && linked(&app.rover) {
                    let _ = timeout(
                        crate::VIDEO_AGE,
                        frames.wait_for(|frame| {
                            frame
                                .as_ref()
                                .is_some_and(|frame| frame.id > session.after_frame)
                        }),
                    )
                    .await;
                }
                let frame = frames.borrow().clone();
                if let Some(frame) = frame {
                    let live = linked(&app.rover)
                        && frame.id > session.after_frame
                        && frame.received.elapsed() < crate::VIDEO_AGE;
                    if live {
                        session.observed = Some((frame.id, frame.received));
                    }
                    Ok(
                        json!({"frame_id": frame.id, "age_ms": age_ms(frame.received), "live": live,
                        "mime_type": "image/jpeg", "jpeg_base64": STANDARD.encode(&frame.jpeg)}),
                    )
                } else {
                    Err(anyhow!("no camera image received"))
                }
            }
            Ok(Request::GpsPlan { lat, lon }) => {
                let goal = Goal { lat, lon };
                if !goal.valid() {
                    Err(anyhow!("invalid_waypoint"))
                } else {
                    match gps_fix(&app) {
                        Ok(fix) => {
                            let plan = waypoint::plan(fix, goal);
                            let mut arrived = false;
                            let mut arrival_samples = 0;
                            if let Some(mission) = session.gps.as_mut().filter(|m| m.goal == goal) {
                                if mission.boot == fix.epoch.0 {
                                    arrival_samples = mission.arrival.observe(fix, plan);
                                    arrived = arrival_samples >= 3;
                                } else {
                                    session.revoke();
                                }
                            }
                            let command = app.gps_drive.and_then(|config| config.command(plan));
                            if arrived {
                                app.rover_api.last_stop.send_replace(Some("gps_arrived"));
                                session.revoke();
                            }
                            Ok(
                                json!({"fix": fix, "plan": plan, "arrived": arrived, "arrival_samples": arrival_samples,
                        "ready": app.gps_drive.is_some(), "authorized": session.gps.is_some(),
                        "command": command.map(|(direction, duration_ms)| json!({"direction": direction, "duration_ms": duration_ms}))}),
                            )
                        }
                        Err(error) => {
                            if session.gps.is_some() {
                                session.revoke();
                            }
                            Err(error)
                        }
                    }
                }
            }
            Ok(arm @ (Request::Arm | Request::GpsArm { .. })) => {
                let mission: Result<Option<GpsMission>> = (|| {
                    let Request::GpsArm { lat, lon } = arm else {
                        return Ok(None);
                    };
                    let goal = Goal { lat, lon };
                    if !goal.valid() {
                        bail!("invalid_waypoint");
                    }
                    if app.gps_drive.is_none() {
                        bail!("gps_drive_not_calibrated");
                    }
                    let fix = gps_fix(&app)?;
                    if waypoint::plan(fix, goal).distance_m > waypoint::MAX_START_M {
                        bail!("waypoint_outside_poc_range");
                    }
                    Ok(Some(GpsMission {
                        goal,
                        boot: fix.epoch.0,
                        remaining: waypoint::MAX_STEPS,
                        arrival: Arrival::default(),
                    }))
                })();
                if let Err(error) = mission {
                    Err(error)
                } else if session.requires_new_session {
                    Err(anyhow!(
                        "trial ended; start a new operator-approved session"
                    ))
                } else if session.lease.is_some() {
                    Err(anyhow!("trial already authorized"))
                } else if !linked(&app.rover) || app.rover.fresh_frame().is_none() {
                    Err(anyhow!("fresh link and video required"))
                } else if let Ok(permit) = app.operator.clone().try_acquire_owned() {
                    abort.borrow_and_update();
                    let stopped = tokio::select! {
                        biased;
                        _ = abort.changed() => false,
                        _ = shutdown.changed() => false,
                        result = confirmed_stop(&app.rover) => result,
                    };
                    if stopped {
                        session.gps = mission.unwrap();
                        app.rover_api.agent.store(true, Ordering::Release);
                        session.lease = Some(Lease {
                            _permit: permit,
                            coordination: app.rover_api.clone(),
                            expires: Instant::now() + RUN_LIMIT,
                        });
                        Ok(
                            json!({"authorized": true, "vehicle_armed": false, "expires_ms": RUN_LIMIT.as_millis()}),
                        )
                    } else {
                        // Even a cancelled STOP handshake must finish before releasing the lease.
                        confirmed_stop(&app.rover).await;
                        Err(anyhow!(
                            "authorization cancelled or STOP was not acknowledged"
                        ))
                    }
                } else {
                    Err(anyhow!("operator busy"))
                }
            }
            Ok(action @ (Request::Move { .. } | Request::GpsMove { .. })) => {
                let (direction, duration_ms, frame_id, gps) = match action {
                    Request::Move {
                        direction,
                        duration_ms,
                        frame_id,
                    } => (direction, duration_ms, frame_id, false),
                    Request::GpsMove {
                        direction,
                        duration_ms,
                        frame_id,
                    } => (direction, duration_ms, frame_id, true),
                    _ => unreachable!(),
                };
                let check = match (gps, session.gps.as_ref()) {
                    (true, Some(mission)) => gps_move(&app, mission, direction, duration_ms),
                    (false, None) if matches!(duration_ms, 60 | 80 | 120) => Ok(()),
                    (false, None) => Err(anyhow!("duration_ms must be 60, 80 or 120")),
                    _ => Err(anyhow!("movement must match the authorized trial mode")),
                };
                if session.lease.is_none() {
                    Err(anyhow!("arm authorization required"))
                } else if let Err(error) = check {
                    if error.is::<GpsPlanChanged>() {
                        session.observed = None;
                    } else if gps {
                        session.revoke();
                    }
                    Err(error)
                } else if !linked(&app.rover) {
                    session.revoke();
                    Err(anyhow!(
                        "connection lost; authorize a new trial after recovery"
                    ))
                } else if app.rover.fresh_frame().is_none() {
                    Err(anyhow!("camera unavailable; wait for a new live image"))
                } else if !session.observed.is_some_and(|(id, at)| {
                    id == frame_id && id > session.after_frame && at.elapsed() <= FRAME_FOR_PROPOSAL
                }) {
                    Err(anyhow!("capture a new camera image before moving"))
                } else {
                    let action = tokio::select! {
                        biased;
                        _ = shutdown.changed() => Err(anyhow!("station shutting down")),
                        _ = abort.changed() => Err(anyhow!("intervention")),
                        _ = input.fill_buf() => Err(anyhow!("operator disconnected or pipelined a request")),
                        _ = tokio::time::sleep_until(expires.unwrap()) => Err(anyhow!("trial expired")),
                        result = pulse(&app, direction, Duration::from_millis(duration_ms), session.gps.as_ref()) => result,
                    };
                    let stopped = confirmed_stop(&app.rover).await;
                    session.after_frame =
                        app.rover.frame.borrow().as_ref().map_or(frame_id, |f| f.id);
                    session.observed = None;
                    if let (true, Ok(elapsed_ms)) = (&stopped, &action) {
                        if let Some(mission) = session.gps.as_mut() {
                            mission.remaining -= 1;
                        }

                        app.rover_api
                            .last_stop
                            .send_replace(Some("action_completed"));
                        Ok(
                            json!({"duration_ms": duration_ms, "elapsed_ms": elapsed_ms, "stop_acknowledged": true, "vehicle_armed": false}),
                        )
                    } else if stopped
                        && action
                            .as_ref()
                            .is_err_and(|error| error.is::<GpsPlanChanged>())
                    {
                        action.map(|_| json!({}))
                    } else {
                        session.revoke();
                        app.rover_api.last_stop.send_replace(Some(if stopped {
                            "action_interrupted"
                        } else {
                            "stop_unconfirmed"
                        }));
                        if stopped {
                            action.map(|_| json!({}))
                        } else {
                            Err(anyhow!("STOP unconfirmed; trial authorization released"))
                        }
                    }
                }
            }
            Ok(Request::Stop) => {
                app.rover_api.intervene();
                session.revoke();
                match timeout(Duration::from_secs(2), app.operator.clone().acquire_owned()).await {
                    Ok(Ok(_permit)) => {
                        let ack = confirmed_stop(&app.rover).await;
                        app.rover_api.last_stop.send_replace(Some(if ack {
                            "operator_stop"
                        } else {
                            "stop_unconfirmed"
                        }));
                        Ok(json!({"stop_acknowledged": ack, "authorized": false}))
                    }
                    _ => Err(anyhow!("intervention requested; STOP not confirmed")),
                }
            }
            Err(_) => Err(anyhow!("invalid API request")),
        };
        let reply = match result {
            Ok(value) => json!({"ok": true, "result": value}),
            Err(error) => json!({"ok": false, "error": error.to_string()}),
        };
        if reply_json(&mut output, reply).await.is_err() {
            break;
        }
    }
    Ok(())
}

pub(crate) fn bind(path: &std::path::Path, gid: Option<u32>) -> Result<UnixListener> {
    if !path.is_absolute() {
        bail!("control socket must have an absolute path");
    }
    if let Ok(meta) = std::fs::symlink_metadata(path) {
        if !meta.file_type().is_socket() {
            bail!("control socket path is not a socket");
        }
        match std::os::unix::net::UnixStream::connect(path) {
            Ok(_) => bail!("control socket already in use"),
            Err(e) if e.kind() == io::ErrorKind::ConnectionRefused => std::fs::remove_file(path)?,
            Err(e) => return Err(e.into()),
        }
    }
    let socket = UnixListener::bind(path)?;
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600))?;
    if let Some(gid) = gid {
        let cpath = CString::new(path.as_os_str().as_bytes())?;
        // The daemon must be a member of the configured operator group.
        if unsafe { libc::chown(cpath.as_ptr(), !0, gid) } != 0 {
            return Err(io::Error::last_os_error()).context("setting operator group");
        }
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o660))?;
    }
    Ok(socket)
}

pub(crate) async fn listen(listener: UnixListener, app: App) -> io::Result<()> {
    let capacity = Arc::new(Semaphore::new(16));
    loop {
        let (socket, _) = listener.accept().await?;
        if let Ok(permit) = capacity.clone().try_acquire_owned() {
            let app = app.clone();
            tokio::spawn(async move {
                let _permit = permit;
                let _ = serve(socket, app).await;
            });
        }
    }
}
