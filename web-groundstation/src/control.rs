use crate::handoff::{
    Action as HandoffAction, Handoff, Owner as HandoffOwner, Proposal as HandoffProposal,
};
use crate::navigation::calibration;
use crate::settings::Failsafe;
use std::time::Duration;

use axum::extract::ws::{Message, WebSocket};
use serde::{Deserialize, Serialize};
use serde_json::json;
use subtle::ConstantTimeEq;
use tokio::time::{Instant, timeout};

use crate::{App, ControlState, Rover, age_ms, video::VIDEO_AGE};

const INPUT_AGE: Duration = Duration::from_millis(250);
const ARM_VIDEO_AGE: Duration = Duration::from_millis(350);
const FIRST_ZERO_TIMEOUT: Duration = Duration::from_millis(400);
const RECOVERY_AGE: Duration = Duration::from_millis(200);
const ARM_AGE: Duration = Duration::from_millis(400);
const TICK: Duration = Duration::from_millis(40);
const STOP_RETRY: Duration = Duration::from_millis(100);
const WATCHDOG_SETTLE: Duration = Duration::from_millis(550);
const DEADZONE: f32 = 0.08;
const PWM_RISE_PER_SECOND: f32 = 1000.0;

#[derive(Clone, Copy, Deserialize, Serialize)]
pub struct DriveProfile {
    pub start_pwm: u8,
    pub curve: f32,
}

impl DriveProfile {
    pub fn is_valid(self, limit: u8) -> bool {
        self.start_pwm <= limit && (0.5..=3.0).contains(&self.curve)
    }
}

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
enum Client {
    Configure {
        failsafe: serde_json::Value,
    },
    FieldLogin {
        ticket: String,
    },
    FieldResume {
        key: String,
    },
    Login {
        passphrase: String,
    },
    Compass {
        request: calibration::Action,
    },
    SetHome,
    Preview,
    Input {
        #[serde(default)]
        rth_hold: bool,
        tick: u64,
        frame: u64,
        throttle: f32,
        steer: f32,
        arm: bool,
        profile: Option<DriveProfile>,
    },
    DelegateAi {
        confirmed: bool,
        lease_ms: u64,
    },
    AiProposal {
        id: String,
        session: String,
        generation: u64,
        action: HandoffAction,
        frame: u64,
        expires_in_ms: u64,
    },
    Stop,
}

fn command(message: Option<Result<Message, axum::Error>>) -> Result<Option<Client>, ()> {
    match message {
        Some(Ok(Message::Text(text))) => Ok(serde_json::from_str(&text).ok()),
        Some(Ok(Message::Ping(_) | Message::Pong(_))) => Ok(None),
        _ => Err(()),
    }
}

async fn send(socket: &mut WebSocket, value: serde_json::Value) -> Result<(), ()> {
    timeout(TICK, socket.send(Message::Text(value.to_string().into())))
        .await
        .map_err(|_| ())?
        .map_err(|_| ())
}

#[derive(Default)]
enum Gate {
    #[default]
    Idle,
    Pending {
        request: String,
        token: Option<String>,
        since: Instant,
        profile: DriveProfile,
    },
    Armed {
        token: String,
        sequence: u32,
        profile: DriveProfile,
        pwm: (i16, i16),
        updated: Instant,
    },
}

impl Gate {
    fn state(&self) -> ControlState {
        match self {
            Gate::Idle => ControlState::Idle,
            Gate::Pending { .. } => ControlState::Arming,
            Gate::Armed { .. } => ControlState::Armed,
        }
    }

    fn reply(&mut self, message: &str) -> Option<String> {
        let parts: Vec<_> = message.split_ascii_whitespace().collect();
        match (self, parts.as_slice()) {
            (Gate::Pending { request, token, .. }, ["CHALLENGE", id, challenge])
                if request == id && token.is_none() && valid_token(challenge) =>
            {
                *token = Some(challenge.to_string());
                Some(format!("ARM {id} {challenge}"))
            }
            (state @ Gate::Pending { .. }, ["OK", "ARM", id, challenge]) => {
                if let Gate::Pending {
                    request,
                    token: Some(token),
                    profile,
                    ..
                } = state
                    && request == id
                    && token == challenge
                {
                    *state = Gate::Armed {
                        token: challenge.to_string(),
                        sequence: 0,
                        profile: *profile,
                        pwm: (0, 0),
                        updated: Instant::now(),
                    };
                }
                None
            }
            (Gate::Armed { token, .. }, ["ERR", "SESSION" | "ORDER", id, ..]) if token == id => {
                Some("STOP".to_owned())
            }
            (Gate::Armed { .. } | Gate::Pending { .. }, ["ERR", "SOURCE"]) => {
                Some("STOP".to_owned())
            }
            _ => None,
        }
    }
}

fn valid_token(value: &str) -> bool {
    value.len() == 32
        && value
            .bytes()
            .all(|byte| matches!(byte, b'0'..=b'9' | b'A'..=b'F'))
}

