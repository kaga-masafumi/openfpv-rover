// SPDX-License-Identifier: Apache-2.0
//! Observations only. This module has no command sender or motion authority.
pub(crate) mod calibration;
pub(crate) mod rth;
pub(crate) mod waypoint;
use super::*;
use axum::extract::{OriginalUri, Path, Request};
use serde::Deserialize;
use std::time::{SystemTime, UNIX_EPOCH};
use tower_http::services::ServeFile;

const GPS_TTL: u64 = 1200;
const MAG_TTL: u64 = 250;
const LINK_TTL: u64 = 1000;

#[derive(Deserialize)]
struct Pvt {
    ms: u64,
    tow: u32,
    #[serde(rename = "type")]
    kind: u8,
    ok: bool,
    sv: u8,
    lat: i32,
    lon: i32,
    msl: i32,
    speed: i32,
    course: i32,
    hacc: u32,
    vacc: u32,
    utc: [u16; 6],
    valid: u8,
}

impl Pvt {
    fn utc(&self) -> Option<String> {
        let [y, m, d, h, min, s] = self.utc;
        let leap = y % 4 == 0 && (y % 100 != 0 || y % 400 == 0);
        let end = match m {
            2 => 28 + u16::from(leap),
            4 | 6 | 9 | 11 => 30,
            1..=12 => 31,
            _ => return None,
        };
        (self.valid & 7 == 7
            && (1980..=9999).contains(&y)
            && (1..=end).contains(&d)
            && h < 24
            && min < 60
            && s <= 60)
            .then(|| format!("{y:04}-{m:02}-{d:02}T{h:02}:{min:02}:{s:02}Z"))
    }
}

// Raw NAV-PVT metadata can still be useful when no coordinate is trustworthy.
#[derive(Deserialize, Serialize, Clone)]
struct Diagnostics {
    ms: u64,
    frames: u32,
    tow: u32,
    epoch: String,
    sv: u8,
    #[serde(rename = "type")]
    kind: u8,
    flags: u8,
    valid: u8,
    invalid_llh: bool,
}

#[derive(Deserialize)]
pub struct Packet {
    boot: u32,
    seq: u32,
    ms: u64,
    uart: bool,
    rx: u64,
    bytes: u32,
    ubx: u32,
    bad: u32,
    message: u16,
    count: u32,
    pvt: Option<Pvt>,
    diag: Option<Diagnostics>,
    mag: String,
    mag_ms: u64,
    xyz: Option<[i16; 3]>,
    pwm: [i16; 2],
}

// Horizontal plane only. X points forward, Y right; reverse Y for opposite handedness.
#[derive(Default, Deserialize, Serialize, Clone, Copy, Debug)]
#[serde(deny_unknown_fields)]
struct Compass {
    #[serde(default)]
    yaw_deg: f64,
    #[serde(default)]
    invert_y: bool,
    calibration: Option<[f64; 4]>,
}
impl Compass {
    fn heading(&self, [x, y, _]: [i16; 3]) -> Option<f64> {
        let [bx, by, sx, sy] = self.calibration.unwrap_or([0., 0., 1., 1.]);
        let x = (f64::from(x) - bx) * sx;
        let y = (f64::from(y) - by) * sy * if self.invert_y { -1. } else { 1. };
        (x.hypot(y) > 0.).then(|| ((-y).atan2(x).to_degrees() + self.yaw_deg).rem_euclid(360.))
    }
    fn load() -> Option<Self> {
        let Some(value) = env::var_os("OPENFPV_COMPASS") else {
            return Some(Self::default());
        };
        let c: Self = serde_json::from_str(value.to_str()?).ok()?;
        c.valid().then_some(c)
    }
    fn valid(&self) -> bool {
        let c = self;
        !(c.yaw_deg.abs() > 360.
            || c.calibration.is_some_and(|[x, y, a, b]| {
                x.abs() > 32768.
                    || y.abs() > 32768.
                    || !(0.001..=1000.).contains(&a)
                    || !(0.001..=1000.).contains(&b)
            }))
    }
}

#[derive(Serialize, Deserialize, Clone, Default)]
struct Gps {
    connected: bool,
    fix_valid: bool,
    fix_type: Option<u8>,
    satellites: Option<u8>,
    lat_deg: Option<f64>,
    lon_deg: Option<f64>,
    msl_m: Option<f64>,
    speed_mps: Option<f64>,
    course_deg: Option<f64>,
    horizontal_accuracy_m: Option<f64>,
    vertical_accuracy_m: Option<f64>,
    utc: Option<String>,
    itow_ms: Option<u32>,
    update_ms: Option<u64>,
}

