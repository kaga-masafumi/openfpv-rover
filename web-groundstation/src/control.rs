use std::time::Duration;

use axum::extract::ws::{Message, WebSocket};
use serde::{Deserialize, Serialize};
use serde_json::json;
use subtle::ConstantTimeEq;
use tokio::time::{Instant, timeout};

use crate::{App, ControlState, Rover, age_ms, video::VIDEO_AGE};

const INPUT_AGE: Duration = Duration::from_millis(250);
const VIDEO_PAUSE: Duration = Duration::from_millis(350);
const FIRST_ZERO_TIMEOUT: Duration = Duration::from_millis(400);
const HOLD_ACK_TIMEOUT: Duration = Duration::from_secs(3);
const RECOVERY_AGE: Duration = Duration::from_millis(200);
const CENTER_TIME: Duration = Duration::from_millis(100);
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
    FieldLogin {
        ticket: String,
    },
    FieldResume {
        key: String,
    },
    Login {
        passphrase: String,
    },
    Input {
        tick: u64,
        frame: u64,
        throttle: f32,
        steer: f32,
        arm: bool,
        profile: Option<DriveProfile>,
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
    gate: Gate,
    // Keep a bounded window so replies can arrive between successive ticks.
    ticks: std::collections::VecDeque<(u64, Instant)>,
    last_input: Option<(Instant, Instant)>,
    stop: Option<Instant>,
    hold: Option<VideoHold>,
    stop_reason: Option<&'static str>,
}

// Keep an existing ARM session at zero PWM only while both links are live.
// Require a reply to a zero command issued during this hold.
struct VideoHold {
    since: Instant,
    first_zero: u32,
    acknowledged: Option<Instant>,
    centered: Option<Instant>,
}

impl VideoHold {
    fn active(&self, now: Instant) -> bool {
        // Only tolerate a longer reply gap after the rover accepted zero PWM.
        match self.acknowledged {
            None => now.duration_since(self.since) < FIRST_ZERO_TIMEOUT,
            Some(ack) => now.duration_since(ack) < HOLD_ACK_TIMEOUT,
        }
    }

    fn can_release(&mut self, now: Instant, frame: Instant, neutral: bool) -> bool {
        if !neutral
            || now.duration_since(frame) >= RECOVERY_AGE
            || self
                .acknowledged
                .is_none_or(|ack| now.duration_since(ack) >= RECOVERY_AGE)
        {
            self.centered = None;
            return false;
        }
        now.duration_since(*self.centered.get_or_insert(now)) >= CENTER_TIME
    }
}