fn target_pwm(throttle: f32, steer: f32, profile: DriveProfile, limit: u8) -> (i16, i16) {
    let deadzone = |value: f32| if value.abs() <= DEADZONE { 0.0 } else { value };
    let (throttle, steer) = (deadzone(throttle), deadzone(steer));
    let (left, right) = (throttle + steer, throttle - steer);
    let scale = 1.0_f32.max(left.abs()).max(right.abs());
    let convert = |wheel: f32| {
        let magnitude = (wheel.abs() / scale - DEADZONE).max(0.0) / (1.0 - DEADZONE);
        if magnitude == 0.0 {
            return 0;
        }
        let pwm = f32::from(profile.start_pwm)
            + f32::from(limit - profile.start_pwm) * magnitude.powf(profile.curve);
        (wheel.signum() * pwm.round()) as i16
    };
    (convert(left), convert(right))
}

fn ramp_pwm(previous: i16, target: i16, rise: i16) -> i16 {
    if previous != 0 && target != 0 && previous.signum() != target.signum() {
        return 0;
    }
    target.signum() * target.abs().min(previous.abs() + rise)
}

#[derive(Default)]
struct Operator {
    calibration: calibration::Session,
    rth: crate::navigation::rth::Planner,
    settings: Failsafe,
    gate: Gate,
    // Keep a bounded window so replies can arrive between successive ticks.
    ticks: std::collections::VecDeque<(u64, Instant)>,
    last_input: Option<(Instant, Instant)>,
    stop: Option<Instant>,
    hold: Option<VideoHold>,
    // Exists only on this operator socket after a previously confirmed ARM.
    retry: Option<DriveProfile>,
    last_ack: Option<Instant>,
    last_motion: Option<Instant>,
    sent: std::collections::VecDeque<(u32, Instant)>,
    stop_reason: Option<&'static str>,
    handoff: Handoff,
}

// Keep an existing ARM session at zero PWM only while both links are live.
// Require a reply to a zero command issued during this hold.
struct VideoHold {
    settings: Failsafe,
    since: Instant,
    first_zero: u32,
    acknowledged: Option<Instant>,
    baseline: Option<(f32, f32)>,
}

impl VideoHold {
    fn active(&self, now: Instant) -> bool {
        // Only tolerate a longer reply gap after the rover accepted zero PWM.
        match self.acknowledged {
            None => now.duration_since(self.since) < FIRST_ZERO_TIMEOUT,
            Some(ack) => now.duration_since(ack) < Duration::from_millis(self.settings.hold_ack_ms),
        }
    }

    fn can_release(&mut self, now: Instant, frame: Instant, axes: (f32, f32)) -> bool {
        if now.duration_since(frame) >= RECOVERY_AGE
            || self
                .acknowledged
                .is_none_or(|ack| now.duration_since(ack) >= RECOVERY_AGE)
        {
            self.baseline = None;
            return false;
        }
        // Stick jitter inside the deadzone must never add up diagonally
        // to the lowest configurable resumption threshold.
        let normalize = |v: f32| if v.abs() <= DEADZONE { 0.0 } else { v };
        let axes = (normalize(axes.0), normalize(axes.1));
        let base = self.baseline.get_or_insert(axes);
        // Track movement toward center without starting the motors, even
        // when returning diagonally or starting at full stick deflection.
        for (old, value) in [(&mut base.0, axes.0), (&mut base.1, axes.1)] {
            if value.abs() <= DEADZONE || value.signum() != old.signum() {
                *old = 0.0;
            } else if value.abs() < old.abs() {
                *old = value;
            }
        }
        (axes.0 - base.0).hypot(axes.1 - base.1) >= f32::from(self.settings.resume_percent) / 100.0
    }
}

impl Operator {
    async fn calibrate(&mut self, app: &App, request: calibration::Action) {
        if self.active() || self.stop.is_some() || self.rth.preview() || self.rth.collecting() {
            self.calibration.notice = Some("busy");
            return;
        }
        self.ticks.clear();
        let now = Instant::now();
        let (book, ob) = {
            let h = app.rover.navigation.lock().unwrap();
            (h.book, h.observation(now))
        };
        match self.calibration.request(request, book, &ob, now) {
            Err(error) => self.calibration.notice = Some(error),
            Ok(None) => {}
            Ok(Some(next)) => {
                let store = app.settings.clone();
                if matches!(
                    tokio::task::spawn_blocking(move || next.persist(&store.directory)).await,
                    Ok(Ok(()))
                ) {
                    app.rover.navigation.lock().unwrap().apply(next);
                    self.rth = crate::navigation::rth::Planner::configured(next.active);
                    self.calibration.cancel();
                    self.calibration.notice = Some("saved");
                } else {
                    self.calibration.notice = Some("write")
                }
            }
        }
    }

    fn active(&self) -> bool {
        self.retry.is_some() || !matches!(self.gate, Gate::Idle)
    }

    fn input_expired(&self, now: Instant) -> bool {
        self.last_input
            .is_none_or(|(input, _)| now.duration_since(input) >= INPUT_AGE)
    }