#[derive(Serialize, Deserialize, Clone)]
struct Sample {
    received_unix_ms: u64,
    boot: u32,
    seq: u32,
    rover_ms: u64,
    pwm: [i16; 2],
    uart: bool,
    rx_ms: Option<u64>,
    rx_bytes: u32,
    ubx_frames: u32,
    ubx_hz: Option<f64>,
    diag: Option<Diagnostics>,
    ubx_errors: u32,
    last_message: Option<u16>,
    pvt_count: u32,
    pvt_hz: Option<f64>,
    gps: Gps,
    mag_status: String,
    mag_ms: Option<u64>,
    mag_raw: Option<[i16; 3]>,
    magnetic_deg: Option<f64>,
    calibration: String,
}
impl Sample {
    fn expire(&mut self, age: u64) {
        let at = self.rover_ms.saturating_add(age);
        self.gps.connected = self.uart && self.rx_ms.is_some_and(|t| at - t < GPS_TTL);
        if !self.gps.connected {
            self.ubx_hz = None;
        }
        if !self.gps.connected
            || self
                .diag
                .as_ref()
                .is_some_and(|d| at.saturating_sub(d.ms) >= GPS_TTL)
        {
            self.diag = None;
        }
        if !self.gps.connected || self.gps.update_ms.is_none_or(|t| at - t >= GPS_TTL) {
            self.gps = Gps {
                connected: self.gps.connected,
                ..Gps::default()
            };
            self.pvt_hz = None;
        }
        if self.mag_ms.is_none_or(|t| at - t >= MAG_TTL) {
            self.mag_raw = None;
            self.magnetic_deg = None;
            if self.mag_status == "ok" {
                self.mag_status = "stale".into();
            }
        }
    }
}
#[derive(Default)]
pub struct History {
    pub(crate) book: calibration::Book,
    calibration_fault: u64,
    last_moving: Option<Instant>,
    latest: Option<(Sample, Instant)>,
    previous: VecDeque<u32>,
    rates: VecDeque<(u64, u32)>,
    reception: VecDeque<(u64, u32)>,
    compass: Option<Compass>,
    log: Option<tokio::sync::mpsc::Sender<Sample>>,
    active: Option<String>,
    failed: bool,
}
impl History {
    pub fn configured() -> Self {
        Self {
            compass: Compass::load(),
            ..Self::default()
        }
    }
    pub fn push(&mut self, p: Packet, now: Instant) {
        if p.rx > p.ms
            || p.mag_ms > p.ms
            || p.pwm.iter().any(|v| v.unsigned_abs() > 255)
            || p.pvt
                .as_ref()
                .is_some_and(|x| x.ms > p.ms || x.tow >= 604800000)
            || self.previous.contains(&p.boot)
        {
            return;
        }
        if let Some((last, _)) = &self.latest {
            if last.boot == p.boot {
                if p.seq <= last.seq || p.ms <= last.rover_ms {
                    return;
                }
            } else {
                self.previous.push_back(last.boot);
                if self.previous.len() > 16 {
                    self.previous.pop_front();
                }
                self.rates.clear();
                self.reception.clear();
            }
        }
        self.reception.push_back((p.ms, p.ubx));
        while self.reception.len() > 80 || self.reception.front().is_some_and(|a| p.ms - a.0 > 3000)
        {
            self.reception.pop_front();
        }
        let ubx_hz = self.reception.front().and_then(|&(ms, frames)| {
            let elapsed = p.ms - ms;
            (elapsed >= 1000 && p.ubx >= frames)
                .then(|| f64::from(p.ubx - frames) * 1000. / elapsed as f64)
        });
        let mut gps = Gps::default();
        let mut rate = None;
        if let Some(x) = p.pvt {
            if self.rates.back().is_none_or(|&(ms, _)| ms < x.ms) {
                self.rates.push_back((x.ms, p.count));
                while self.rates.len() > 64 || self.rates.front().is_some_and(|a| x.ms - a.0 > 3000)
                {
                    self.rates.pop_front();
                }
            }
            if let Some(&(ms, count)) = self.rates.front()
                && x.ms.saturating_sub(ms) >= 1000
                && p.count >= count
            {
                rate = Some(f64::from(p.count - count) * 1000. / (x.ms - ms) as f64);
            }
            gps.fix_type = Some(x.kind);
            gps.satellites = Some(x.sv);
            gps.utc = x.utc();
            gps.itow_ms = Some(x.tow);
            gps.update_ms = Some(x.ms);
            // The B101 can keep reporting fixOK and 3D briefly after all SVs are lost.
            if x.ok
                && x.sv > 0
                && (2..=4).contains(&x.kind)
                && x.lat.unsigned_abs() <= 900000000
                && x.lon.unsigned_abs() <= 1800000000
            {
                gps.fix_valid = true;
                gps.lat_deg = Some(f64::from(x.lat) / 1e7);
                gps.lon_deg = Some(f64::from(x.lon) / 1e7);
                gps.horizontal_accuracy_m =
                    (x.hacc != u32::MAX).then_some(f64::from(x.hacc) / 1000.);
                if x.kind != 2 {
                    gps.msl_m = (x.msl != i32::MIN).then_some(f64::from(x.msl) / 1000.);
                    gps.vertical_accuracy_m =
                        (x.vacc != u32::MAX).then_some(f64::from(x.vacc) / 1000.);
                }
                gps.speed_mps = (x.speed >= 0).then_some(f64::from(x.speed) / 1000.);
                gps.course_deg = (x.speed >= 300 && (0..36000000).contains(&x.course))
                    .then_some(f64::from(x.course) / 1e5);
            }
        }
        let xyz = p.xyz.filter(|_| p.mag == "ok");
        let mut s = Sample {
            received_unix_ms: SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap_or_default()
                .as_millis() as u64,
            boot: p.boot,
            seq: p.seq,
            rover_ms: p.ms,
            pwm: p.pwm,
            uart: p.uart,
            rx_ms: (p.rx > 0).then_some(p.rx),
            rx_bytes: p.bytes,
            ubx_frames: p.ubx,
            ubx_hz,
            diag: p.diag.filter(|d| d.ms <= p.ms),
            ubx_errors: p.bad,
            last_message: (p.ubx != 0).then_some(p.message),
            pvt_count: p.count,
            pvt_hz: rate,
            gps,
            mag_status: p.mag,
            mag_ms: (p.mag_ms > 0).then_some(p.mag_ms),
            mag_raw: xyz,
            magnetic_deg: xyz.and_then(|v| self.compass.as_ref()?.heading(v)),
            calibration: match &self.compass {
                None => "invalid",
                Some(c) if c.calibration.is_some() => "xy",
                _ => "raw",
            }
            .into(),
        };
        s.expire(0);
        if s.mag_raw.is_none()
            || s.pwm != [0, 0]
            || self.latest.as_ref().is_some_and(|(last, t)| {
                last.boot != s.boot || now.duration_since(*t).as_millis() >= MAG_TTL as u128
            })
        {
            self.calibration_fault = self.calibration_fault.wrapping_add(1);
        }
        if let Some(tx) = &self.log
            && tx.try_send(s.clone()).is_err()
        {
            self.failed = true;
            self.log = None;
        }
        self.latest = Some((s, now));
    }
    fn waypoint_sample(&self, sample: &Sample, age: u64) -> Result<waypoint::Fix, &'static str> {
        let gps = &sample.gps;
        let fix_age_ms = sample
            .rover_ms
            .saturating_add(age)
            .saturating_sub(gps.update_ms.ok_or("no_current_gps_fix")?);
        let accuracy = gps.horizontal_accuracy_m.ok_or("no_gps_accuracy")?;
        if !gps.connected
            || !gps.fix_valid
            || gps.fix_type != Some(3)
            || gps.satellites.unwrap_or(0) < 8
            || !(0.001..=2.5).contains(&accuracy)
            || fix_age_ms >= 1000
        {
            return Err("gps_fix_not_usable");
        }
        let position = waypoint::Goal {
            lat: gps.lat_deg.ok_or("no_current_gps_fix")?,
            lon: gps.lon_deg.ok_or("no_current_gps_fix")?,
        };
        if !position.valid() {
            return Err("gps_position_out_of_range");
        }
        let profile = self.book.active;
        let magnetic = sample
            .magnetic_deg
            .filter(|_| {
                sample.mag_status == "ok" && sample.calibration == "xy" && profile.approved()
            })
            .ok_or("no_calibrated_heading")?;
        let heading_deg =
            (magnetic + profile.declination.ok_or("no_true_north_correction")?).rem_euclid(360.);
        Ok(waypoint::Fix {
            lat: position.lat,
            lon: position.lon,
            heading_deg,
            horizontal_accuracy_m: accuracy,
            fix_age_ms,
            epoch: (sample.boot, gps.itow_ms.ok_or("no_gps_epoch")?),
        })
    }

    pub(crate) fn waypoint_fix(&self, now: Instant) -> Result<waypoint::Fix, &'static str> {
        let (sample, age) = self.current(now).ok_or("no_fresh_navigation_telemetry")?;
        self.waypoint_sample(&sample, age)
    }

    pub(crate) fn api_gps(&self, now: Instant) -> serde_json::Value {
        let (sample, age_ms) = self.current(now).unzip();
        let fix = self.waypoint_fix(now);
        serde_json::json!({
            "gps": sample.map(|sample| sample.gps), "telemetry_age_ms": age_ms,
            "navigation_fix": fix.ok(), "navigation_unavailable": fix.err(),
        })
    }

    fn current(&self, now: Instant) -> Option<(Sample, u64)> {
        let (s, t) = self.latest.as_ref()?;
        let age = now.duration_since(*t).as_millis() as u64;
        if age >= LINK_TTL {
            return None;
        }
        let mut s = s.clone();
        s.expire(age);
        Some((s, age))
    }
}

