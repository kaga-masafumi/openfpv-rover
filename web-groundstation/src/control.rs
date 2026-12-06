use std::time::Duration;

use axum::extract::ws::{Message, WebSocket};
use serde::{Deserialize, Serialize};
use serde_json::json;
use subtle::ConstantTimeEq;
use tokio::time::{Instant, timeout};

use crate::{App, ControlState, Rover, age_ms, video::VIDEO_AGE};

const INPUT_AGE: Duration = Duration::from_millis(250);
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
}

impl Operator {
    fn permits_drive(&self, now: Instant) -> bool {
        self.last_input.is_some_and(|(input, frame)| {
            now.duration_since(input) < INPUT_AGE && now.duration_since(frame) < VIDEO_AGE
        })
    }

    async fn stop(&mut self, rover: &Rover) {
        self.gate = Gate::Idle;
        self.ticks.clear();
        self.last_input = None;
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
    let Ok(Ok(Some(Client::Login { passphrase }))) = timeout(Duration::from_secs(5), async {
        command(socket.recv().await)
    })
    .await
    else {
        return;
    };
    if !bool::from(passphrase.as_bytes().ct_eq(app.passphrase.as_bytes())) {
        let _ = send(&mut socket, json!({"type":"error","code":"unauthorized"})).await;
        return;
    }
    let Ok(_lease) = app.operator.try_acquire() else {
        let _ = send(&mut socket, json!({"type":"error","code":"busy"})).await;
        return;
    };
    let mut replies = app.rover.replies.subscribe();
    let mut shutdown = app.shutdown.clone();
    if *shutdown.borrow() {
        return;
    }
    let mut operator = Operator::default();
    let mut ticks = tokio::time::interval(TICK);
    ticks.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    let mut tick = 0_u64;
    // Establish a disarmed baseline before this client may request ARM.
    operator.stop(&app.rover).await;

    loop {
        let now = Instant::now();
        if (!matches!(operator.gate, Gate::Idle) && !operator.permits_drive(now))
            || matches!(operator.gate, Gate::Pending { since, .. } if now.duration_since(since) >= ARM_AGE)
        {
            operator.stop(&app.rover).await;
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
                let info = json!({
                    "type":"tick", "tick":tick, "state":operator.state(),
                    "stop_ack":app.rover.stop_ack.borrow().map(age_ms)
                });
                if send(&mut socket, info).await.is_err() { break; }
            }
            message = socket.recv() => {
                match command(message) {
                    Err(()) => break,
                    Ok(Some(Client::Stop)) => operator.stop(&app.rover).await,
                    Ok(Some(Client::Input { tick, frame, throttle, steer, arm, profile })) => {
                        if operator.stop.is_some() { continue; }
                        if !(-1.0..=1.0).contains(&throttle) || !(-1.0..=1.0).contains(&steer) {
                            operator.stop(&app.rover).await;
                            continue;
                        }
                        let Some((_, issued)) = operator.ticks.iter().copied().find(|(id, _)| *id == tick) else {
                            continue;
                        };
                        operator.ticks.retain(|(id, _)| *id > tick);
                        let Some(frame) = app.rover.frame_time(frame) else { continue; };
                        let now = Instant::now();
                        if now.duration_since(issued) >= INPUT_AGE || now.duration_since(frame) >= VIDEO_AGE {
                            continue;
                        }
                        operator.last_input = Some((issued, frame));
                        let neutral = throttle.abs() <= DEADZONE && steer.abs() <= DEADZONE;
                        let outgoing = match &mut operator.gate {
                            Gate::Idle if arm && neutral => {
                                let profile = profile.unwrap_or(DriveProfile { start_pwm: 0, curve: 1.0 });
                                if !profile.is_valid(app.max_pwm) { continue; }
                                let request = format!("{:032X}", rand::random::<u128>());
                                let query = format!("ARM? {request}");
                                operator.gate = Gate::Pending { request, token: None, since: now, profile };
                                Some(query)
                            }
                            Gate::Pending { .. } if !neutral => Some("STOP".to_owned()),
                            Gate::Armed { token, sequence, profile, pwm, updated } => {
                                if let Some(next) = sequence.checked_add(1) {
                                    *sequence = next;
                                    let target = target_pwm(throttle, steer, *profile, app.max_pwm);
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
                            operator.stop(&app.rover).await;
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
                if !operator.permits_drive(Instant::now())
                    || matches!(operator.gate, Gate::Pending { since, .. } if since.elapsed() >= ARM_AGE)
                { continue; }
                if let Some(outgoing) = operator.gate.reply(&reply)
                    && (outgoing == "STOP" || app.rover.send(&outgoing).await.is_err())
                {
                    operator.stop(&app.rover).await;
                }
            }
        }
    }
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