    fn link_failure(&self, now: Instant) -> Option<&'static str> {
        if let Some(hold) = &self.hold
            && !hold.active(now)
        {
            return Some(if hold.acknowledged.is_some() {
                "HOLD中に車体のゼロ指令応答がタイムアウト"
            } else {
                "HOLD開始時に車体のゼロ指令応答が400 ms途絶"
            });
        }
        if matches!(self.gate, Gate::Pending { since, .. } if now.duration_since(since) >= ARM_AGE)
        {
            return Some("ARM確認がタイムアウト");
        }
        None
    }

    // Cancel the old lease before a fresh challenge. Only link failures
    // preserve intent. Explicit STOP and operator loss always discard it.
    fn recovery_profile(&self) -> Option<DriveProfile> {
        if self.handoff.owner() == HandoffOwner::Ai {
            return None;
        }
        match self.gate {
            Gate::Armed { profile, .. } => Some(profile),
            _ => self.retry,
        }
    }

    async fn reconnect(&mut self, rover: &Rover, reason: &'static str) {
        if self.rth.live() || !self.settings.auto_rearm {
            self.stop(rover, reason).await;
            return;
        }
        let retry = self.recovery_profile();
        let input = self.last_input;
        self.stop(rover, reason).await;
        if retry.is_some() {
            self.retry = retry;
            self.last_input = input;
        }
    }

    fn begin_hold(&mut self, now: Instant) {
        self.rth.cancel();
        if let Gate::Armed { sequence, .. } = self.gate {
            self.hold.get_or_insert(VideoHold {
                settings: self.settings,
                since: now,
                first_zero: sequence.saturating_add(1),
                acknowledged: None,
                baseline: None,
            });
        }
    }

    // Never surrender manual control while a nonzero command may still be live.
    // last_ack records the send time, so an old delayed reply cannot qualify.
    fn neutral_confirmed(&self, now: Instant) -> bool {
        matches!(self.gate, Gate::Armed { pwm: (0, 0), .. })
            && self.last_ack.is_some_and(|ack| {
                now.duration_since(ack) < FIRST_ZERO_TIMEOUT
                    && self.last_motion.is_none_or(|motion| ack > motion)
            })
    }

    // Also wake at the cutoff when a browser tick is late. Never synthesize
    // nonzero motion on a timer.
    fn hold_deadline(&self) -> Option<Instant> {
        if self.hold.is_some() || !matches!(self.gate, Gate::Armed { .. }) {
            return None;
        }
        let (_, frame) = self.last_input?;
        // STOP-only delegation sends no DRIVE packets, even zero keepalives.
        // Let the vehicle watchdog disarm independently of the proposal lease.
        if self.handoff.owner() == HandoffOwner::Ai {
            return Some(frame + ARM_VIDEO_AGE.min(self.settings.video_stop()));
        }
        Some((frame + self.settings.video_stop()).min(self.last_ack? + FIRST_ZERO_TIMEOUT))
    }

    fn drive(&mut self, now: Instant, axes: (f32, f32), limit: u8) -> String {
        let Gate::Armed {
            token,
            sequence,
            profile,
            pwm,
            updated,
        } = &mut self.gate
        else {
            return "STOP".into();
        };
        let Some(next) = sequence.checked_add(1) else {
            return "STOP".into();
        };
        *sequence = next;
        self.sent.push_back((next, now));
        while self.sent.len() > 32 {
            self.sent.pop_front();
        }
        let profile = if self.rth.live() {
            DriveProfile {
                start_pwm: profile.start_pwm.min(limit),
                curve: 1.0,
            }
        } else {
            *profile
        };
        let target = target_pwm(axes.0, axes.1, profile, limit);
        let rise = (now.duration_since(*updated).min(TICK * 2).as_secs_f32() * PWM_RISE_PER_SECOND)
            .round() as i16;
        let (left, right) = (
            ramp_pwm(pwm.0, target.0, rise),
            ramp_pwm(pwm.1, target.1, rise),
        );
        if (left, right) != (0, 0) {
            self.last_motion = Some(now);
        }
        *pwm = (left, right);
        *updated = now;
        format!("DRIVE {token} {next} {left} {right}")
    }

    fn video_remaining(&self, now: Instant) -> Option<u64> {
        let (_, frame) = self.last_input?;
        let age = now.duration_since(frame);
        (matches!(self.gate, Gate::Armed { .. }) && self.hold.is_none() && age >= VIDEO_AGE)
            .then(|| self.settings.video_stop().saturating_sub(age).as_millis() as u64)
    }

    fn acknowledge(&mut self, reply: &str, now: Instant) {
        let Gate::Armed { token, .. } = &self.gate else {
            return;
        };
        let Some((id, seq)) = reply
            .trim()
            .strip_prefix("OK DRIVE ")
            .and_then(|s| s.split_once(' '))
        else {
            return;
        };
        let Ok(seq) = seq.parse::<u32>() else { return };
        if id != token {
            return;
        }
        let Some(&(_, sent)) = self.sent.iter().find(|(n, _)| *n == seq) else {
            return;
        };
        self.sent.retain(|(n, _)| *n > seq);
        if now.duration_since(sent) >= FIRST_ZERO_TIMEOUT {
            return;
        }
        self.last_ack = Some(sent);
        if let Some(hold) = &mut self.hold
            && seq >= hold.first_zero
        {
            hold.acknowledged = Some(sent);
        }
    }

    async fn stop(&mut self, rover: &Rover, reason: &'static str) {
        self.handoff.request_stop();
        if self.active() {
            self.stop_reason = Some(reason);
            eprintln!("Control STOP: {reason}");
        }
        self.rth.cancel();
        self.calibration.cancel();
        self.retry = None;
        self.sent.clear();
        self.last_ack = None;
        self.last_motion = None;
        self.gate = Gate::Idle;
        self.ticks.clear();
        self.last_input = None;
        self.hold = None;
        if self
            .stop
            .is_none_or(|started| started.elapsed() >= WATCHDOG_SETTLE)
        {
            self.stop = Some(Instant::now());
            rover.stop_ack.send_replace(None);
        }
        rover.stop().await;
    }

    fn state(&self) -> ControlState {
        if self.handoff.owner() == HandoffOwner::Stopping {
            ControlState::Stopping
        } else if self.retry.is_some() {
            ControlState::Reconnecting
        } else if let Some(hold) = &self.hold {
            if hold.baseline.is_some() {
                ControlState::Ready
            } else {
                ControlState::Hold
            }
        } else if self.stop.is_some() {
            ControlState::Stopping
        } else {
            self.gate.state()
        }
    }
}