pub async fn read(State(app): State<App>, headers: HeaderMap) -> Response {
    if !archive::authorized(&app, &headers) {
        return StatusCode::FORBIDDEN.into_response();
    }
    let h = app.rover.navigation.lock().unwrap();
    let (sample, age_ms) = h.current(Instant::now()).unzip();
    Json(
        serde_json::json!({"sample":sample,"age_ms":age_ms,"recording":h.active,"failed":h.failed}),
    )
    .into_response()
}

// Explicit recording only. No storage work or blocking writes in UDP reception.
fn folder() -> Option<PathBuf> {
    env::var_os("OPENFPV_NAV_DIR")
        .map(PathBuf::from)
        .or_else(|| {
            env::var_os("OPENFPV_STATE_DIR")
                .or_else(|| env::var_os("STATE_DIRECTORY"))
                .map(PathBuf::from)
                .or_else(|| {
                    env::var_os("HOME")
                        .map(|p| PathBuf::from(p).join(".local/state/openfpv-groundstation"))
                })
                .map(|p| p.join("navigation"))
        })
}
fn valid_name(name: &str) -> bool {
    name.strip_prefix("nav-")
        .and_then(|n| n.strip_suffix(".jsonl"))
        .is_some_and(|s| s.len() == 30 && s.bytes().all(|c| c.is_ascii_hexdigit() || c == b'-'))
}
pub async fn list(State(app): State<App>, headers: HeaderMap) -> Response {
    if !archive::authorized(&app, &headers) {
        return StatusCode::FORBIDDEN.into_response();
    }
    let Some(dir) = folder() else {
        return StatusCode::SERVICE_UNAVAILABLE.into_response();
    };
    let mut names = Vec::new();
    if let Ok(mut files) = tokio::fs::read_dir(dir).await {
        while let Ok(Some(file)) = files.next_entry().await {
            let name = file.file_name().to_string_lossy().into_owned();
            if valid_name(&name) && file.file_type().await.is_ok_and(|t| t.is_file()) {
                names.push(name);
            }
        }
    }
    names.sort_unstable_by(|a, b| b.cmp(a));
    Json(names).into_response()
}
pub async fn download(State(app): State<App>, Path(name): Path<String>, req: Request) -> Response {
    if !archive::authorized(&app, req.headers()) {
        return StatusCode::FORBIDDEN.into_response();
    }
    let Some(dir) = folder() else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let path = dir.join(&name);
    if !valid_name(&name)
        || !tokio::fs::symlink_metadata(&path)
            .await
            .is_ok_and(|s| s.is_file())
    {
        return StatusCode::NOT_FOUND.into_response();
    }
    let Ok(file) = ServeFile::new(path).try_call(req).await else {
        return StatusCode::INTERNAL_SERVER_ERROR.into_response();
    };
    let mut response = file.into_response();
    response.headers_mut().insert(
        header::CONTENT_DISPOSITION,
        HeaderValue::from_str(&format!("attachment; filename=\"{name}\"")).unwrap(),
    );
    response
}
pub async fn stop(
    State(app): State<App>,
    OriginalUri(uri): OriginalUri,
    headers: HeaderMap,
) -> StatusCode {
    if !same_origin(&headers, &uri, &app) || !archive::authorized(&app, &headers) {
        return StatusCode::FORBIDDEN;
    }
    app.rover.navigation.lock().unwrap().log = None;
    StatusCode::ACCEPTED
}
pub async fn start(
    State(app): State<App>,
    OriginalUri(uri): OriginalUri,
    headers: HeaderMap,
) -> StatusCode {
    use tokio::io::AsyncWriteExt;
    if !same_origin(&headers, &uri, &app) || !archive::authorized(&app, &headers) {
        return StatusCode::FORBIDDEN;
    }
    let Some(dir) = folder() else {
        return StatusCode::SERVICE_UNAVAILABLE;
    };
    let ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis();
    let name = format!("nav-{ms:013}-{:016x}.jsonl", rand::random::<u64>());
    let session = app.audio_key.subscribe();
    let (tx, mut rx) = tokio::sync::mpsc::channel::<Sample>(128);
    {
        let mut h = app.rover.navigation.lock().unwrap();
        if h.active.is_some() || h.current(Instant::now()).is_none() {
            return StatusCode::CONFLICT;
        }
        h.active = Some(name.clone());
        h.failed = false;
        h.log = Some(tx);
    }
    tokio::spawn(async move {
        let result = async {
            let mut builder = tokio::fs::DirBuilder::new();
            builder.recursive(true).mode(0o700).create(&dir).await?;
            let partial = dir.join(format!("{name}.part"));
            let mut file = tokio::fs::OpenOptions::new()
                .create_new(true)
                .write(true)
                .mode(0o600)
                .open(&partial)
                .await?;
            let mut session = session;
            let mut rows = 0;
            let mut full = false;
            loop {
                let sample = tokio::select! {
                    _=session.changed()=>break,
                    item=rx.recv()=>match item {Some(item)=>item,None=>break}
                };
                if rows % 100 == 0 {
                    let path = dir.clone();
                    if rows >= 72000
                        || tokio::task::spawn_blocking(move || archive::available_bytes(&path))
                            .await?
                            .unwrap_or(0)
                            < 2 << 30
                    {
                        full = true;
                        break;
                    }
                }
                let mut row = serde_json::to_vec(&sample)?;
                row.push(b'\n');
                file.write_all(&row).await?;
                rows += 1;
            }
            file.sync_all().await?;
            drop(file);
            tokio::fs::rename(&partial, dir.join(name)).await?;
            anyhow::ensure!(!full, "log limit reached");
            Ok::<(), anyhow::Error>(())
        }
        .await;
        let mut h = app.rover.navigation.lock().unwrap();
        h.failed |= result.is_err();
        h.log = None;
        h.active = None;
    });
    StatusCode::ACCEPTED
}