impl Operator {
    fn expiry(&self, now: Instant) -> Option<&'static str> {
        let Some((input, frame)) = self.last_input else {
            return Some("操作入力なし");
        };
        if now.duration_since(input) >= INPUT_AGE {
            return Some("操作入力が250 ms途絶");
        }
        if let Some(hold) = &self.hold {
            if !hold.active(now) {
                return Some(if hold.acknowledged.is_some() {
                    "HOLD中に車体のゼロ指令応答が3秒途絶"
                } else {
                    "HOLD開始時に車体のゼロ指令応答が400 ms途絶"
                });
            }
        } else if now.duration_since(frame) >= VIDEO_AGE {
            return Some("HOLD移行前に映像が500 ms経過");
        }
        if matches!(self.gate, Gate::Pending { since, .. } if now.duration_since(since) >= ARM_AGE)
        {
            return Some("ARM確認がタイムアウト");
        }
        None
    }

    async fn stop(&mut self, rover: &Rover, reason: &'static str) {
        if !matches!(self.gate, Gate::Idle) {
            self.stop_reason = Some(reason);
            eprintln!("Control STOP: {reason}");
        }
        self.gate = Gate::Idle;
        self.ticks.clear();
        self.last_input = None;
        self.hold = None;
        if self.stop.is_none() {
            self.stop = Some(Instant::now());
            rover.stop_ack.send_replace(None);
            rover.stop().await;
        }
    }

    fn state(&self) -> ControlState {
        if self.stop.is_some() {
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
    let mut operator = Operator::default();
    let mut ticks = tokio::time::interval(TICK);
    ticks.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    let mut tick = 0_u64;
    // Establish a disarmed baseline before this client may request ARM.
    operator.stop(&app.rover, "初期化").await;

    loop {
        let now = Instant::now();
        if !matches!(operator.gate, Gate::Idle)
            && let Some(reason) = operator.expiry(now)
        {
            operator.stop(&app.rover, reason).await;
        }
        app.rover.control.send_replace(operator.state());
        tokio::select! {
            biased;
            _ = shutdown.changed() => break,
            _ = ticks.tick() => {
                if let Some(started) = operator.stop {
                    if started.elapsed() >= WATCHDOG_SETTLE {
                        operator.stop = None;
                    } else if started.elapsed() >= STOP_RETRY {
                        app.rover.stop().await;
                    }
                }
                tick += 1;
                let now = Instant::now();
                operator.ticks.retain(|(_, issued)| now.duration_since(*issued) < INPUT_AGE);
                operator.ticks.push_back((tick, now));
                let mut info = json!({
                    "type":"tick", "tick":tick, "state":operator.state(), "video_hold":operator.hold.is_some(),
                    "stop_reason":operator.stop_reason, "stop_ack":app.rover.stop_ack.borrow().map(age_ms)
                });
                if tick == 1 {
                    info["audio_key"] = json!(audio_key);
                    if let Some(key) = &field_key { info["field_key"] = json!(key); }
                }
                if send(&mut socket, info).await.is_err() { break; }
            }
            message = socket.recv() => {
                match command(message) {
                    Err(()) => break,
                    Ok(Some(Client::Stop)) => operator.stop(&app.rover, "ブラウザから停止要求").await,
                    Ok(Some(Client::Input { tick, frame, throttle, steer, arm, profile })) => {
                        if operator.stop.is_some() { continue; }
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
                        if !matches!(operator.gate, Gate::Idle) && let Some(reason) = operator.expiry(now) {
                            operator.stop(&app.rover, reason).await;
                            continue;
                        }
                        let displayed = app.rover.frame_time(frame);
                        let fresh = displayed.is_some_and(|time| now.duration_since(time) < VIDEO_PAUSE);
                        let neutral = throttle.abs() <= DEADZONE && steer.abs() <= DEADZONE;
                        if !fresh {
                            let Gate::Armed { sequence, .. } = operator.gate else { continue; };
                            operator.hold.get_or_insert(VideoHold {
                                since: now, first_zero: sequence.saturating_add(1),
                                acknowledged: None, centered: None,
                            });
                        }
                        let Some(frame) = displayed.or_else(|| operator.last_input.map(|(_, time)| time)) else { continue; };
                        operator.last_input = Some((issued, frame));
                        let paused = operator.hold.is_some();
                        if let Some(hold) = &mut operator.hold
                            && hold.can_release(now, frame, neutral && fresh)
                        {
                            operator.hold = None;
                            // Discard any input sampled before the neutral interlock cleared.
                            operator.ticks.clear();
                        }
                        let outgoing = match &mut operator.gate {
                            Gate::Idle if arm && neutral => {
                                let profile = profile.unwrap_or(DriveProfile { start_pwm: 0, curve: 1.0 });
                                if !profile.is_valid(app.max_pwm) { continue; }
                                let request = format!("{:032X}", rand::random::<u128>());
                                let query = format!("ARM? {request}");
                                operator.stop_reason = None;
                                operator.gate = Gate::Pending { request, token: None, since: now, profile };
                                Some(query)
                            }
                            Gate::Pending { .. } if !neutral => Some("STOP".to_owned()),
                            Gate::Armed { token, sequence, profile, pwm, updated } => {
                                if let Some(next) = sequence.checked_add(1) {
                                    *sequence = next;
                                    let target = if paused { (0, 0) } else { target_pwm(throttle, steer, *profile, app.max_pwm) };
                                    let rise = (now.duration_since(*updated).min(TICK * 2).as_secs_f32() * PWM_RISE_PER_SECOND).round() as i16;
                                    let (left, right) = (ramp_pwm(pwm.0, target.0, rise), ramp_pwm(pwm.1, target.1, rise));
                                    *pwm = (left, right);
                                    *updated = now;
                                    Some(format!("DRIVE {token} {next} {left} {right}"))
                                } else { Some("STOP".to_owned()) }
                            }
                            _ => None,
                        };
                        if let Some(outgoing) = outgoing
                            && (outgoing == "STOP" || app.rover.send(&outgoing).await.is_err())
                        {
                            operator.stop(&app.rover, "走行指令の送信失敗またはARM中断").await;
                        }
                    }
                    _ => {}
                }
            }
            reply = replies.recv() => {
                let Ok(reply) = reply else { break; };
                if reply.trim() == "OK STOP" && operator.stop.take().is_some() {
                    operator.ticks.clear();
                }
                if operator.expiry(Instant::now()).is_some() { continue; }
                if let (Some(hold), Gate::Armed { token, sequence, .. }) = (&mut operator.hold, &operator.gate)
                    && let Some(ack) = reply.trim().strip_prefix("OK DRIVE ")
                    && let Some((id, seq)) = ack.split_once(' ')
                    && id == token && let Ok(seq) = seq.parse::<u32>()
                    && (hold.first_zero..=*sequence).contains(&seq)
                {
                    hold.first_zero = seq.saturating_add(1);
                    hold.acknowledged = Some(Instant::now());
                }
                if let Some(outgoing) = operator.gate.reply(&reply)
                    && (outgoing == "STOP" || app.rover.send(&outgoing).await.is_err())
                {
                    let reason = match reply.split_ascii_whitespace().nth(1) {
                        Some("SESSION") => "車体のARM失効（Wi-Fi切断・監視タイマーなど）",
                        Some("ORDER") => "車体が指令の順序を拒否",
                        Some("SOURCE") => "車体が操縦元を拒否",
                        _ => "ARM指令の送信失敗",
                    };
                    operator.stop(&app.rover, reason).await;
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
    fn hold_grace_requires_confirmed_zero_and_fresh_recovery() {
        let start = Instant::now();
        let at = |ms| start + Duration::from_millis(ms);
        let mut hold = VideoHold {
            since: start,
            first_zero: 1,
            acknowledged: None,
            centered: None,
        };
        assert!(!hold.active(at(400)));
        assert!(!hold.can_release(at(100), at(100), true));
        hold.acknowledged = Some(at(120));
        assert!(hold.active(at(3119)));
        assert!(!hold.active(at(3120)));
        assert!(!hold.can_release(at(220), at(220), true));
        assert!(!hold.can_release(at(420), at(420), true));
        hold.acknowledged = Some(at(650));
        assert!(!hold.can_release(at(650), at(450), true));
        assert!(!hold.can_release(at(660), at(660), false));
        assert!(!hold.can_release(at(680), at(680), true));
        hold.acknowledged = Some(at(750));
        assert!(!hold.can_release(at(779), at(750), true));
        assert!(hold.can_release(at(780), at(750), true));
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