pub async fn serve(mut socket: WebSocket, app: App) {
    let Ok(Ok(Some(login))) = timeout(Duration::from_secs(5), async {
        command(socket.recv().await)
    })
    .await
    else {
        return;
    };
    let mut field_key = None;
    let authorized = match login {
        Client::Login { passphrase } => {
            bool::from(passphrase.as_bytes().ct_eq(app.passphrase.as_bytes()))
        }
        Client::FieldLogin { ticket } if app.tickets.consume(&ticket) => {
            field_key = Some(app.tickets.issue());
            true
        }
        Client::FieldResume { key } => app.tickets.resume(&key),
        _ => false,
    };
    if !authorized {
        let _ = send(&mut socket, json!({"type":"error","code":"unauthorized"})).await;
        return;
    }
    let Ok(_lease) = app.operator.try_acquire() else {
        let _ = send(
            &mut socket,
            json!({"type":"error","code":"busy","field_key":field_key}),
        )
        .await;
        return;
    };
    let mut replies = app.rover.replies.subscribe();
    let mut shutdown = app.shutdown.clone();
    if *shutdown.borrow() {
        return;
    }
    let audio_key = format!("{:032x}", rand::random::<u128>());
    app.audio_key.send_replace(Some(audio_key.clone()));
    let mut operator = Operator {
        rth: crate::navigation::rth::Planner::configured(
            app.rover.navigation.lock().unwrap().book.active,
        ),
        settings: *app.settings.current.lock().unwrap(),
        ..Operator::default()
    };
    operator.handoff = Handoff::with_session(rand::random());
    let mut ticks = tokio::time::interval(TICK);
    ticks.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    let mut tick = 0_u64;
    // Establish a disarmed baseline before this client may request ARM.
    operator.stop(&app.rover, "初期化").await;

    loop {
        let now = Instant::now();
        if operator.active() && operator.input_expired(now) {
            operator.stop(&app.rover, "操作入力が250 ms途絶").await;
        } else if let Some(reason) = operator.link_failure(now) {
            operator.reconnect(&app.rover, reason).await;
        }
        let deadline = operator.hold_deadline();
        app.rover.control.send_replace(operator.state());
        tokio::select! {
            biased;
            _ = shutdown.changed() => break,
            _ = tokio::time::sleep_until(deadline.unwrap_or(now)), if deadline.is_some() => {
                let now = Instant::now();
                if operator.input_expired(now) {continue}
                if operator.handoff.owner() == HandoffOwner::Ai {
                    operator.stop(&app.rover, "AI委譲中の映像途絶").await;
                    continue;
                }
                if operator.rth.live() {
                    operator.stop(&app.rover,"RTH STOP").await;
                    continue;
                }
                operator.begin_hold(now);
                let zero = operator.drive(now, (0., 0.), app.max_pwm);
                if zero == "STOP" || app.rover.send(&zero).await.is_err() {
                    operator.reconnect(&app.rover, "ゼロ指令の送信失敗").await;
                }
            }
            _ = ticks.tick() => {
                if operator.handoff.poll_expiry(Instant::now()) {
                    operator.stop(&app.rover, "AI委譲期限切れ").await;
                }
                // Bound automatic retries, but keep accepting a late OK STOP.
                if let Some(started) = operator.stop
                    && (STOP_RETRY..WATCHDOG_SETTLE).contains(&started.elapsed())
                {
                    app.rover.stop().await;
                }
                tick += 1;
                let now = Instant::now();
                operator.ticks.retain(|(_, issued)| now.duration_since(*issued) < INPUT_AGE);
                operator.ticks.push_back((tick, now));
                let live = operator.rth.live();
                let result = operator.rth.poll(&app.rover.navigation.lock().unwrap(),now);
                if live && result.is_err() {operator.stop(&app.rover,"RTH STOP").await;}
                let mut info = json!({
                    "type":"tick", "tick":tick, "state":operator.state(), "video_hold":operator.hold.is_some(),
                    "video_remaining_ms":operator.video_remaining(now), "stop_reason":operator.stop_reason, "stop_ack":app.rover.stop_ack.borrow().map(age_ms),
                    "authority":operator.handoff.owner(), "session":operator.handoff.session().to_string(), "generation":operator.handoff.generation()
                });
                if operator.calibration.busy() || tick % 3 == 1 {
                    let (book,ob)={
                        let h=app.rover.navigation.lock().unwrap();
                        (h.book,h.observation(now))
                    };
                    let was_busy=operator.calibration.busy();
                    operator.calibration.poll(&ob,now);
                    if was_busy && !operator.calibration.busy(){operator.ticks.clear();}
                    if tick % 3 == 1 {info["compass"]=operator.calibration.status(book,&ob,now);}
                }
                if tick % 3 == 1 || result.is_err() {
                    info["rth"]=operator.rth.status(now);
                }
                if tick == 1 {
                    info["audio_key"] = json!(audio_key);
                    if let Some(key) = &field_key { info["field_key"] = json!(key); }
                }
                if send(&mut socket, info).await.is_err() { break; }
            }
            message = socket.recv() => {
                match command(message) {
                    Err(()) => break,
                    Ok(Some(Client::Compass{request})) => operator.calibrate(&app,request).await,
                    Ok(Some(Client::Configure { failsafe })) => {
                        let result = if operator.active() {
                            "busy"
                        } else if let Ok(next) = serde_json::from_value::<Failsafe>(failsafe) && next.valid() {
                            let store = app.settings.clone();
                            if matches!(tokio::task::spawn_blocking(move ||store.save(next)).await, Ok(Ok(()))) {
                                operator.settings = next;
                                operator.ticks.clear();
                                "saved"
                            } else { "write_error" }
                        } else { "invalid" };
                        if send(&mut socket,json!({"type":"configured","result":result,"failsafe":operator.settings})).await.is_err(){break}
                    }
                    Ok(Some(Client::SetHome)) if !operator.calibration.busy() && !operator.active() && operator.stop.is_none() && !operator.rth.preview() => operator.rth.set_home(),
                    Ok(Some(Client::Preview)) if !operator.calibration.busy() && !operator.active() && operator.stop.is_none() && !operator.rth.preview() => {
                        let history=app.rover.navigation.lock().unwrap();
                        if operator.rth.poll(&history,Instant::now()).is_ok() {let _=operator.rth.start(false);}
                    }
                    Ok(Some(Client::Stop)) => operator.stop(&app.rover, "ブラウザから停止要求").await,
                    Ok(Some(Client::DelegateAi { confirmed, lease_ms })) => {
                        let now = Instant::now();
                        let fresh_input = !operator.input_expired(now)
                            && operator.last_input.is_some_and(|(_, frame)| now.duration_since(frame) < ARM_VIDEO_AGE);
                        let fresh_rover = app.rover.pong.borrow().is_some_and(|pong| pong.elapsed() < Duration::from_secs(3))
                            && app.rover.fresh_frame().is_some();
                        let result = operator.handoff.delegate(
                            now,
                            confirmed,
                            operator.neutral_confirmed(now)
                                && operator.hold.is_none()
                                && operator.stop.is_none()
                                && fresh_input
                                && operator.link_failure(now).is_none()
                                && fresh_rover
                                && !operator.calibration.busy()
                                && !operator.rth.preview()
                                && !operator.rth.collecting(),
                            operator.rth.live() || operator.rth.preview() || operator.rth.collecting(),
                            Duration::from_millis(lease_ms),
                        );
                        let _ = send(&mut socket, json!({
                            "type":"handoff", "result":if result.is_ok() {"delegated"} else {"rejected"},
                            "authority":operator.handoff.owner(), "session":operator.handoff.session().to_string(), "generation":operator.handoff.generation()
                        })).await;
                    }
                    Ok(Some(Client::AiProposal { id, session, generation, action, frame, expires_in_ms })) => {
                        let now = Instant::now();
                        let Ok(session) = session.parse::<u64>() else { continue; };
                        if expires_in_ms > 1000 { continue; }
                        let Some(observed_at) = app.rover.frame_time(frame) else { continue; };
                        let proposal = HandoffProposal {
                            session,
                            id,
                            generation,
                            action,
                            observed_at,
                            expires_at: now + Duration::from_millis(expires_in_ms),
                        };
                        if operator.handoff.submit(proposal, now).is_ok()
                            && operator.handoff.take_stop(now)
                        {
                            operator.stop(&app.rover, "AI STOP提案").await;
                        }
                    }
                    Ok(Some(Client::Input { rth_hold, tick, frame, throttle, steer, arm, profile })) => {
                        match operator.handoff.owner() {
                            HandoffOwner::Stopping => continue,
                            HandoffOwner::Ai => {
                                if !(-1.0..=1.0).contains(&throttle) || !(-1.0..=1.0).contains(&steer)
                                    || throttle.abs() > DEADZONE || steer.abs() > DEADZONE || rth_hold || arm
                                {
                                    operator.stop(&app.rover, "手動介入").await;
                                    continue;
                                }
                            }
                            HandoffOwner::Manual => {}
                        }
                        if operator.stop.is_some() && operator.retry.is_none() { continue; }
                        if !(-1.0..=1.0).contains(&throttle) || !(-1.0..=1.0).contains(&steer) {
                            operator.stop(&app.rover, "操作入力が範囲外").await;
                            continue;
                        }
                        let Some((_, issued)) = operator.ticks.iter().copied().find(|(id, _)| *id == tick) else {
                            continue;
                        };
                        operator.ticks.retain(|(id, _)| *id > tick);
                        let now = Instant::now();
                        if now.duration_since(issued) >= INPUT_AGE { continue; }
                        if operator.active() && operator.input_expired(now) {
                            operator.stop(&app.rover, "操作入力が250 ms途絶").await;
                            continue;
                        }
                        if let Some(reason) = operator.link_failure(now) {
                            operator.reconnect(&app.rover, reason).await;
                            continue;
                        }
                        // Preserve the actual station receipt time across frame-cache
                        // eviction, missing IDs and video WebSocket reconnects.
                        let previous = operator.last_input.map(|(_, t)| t);
                        let Some(frame) = app.rover.frame_time(frame).or(previous) else {continue};
                        let age = now.duration_since(frame);
                        let neutral = throttle.abs() <= DEADZONE && steer.abs() <= DEADZONE;
                        if matches!(operator.gate, Gate::Idle) && operator.retry.is_none()
                            && (!arm || !neutral || age >= ARM_VIDEO_AGE) {continue}
                        if operator.handoff.owner() == HandoffOwner::Ai {
                            // A fresh, neutral operator heartbeat cannot drive or extend the lease.
                            if age >= ARM_VIDEO_AGE {
                                operator.stop(&app.rover, "AI委譲中の映像途絶").await;
                            } else {
                                operator.last_input = Some((issued, frame));
                            }
                            continue;
                        }
                        operator.last_input = Some((issued, frame));
                        if operator.stop.is_some() {continue}
                        if matches!(operator.gate, Gate::Pending { .. }) && age >= ARM_VIDEO_AGE {
                            operator.reconnect(&app.rover, "ARM確認中の映像途絶").await;
                            continue;
                        }
                        if age >= operator.settings.video_stop() || previous.is_some_and(|t| now.duration_since(t) >= operator.settings.video_stop())
                            || operator.last_ack.is_some_and(|t| now.duration_since(t) >= FIRST_ZERO_TIMEOUT)
                        {
                            if operator.rth.live() {
                                operator.stop(&app.rover,"RTH STOP").await;
                                continue;
                            }
                            operator.begin_hold(now);
                        }
                        let paused = operator.hold.is_some();
                        if let Some(hold) = &mut operator.hold
                            && hold.can_release(now, frame, (throttle, steer))
                        {
                            operator.hold = None;
                            operator.ticks.clear();
                        }
                        let outgoing = match &mut operator.gate {
                            Gate::Idle if (operator.retry.is_some() && age < RECOVERY_AGE)
                                || (operator.retry.is_none() && arm && neutral) => {
                                if operator.calibration.busy() || operator.rth.preview() || operator.rth.collecting() {continue}
                                let profile = operator.retry.or(profile);
                                let profile = profile.unwrap_or(DriveProfile { start_pwm: 0, curve: 1.0 });
                                if !profile.is_valid(app.max_pwm) { continue; }
                                let request = format!("{:032X}", rand::random::<u128>());
                                let query = format!("ARM? {request}");
                                operator.stop_reason = None;
                                operator.gate = Gate::Pending { request, token: None, since: now, profile };
                                Some(query)
                            }
                            Gate::Pending { .. } if !neutral && operator.retry.is_none() => Some("STOP".to_owned()),
                            Gate::Armed { .. } => {
                                let live=operator.rth.live();
                                if (live || rth_hold) && operator.rth.poll(&app.rover.navigation.lock().unwrap(), now).is_err() && live {
                                    operator.stop(&app.rover,"RTH STOP").await;
                                    continue;
                                }
                                let Ok(guidance)=operator.rth.input(now,rth_hold && !paused,neutral) else {
                                    operator.stop(&app.rover,"RTH STOP").await;
                                    continue;
                                };
                                let axes = if paused { (0., 0.) } else { guidance.unwrap_or((throttle, steer)) };
                                let limit=if guidance.is_some(){app.max_pwm.min(200)}else{app.max_pwm};
                                Some(operator.drive(now, axes, limit))
                            }
                            _ => None,
                        };
                        if let Some(outgoing) = outgoing {
                            if outgoing == "STOP" {
                                operator.stop(&app.rover, "ARM中断または指令番号上限").await;
                            } else if app.rover.send(&outgoing).await.is_err() {
                                operator.reconnect(&app.rover, "走行指令の送信失敗").await;
                            }
                        }
                    }
                    _ => {}
                }
            }
            reply = replies.recv() => {
                let Ok(reply) = reply else { break; };
                if reply.trim() == "OK STOP" && operator.stop.take().is_some() {
                    operator.ticks.clear();
                    operator.handoff.acknowledge_stop();
                }
                let now = Instant::now();
                if operator.input_expired(now) || operator.link_failure(now).is_some() {continue}
                operator.acknowledge(&reply, now);
                let pending = matches!(operator.gate, Gate::Pending { .. });
                if let Some(outgoing) = operator.gate.reply(&reply) {
                    if reply.trim() == "ERR SOURCE" {
                        operator.stop(&app.rover, "車体が操縦元を拒否").await;
                    } else if outgoing == "STOP" || app.rover.send(&outgoing).await.is_err() {
                        let reason = match reply.split_ascii_whitespace().nth(1) {
                            Some("SESSION") => "車体のARM失効",
                            Some("ORDER") => "車体が指令の順序を拒否",
                            _ => "ARM指令の送信失敗",
                        };
                        operator.reconnect(&app.rover, reason).await;
                    }
                } else if pending && matches!(operator.gate, Gate::Armed { .. }) {
                    operator.last_ack = Some(now);
                    if operator.retry.take().is_some() {
                        operator.begin_hold(now);
                        operator.ticks.clear();
                    }
                }
            }
        }
    }
    if !matches!(operator.gate, Gate::Idle) {
        eprintln!("Control STOP: 操縦接続終了");
    }
    app.audio_key.send_replace(None);
    app.rover.control.send_replace(ControlState::Stopping);
    app.rover.stop().await;
    // Keep the lease until STOP is acknowledged or the rover watchdog can expire.
    let _ = timeout(WATCHDOG_SETTLE, async {
        loop {
            tokio::select! {
                value = replies.recv() => match value {
                    Ok(value) if value.trim() == "OK STOP" => break,
                    Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
                    _ => {}
                },
                _ = tokio::time::sleep(STOP_RETRY) => app.rover.stop().await,
            }
        }
    })
    .await;
    app.rover.control.send_replace(ControlState::Idle);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ai_proposal_protocol_accepts_only_stop_actions() {
        let stop = r#"{"type":"ai_proposal","id":"p1","session":"18446744073709551615","generation":2,"action":"stop","frame":9,"expires_in_ms":100}"#;
        assert!(matches!(
            serde_json::from_str::<Client>(stop),
            Ok(Client::AiProposal {
                action: HandoffAction::Stop,
                session,
                ..
            }) if session.parse::<u64>() == Ok(u64::MAX)
        ));
        let motion = r#"{"type":"ai_proposal","id":"p2","session":"18446744073709551615","generation":2,"action":"advance","frame":9,"expires_in_ms":100}"#;
        assert!(serde_json::from_str::<Client>(motion).is_err());
    }

    #[test]
    fn ai_link_failure_never_preserves_auto_rearm_intent() {
        let now = Instant::now();
        let profile = DriveProfile {
            start_pwm: 80,
            curve: 1.0,
        };
        let mut operator = Operator {
            gate: Gate::Armed {
                token: "0123456789ABCDEF0123456789ABCDEF".into(),
                sequence: 1,
                profile,
                pwm: (0, 0),
                updated: now,
            },
            ..Operator::default()
        };
        operator
            .handoff
            .delegate(now, true, true, false, Duration::from_millis(500))
            .unwrap();
        assert!(operator.recovery_profile().is_none());
    }

    #[test]
    fn stop_without_ack_stays_stopping_even_after_local_timer_state_is_cleared() {
        let mut operator = Operator::default();
        operator.handoff.request_stop();
        assert!(operator.stop.is_none());
        assert!(matches!(operator.state(), ControlState::Stopping));
        assert!(operator.handoff.acknowledge_stop());
        assert!(matches!(operator.state(), ControlState::Idle));
    }

    #[test]
    fn delegation_waits_for_zero_ack_after_motion() {
        let start = Instant::now();
        let mut op = Operator {
            gate: Gate::Armed {
                token: "TEST".into(),
                sequence: 0,
                profile: DriveProfile {
                    start_pwm: 0,
                    curve: 1.0,
                },
                pwm: (0, 0),
                updated: start,
            },
            last_ack: Some(start),
            ..Operator::default()
        };
        let moving = start + TICK;
        let neutral = moving + TICK;
        op.drive(moving, (1., 0.), 35);
        assert!(!op.neutral_confirmed(moving));
        op.drive(neutral, (0., 0.), 35);
        op.acknowledge("OK DRIVE TEST 1", neutral);
        assert!(!op.neutral_confirmed(neutral));
        op.acknowledge("OK DRIVE TEST 2", neutral);
        assert!(op.neutral_confirmed(neutral));
        assert!(!op.neutral_confirmed(neutral + FIRST_ZERO_TIMEOUT));
    }

    #[test]
    fn resume_requires_fresh_feedback_and_new_outward_motion() {
        let now = Instant::now();
        let mut hold = VideoHold {
            settings: Failsafe::default(),
            since: now,
            first_zero: 1,
            acknowledged: None,
            baseline: None,
        };
        assert!(!hold.can_release(now, now, (1., 0.)));
        assert!(!hold.active(now + FIRST_ZERO_TIMEOUT));
        hold.acknowledged = Some(now);
        assert!(!hold.active(now + Duration::from_secs(3)));
        for stick in [1., 1., 0.6, 0.55, 0.64] {
            assert!(!hold.can_release(now, now, (stick, 0.)));
        }
        assert!(hold.can_release(now, now, (0.72, 0.)));
        let late = now + RECOVERY_AGE;
        assert!(!hold.can_release(late, late, (1., 0.)));
        assert!(hold.baseline.is_none());
        hold.settings.resume_percent = 10;
        hold.settings.hold_ack_ms = 400;
        assert!(!hold.can_release(now, now, (0.08, 0.08)));
        assert!(!hold.can_release(now, now, (0.09, 0.08)));
        assert!(hold.can_release(now, now, (0.1, 0.)));
        assert!(!hold.active(now + Duration::from_millis(400)));
    }

    #[test]
    fn video_deadline_is_independent_of_snapshot_expiry() {
        let start = Instant::now();
        let mut op = Operator {
            gate: Gate::Armed {
                token: "TEST".into(),
                sequence: 5,
                profile: DriveProfile {
                    start_pwm: 170,
                    curve: 1.6,
                },
                pwm: (200, 200),
                updated: start,
            },
            last_input: Some((start + Duration::from_millis(4900), start)),
            last_ack: Some(start + Duration::from_millis(4900)),
            ..Default::default()
        };
        assert_eq!(op.hold_deadline(), Some(start + Duration::from_secs(5)));
        assert_eq!(op.video_remaining(start + VIDEO_AGE), Some(4500));
        let now = start + op.settings.video_stop();
        op.begin_hold(now);
        assert_eq!(op.drive(now, (0., 0.), 255), "DRIVE TEST 6 0 0");
        op.acknowledge("OK DRIVE OLD 6", now);
        op.acknowledge("OK DRIVE TEST 5", now);
        assert!(op.hold.as_ref().unwrap().acknowledged.is_none());
        op.acknowledge("OK DRIVE TEST 6", now);
        assert_eq!(op.hold.as_ref().unwrap().acknowledged, Some(now));
    }

    #[test]
    fn stale_arm_reply_cannot_arm_a_disarmed_or_different_session() {
        let request = "A".repeat(32);
        let token = "B".repeat(32);
        let mut gate = Gate::Pending {
            request: request.clone(),
            token: None,
            since: Instant::now(),
            profile: DriveProfile {
                start_pwm: 0,
                curve: 1.0,
            },
        };
        assert!(gate.reply(&format!("OK ARM {request} {token}")).is_none());
        assert!(matches!(gate, Gate::Pending { token: None, .. }));
        assert_eq!(
            gate.reply(&format!("CHALLENGE {request} {token}")).unwrap(),
            format!("ARM {request} {token}")
        );
        gate = Gate::Idle;
        gate.reply(&format!("OK ARM {request} {token}"));
        assert!(matches!(gate, Gate::Idle));
    }

    #[test]
    fn curves_mixed_wheels_from_the_start_pwm_to_the_limit() {
        let profile = DriveProfile {
            start_pwm: 170,
            curve: 1.6,
        };
        assert_eq!(target_pwm(0.07, -0.07, profile, 255), (0, 0));
        assert_eq!(target_pwm(0.081, 0.0, profile, 255), (170, 170));
        assert_eq!(target_pwm(1.0, 0.0, profile, 255), (255, 255));
        assert_eq!(target_pwm(-1.0, 0.0, profile, 255), (-255, -255));
        assert_eq!(target_pwm(0.0, 1.0, profile, 255), (255, -255));
        assert_eq!(target_pwm(1.0, 1.0, profile, 255), (255, 0));
        let (left, right) = target_pwm(0.6, 0.2, profile, 255);
        assert!(left > right && right >= 170 && left < 255);
        assert!(!profile.is_valid(169));
        assert!(
            !DriveProfile {
                curve: f32::NAN,
                ..profile
            }
            .is_valid(255)
        );
    }

    #[test]
    fn limits_rise_and_releases_without_ramping_down() {
        assert_eq!(ramp_pwm(0, 170, 40), 40);
        assert_eq!(ramp_pwm(170, 250, 40), 210);
        assert_eq!(ramp_pwm(210, 170, 40), 170);
        assert_eq!(ramp_pwm(-200, 0, 40), 0);
        assert_eq!(ramp_pwm(-200, 200, 40), 0);
    }
}