#[cfg(test)]
mod tests {
    use super::*;
    pub(super) fn packet(i: u32) -> Packet {
        Packet {
            boot: 3,
            seq: i,
            ms: 1000 + i as u64 * 100,
            uart: true,
            rx: 1000 + i as u64 * 100,
            bytes: 400,
            ubx: i,
            bad: 0,
            message: 263,
            count: i,
            diag: None,
            pvt: Some(Pvt {
                ms: 1000 + i as u64 * 100,
                tow: 100 * i,
                kind: 3,
                ok: true,
                sv: 11,
                lat: 123456789,
                lon: -250000000,
                msl: 4200,
                speed: 1234,
                course: 9000000,
                hacc: 2000,
                vacc: 4000,
                utc: [2026, 12, 28, 10, 32, 45],
                valid: 7,
            }),
            mag: "ok".into(),
            mag_ms: 1000 + i as u64 * 100,
            xyz: Some([0, -40, 10]),
            pwm: [-30, 30],
        }
    }
    pub(super) fn history() -> History {
        History {
            compass: Some(Compass::default()),
            ..Default::default()
        }
    }
    #[test]
    fn separates_time_fix_and_transport() {
        let t = Instant::now();
        let mut h = history();
        for i in 1..=11 {
            h.push(packet(i), t);
        }
        let s = h.current(t).unwrap().0;
        assert_eq!(s.pvt_hz, Some(10.));
        assert_eq!(s.gps.lon_deg, Some(-25.));
        assert_eq!(s.gps.speed_mps, Some(1.234));
        assert_eq!(s.gps.msl_m, Some(4.2));
        assert_eq!(s.gps.utc.as_deref(), Some("2026-12-28T10:32:45Z"));
        assert_eq!(s.magnetic_deg, Some(90.));
        assert!(
            h.current(t + Duration::from_millis(250))
                .unwrap()
                .0
                .magnetic_deg
                .is_none()
        );
        assert!(h.current(t + Duration::from_secs(1)).is_none());
        let mut p = packet(12);
        p.pvt.as_mut().unwrap().ok = false;
        h.push(p, t);
        h.push(packet(11), t);
        let s = h.current(t).unwrap().0;
        assert!(s.gps.connected && !s.gps.fix_valid && s.gps.lon_deg.is_none());
        let mut p = packet(13);
        p.pvt = None;
        h.push(p, t);
        assert!(h.current(t).unwrap().0.gps.update_ms.is_none());
    }
    #[test]
    fn repeated_clock_is_diagnostic_only() {
        let mut h = history();
        let t = Instant::now();
        for i in 1..=21 {
            let mut p = packet(i);
            p.pvt = None;
            p.count = 1;
            p.diag = Some(Diagnostics {
                ms: p.ms - 500,
                frames: i,
                tow: 0,
                epoch: "repeat".into(),
                sv: 0,
                kind: 0,
                flags: 0,
                valid: 0,
                invalid_llh: false,
            });
            h.push(p, t);
        }
        let s = h.current(t).unwrap().0;
        assert_eq!(s.ubx_hz, Some(10.));
        assert!(s.gps.connected && !s.gps.fix_valid && s.gps.lat_deg.is_none());
        assert!(s.pvt_hz.is_none() && s.magnetic_deg.is_some());
        assert_eq!(s.diag.unwrap().epoch, "repeat");
        assert!(
            h.current(t + Duration::from_millis(700))
                .unwrap()
                .0
                .diag
                .is_none()
        );
        h.push(packet(22), t);
        assert!(h.current(t).unwrap().0.gps.fix_valid);
    }

    #[test]
    fn zero_satellites_invalidates_a_reported_3d_fix() {
        let mut h = history();
        let t = Instant::now();
        h.push(packet(1), t);
        let mut p = packet(2);
        p.pvt.as_mut().unwrap().sv = 0;
        h.push(p, t);
        let gps = h.current(t).unwrap().0.gps;
        assert!(gps.connected && !gps.fix_valid);
        assert_eq!(gps.satellites, Some(0));
        assert!(gps.lat_deg.is_none() && gps.lon_deg.is_none() && gps.speed_mps.is_none());
    }

    #[test]
    fn stale_invalid_and_replayed_fixes_are_not_positions() {
        let mut h = history();
        let t = Instant::now();
        let mut p = packet(21);
        p.pvt = packet(1).pvt;
        h.push(p, t);
        assert!(h.current(t).unwrap().0.gps.lat_deg.is_none());
        let mut p = packet(22);
        p.pvt.as_mut().unwrap().lat = 910000000;
        h.push(p, t);
        assert!(!h.current(t).unwrap().0.gps.fix_valid);
        let mut p = packet(1);
        p.boot = 4;
        let x = p.pvt.as_mut().unwrap();
        x.kind = 2;
        x.speed = 0;
        x.utc[2] = 32;
        h.push(p, t);
        h.push(packet(23), t);
        let s = h.current(t).unwrap().0;
        assert_eq!(s.boot, 4);
        assert!(
            s.gps.fix_valid
                && s.gps.msl_m.is_none()
                && s.gps.course_deg.is_none()
                && s.gps.utc.is_none()
        );
    }
    #[test]
    fn compass_geometry_and_overflow() {
        let mut h = history();
        let t = Instant::now();
        h.compass = Some(Compass {
            yaw_deg: 90.,
            invert_y: true,
            calibration: Some([10., 20., 1., 2.]),
        });
        let mut p = packet(1);
        p.xyz = Some([10, 0, 5]);
        h.push(p, t);
        assert_eq!(h.current(t).unwrap().0.magnetic_deg, Some(0.));
        let mut p = packet(2);
        p.mag = "overflow".into();
        h.push(p, t);
        assert!(h.current(t).unwrap().0.mag_raw.is_none());
        assert!(!valid_name("../../station.env"));
    }
}
