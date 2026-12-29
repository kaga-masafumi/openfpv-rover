// SPDX-License-Identifier: Apache-2.0
//! Session-local guidance. No network access, ARM authority or motor sender.
use super::{History, Sample};
use serde::Serialize;
use std::{env, io::BufRead, time::Duration};
use tokio::time::Instant;

const METRES: f64 = 111_195.;
const GAP: u64 = 500;
const MAX_POINTS: usize = 2048;
type Reason = &'static str;
const GPS: Reason = "GPS";
const MAG: Reason = "COMPASS";
const LOST: Reason = "GAP";
const JUMP: Reason = "JUMP";
const STILL: Reason = "STILL";
const HOME: Reason = "HOME";
const END: Reason = "ARRIVED";

#[derive(Clone, Copy, Default, Serialize, Debug)]
struct Geo {
    lat: f64,
    lon: f64,
}
fn wrap(x: f64) -> f64 {
    (x + 180.).rem_euclid(360.) - 180.
}
impl Geo {
    fn local(self, p: Geo) -> Point {
        Point {
            x: wrap(p.lon - self.lon) * METRES * self.lat.to_radians().cos(),
            y: (p.lat - self.lat) * METRES,
        }
    }
    fn geo(self, p: Point) -> Geo {
        Geo {
            lat: self.lat + p.y / METRES,
            lon: wrap(self.lon + p.x / (METRES * self.lat.to_radians().cos())),
        }
    }
}
#[derive(Default, Clone, Copy, Debug)]
struct Point {
    x: f64,
    y: f64,
}
impl Point {
    fn diff(self, p: Self) -> Self {
        Self {
            x: self.x - p.x,
            y: self.y - p.y,
        }
    }
    fn len(self) -> f64 {
        self.x.hypot(self.y)
    }
    fn bearing(self) -> f64 {
        self.x.atan2(self.y).to_degrees().rem_euclid(360.)
    }
    fn along(self, p: Self, t: f64) -> Self {
        Self {
            x: self.x + (p.x - self.x) * t,
            y: self.y + (p.y - self.y) * t,
        }
    }
    fn project(self, a: Self, b: Self) -> Self {
        let u = self.diff(a);
        let v = b.diff(a);
        a.along(
            b,
            ((u.x * v.x + u.y * v.y) / (v.x * v.x + v.y * v.y).max(1e-9)).clamp(0., 1.),
        )
    }
}

// Independent east/north constant-velocity Kalman filters. Symmetric 2x2 covariance.
#[derive(Clone, Copy)]
struct Axis {
    p: f64,
    v: f64,
    pp: f64,
    pv: f64,
    vv: f64,
}
impl Default for Axis {
    fn default() -> Self {
        Self {
            p: 0.,
            v: 0.,
            pp: 1.,
            pv: 0.,
            vv: 1.,
        }
    }
}
impl Axis {
    fn step(&mut self, z: f64, dt: f64, r: f64) {
        let q = 2.25; // white acceleration noise spectral density
        let pp = self.pp + 2. * dt * self.pv + dt * dt * self.vv + q * dt.powi(3) / 3.;
        let pv = self.pv + dt * self.vv + q * dt * dt / 2.;
        let vv = self.vv + q * dt;
        let prediction = self.p + self.v * dt;
        let innovation = z - prediction;
        self.p = prediction + pp / (pp + r) * innovation;
        self.v += pv / (pp + r) * innovation;
        self.pp = pp * r / (pp + r);
        self.pv = pv * r / (pp + r);
        self.vv = vv - pv * pv / (pp + r);
    }
}
#[derive(Default, Clone, Copy)]
struct Filter {
    x: Axis,
    y: Axis,
}
impl Filter {
    fn pos(self) -> Point {
        Point {
            x: self.x.p,
            y: self.y.p,
        }
    }
    fn step(&mut self, p: Point, dt: f64, acc: f64, still: bool) -> Result<Point, Reason> {
        if p.diff(self.pos()).len() > (3. * acc).clamp(3., 5.) + dt * 2. {
            return Err(JUMP);
        }
        if still {
            self.x.v = 0.;
            self.y.v = 0.;
        } else {
            let r = acc.max(0.5).powi(2);
            self.x.step(p.x, dt, r);
            self.y.step(p.y, dt, r);
        }
        Ok(self.pos())
    }
}

#[derive(Clone, Copy, Default)]
struct Fix {
    boot: u32,
    ms: u64,
    tow: u32,
    geo: Geo,
    acc: f64,
    speed: f64,
    course: Option<f64>,
    heading: Option<f64>,
    field: f64,
    calibrated: bool,
    pwm: [i16; 2],
}
pub(super) fn eligible(s: &Sample, age: u64) -> bool {
    Fix::read(s, age).is_ok()
}
impl Fix {
    fn read(s: &Sample, age: u64) -> Result<Self, Reason> {
        let g = &s.gps;
        let ms = g.update_ms.ok_or(GPS)?;
        let acc = g.horizontal_accuracy_m.ok_or(GPS)?;
        let geo = Geo {
            lat: g.lat_deg.ok_or(GPS)?,
            lon: g.lon_deg.ok_or(GPS)?,
        };
        let speed = g.speed_mps.ok_or(GPS)?;
        if !g.connected
            || !g.fix_valid
            || g.fix_type != Some(3)
            || g.satellites.unwrap_or(0) < 8
            || !(0.001..=2.5).contains(&acc)
            || geo.lat.abs() > 85.
            || geo.lon.abs() > 180.
            || s.rover_ms.saturating_add(age).saturating_sub(ms) >= GAP
            || speed < 0.
        {
            return Err(GPS);
        }
        let field = s
            .mag_raw
            .map_or(0., |[x, y, z]| f64::from(x).hypot(y.into()).hypot(z.into()));
        Ok(Self {
            boot: s.boot,
            ms,
            tow: g.itow_ms.ok_or(GPS)?,
            geo,
            acc,
            speed,
            course: g.course_deg,
            heading: s
                .magnetic_deg
                .filter(|_| s.mag_status == "ok" && field > 0.),
            field,
            calibrated: s.calibration == "xy",
            pwm: s.pwm,
        })
    }
    fn still(self) -> bool {
        self.pwm == [0, 0] && self.speed < 0.2
    }
}

fn median(mut a: Vec<f64>) -> f64 {
    a.sort_by(f64::total_cmp);
    a[a.len() / 2]
}
fn center(a: &[Fix]) -> Result<(Geo, f64), Reason> {
    let anchor = a[0].geo;
    let points: Vec<_> = a.iter().map(|f| anchor.local(f.geo)).collect();
    let midpoint = |slice: &[Point]| Point {
        x: median(slice.iter().map(|p| p.x).collect()),
        y: median(slice.iter().map(|p| p.y).collect()),
    };
    let window = (a.len() / 5).max(1);
    let drift = midpoint(&points[..window])
        .diff(midpoint(&points[a.len() - window..]))
        .len();
    if drift > 1.5 || median(a.iter().map(|f| f.speed).collect()) > 0.5 {
        return Err(STILL);
    }
    let mid = midpoint(&points);
    let mut sum = Point::default();
    let mut n = 0;
    for p in &points {
        if p.diff(mid).len() <= 2. {
            n += 1;
            sum = sum.along(*p, 1. / n as f64)
        }
    }
    if n * 10 < points.len() * 9 {
        return Err(STILL);
    }
    Ok((anchor.geo(sum), median(a.iter().map(|f| f.field).collect())))
}

#[derive(Default, Clone, Copy, Serialize)]
struct Guidance {
    target: Geo,
    error: f64,
    throttle: f32,
    steer: f32,
}
#[derive(Default)]
struct Run {
    live: bool,
    index: usize,
    best: f64,
    progress: u64,
    arrival: Option<u64>,
    turning: bool,
    turn_sign: f32,
    forward: Option<Point>,
    guide: Guidance,
}
impl Run {
    // Only advance through adjacent segments. Never snap to another pass through a crossing.
    fn target(&mut self, path: &[Point], pos: Point, ms: u64) -> Result<Point, Reason> {
        let foot = loop {
            let a = path[self.index];
            let b = path[self.index - 1];
            let foot = pos.project(a, b);
            if pos.diff(foot).len() > 5. {
                return Err("OFF_ROUTE");
            }
            if self.index > 1 && foot.diff(b).len() < 0.6 && pos.diff(b).len() < 1.8 {
                self.index -= 1;
                self.best = f64::INFINITY;
                continue;
            }
            break foot;
        };
        let remaining = pos.diff(path[self.index - 1]).len();
        if self.best - remaining >= 0.35 {
            self.best = remaining;
            self.progress = ms
        }
        if self.live && ms - self.progress >= 10000 {
            return Err("STUCK");
        }
        let mut from = foot;
        let mut left = 3.;
        for &to in path[..self.index].iter().rev() {
            let d = from.diff(to).len();
            if d >= left {
                return Ok(from.along(to, left / d));
            }
            left -= d;
            from = to;
        }
        Ok(from)
    }
}

#[derive(Default)]
pub(crate) struct Planner {
    enabled: bool,
    approved: bool,
    declination: Option<f64>,
    capture: Vec<Fix>,
    collecting: bool,
    home: Option<Geo>,
    field: f64,
    path: Vec<Point>,
    dirty: bool,
    published: usize,
    filter: Filter,
    latest: Option<Fix>,
    received: Option<Instant>,
    reason: Option<Reason>,
    run: Option<Run>,
    previewed: bool,
    press: Option<Instant>,
    blocked: bool,
}
impl Planner {
    pub(crate) fn configured(profile: super::calibration::Profile) -> Self {
        Self {
            enabled: env::var("OPENFPV_RTH").as_deref() == Ok("enabled"),
            declination: profile.declination,
            approved: profile.approved(),
            dirty: true,
            ..Self::default()
        }
    }
    pub(crate) fn collecting(&self) -> bool {
        self.collecting
    }
    pub(crate) fn live(&self) -> bool {
        self.run.as_ref().is_some_and(|r| r.live)
    }
    pub(crate) fn preview(&self) -> bool {
        self.run.as_ref().is_some_and(|r| !r.live)
    }
    pub(crate) fn set_home(&mut self) {
        *self = Self {
            enabled: self.enabled,
            approved: self.approved,
            declination: self.declination,
            collecting: true,
            dirty: true,
            ..Self::default()
        };
    }
    pub(crate) fn cancel(&mut self) {
        self.press = None;
        self.blocked = true;
        if self.live() {
            self.home = None;
            self.path.clear();
            self.dirty = true;
            self.previewed = false;
        }
        if self.run.take().is_some() || self.collecting {
            self.reason = Some("CANCEL")
        }
        self.collecting = false;
        self.capture.clear();
    }
    fn invalidate(&mut self, why: Reason) {
        self.cancel();
        self.reason = Some(why);
        self.home = None;
        self.path.clear();
        self.dirty = true;
        self.latest = None;
        self.previewed = false;
    }
    pub(crate) fn poll(&mut self, h: &History, now: Instant) -> Result<(), Reason> {
        if !self.collecting && self.home.is_none() {
            return Ok(());
        }
        let fix = h
            .current(now)
            .ok_or(GPS)
            .and_then(|(s, age)| Fix::read(&s, age));
        self.update(fix, now)
    }
    fn update(&mut self, fix: Result<Fix, Reason>, now: Instant) -> Result<(), Reason> {
        let result = fix.and_then(|f| self.observe(f, now));
        if let Err(why) = result {
            self.invalidate(why)
        }
        result
    }
    fn observe(&mut self, f: Fix, now: Instant) -> Result<(), Reason> {
        let mut dt = 0.;
        if let Some(prev) = self.latest {
            if f.boot != prev.boot
                || self
                    .received
                    .is_none_or(|t| now.duration_since(t) >= Duration::from_millis(GAP))
                || f.ms < prev.ms
                || f.ms - prev.ms >= GAP
            {
                return Err(LOST);
            }
            if f.ms == prev.ms {
                if self.run.is_some() {
                    self.heading(f)?;
                }
                if let Some(last) = &mut self.latest {
                    last.heading = f.heading;
                    last.field = f.field;
                    last.pwm = f.pwm;
                }
                if self.collecting && f.pwm != [0, 0] {
                    return Err(STILL);
                }
                return Ok(());
            }
            let delta = (604800000u64 + u64::from(f.tow) - u64::from(prev.tow)) % 604800000;
            if delta == 0 || delta >= GAP {
                return Err(LOST);
            }
            dt = (f.ms - prev.ms) as f64 / 1000.;
        }
        self.received = Some(now);
        self.latest = Some(f);
        if self.collecting {
            if f.pwm != [0, 0] {
                return Err(STILL);
            }
            self.capture.push(f);
            if f.ms - self.capture[0].ms >= 10000 {
                let (home, field) = center(&self.capture)?;
                self.home = Some(home);
                self.field = field;
                self.path.push(Point::default());
                self.dirty = true;
                self.capture.clear();
                self.collecting = false;
            }
            return Ok(());
        }
        let home = self.home.ok_or(HOME)?;
        let raw = home.local(f.geo);
        let pos = self
            .filter
            .step(raw, dt, f.acc, f.still() && !self.live())?;
        if self.run.is_some() {
            return self.guide(f, home, pos, raw);
        }
        if f.pwm != [0, 0] && self.path.last().is_some_and(|p| pos.diff(*p).len() >= 2.) {
            if self.path.len() >= MAX_POINTS {
                return Err("FULL");
            }
            self.path.push(pos);
            self.dirty = true;
            self.previewed = false;
        }
        Ok(())
    }
    fn heading(&self, f: Fix) -> Result<f64, Reason> {
        let h = f.heading.ok_or(MAG)?;
        if self.field <= 0. || !(0.7..=1.3).contains(&(f.field / self.field)) {
            return Err(MAG);
        }
        Ok((h + self.declination.unwrap_or_default()).rem_euclid(360.))
    }
    fn ready(&self, live: bool) -> Result<(), Reason> {
        let home = self.home.ok_or(HOME)?;
        let f = self.latest.ok_or(GPS)?;
        self.heading(f)?;
        if self.path.len() < 2 || self.filter.pos().len() < 8. || home.local(f.geo).len() < 8. {
            return Err("NEAR");
        }
        if !f.still() {
            return Err(STILL);
        }
        if live {
            if !self.approved || !f.calibrated || self.declination.is_none() {
                return Err("CAL");
            }
            if !self.enabled {
                return Err("LOCKED");
            }
            if !self.previewed {
                return Err("PREVIEW");
            }
        }
        Ok(())
    }
    pub(crate) fn start(&mut self, live: bool) -> Result<(), Reason> {
        self.ready(live)?;
        let f = self.latest.unwrap();
        self.run = Some(Run {
            live,
            index: self.path.len() - 1,
            best: f64::INFINITY,
            progress: f.ms,
            ..Run::default()
        });
        let home = self.home.unwrap();
        if let Err(e) = self.guide(f, home, self.filter.pos(), home.local(f.geo)) {
            self.invalidate(e);
            return Err(e);
        }
        self.reason = None;
        self.previewed = !live;
        Ok(())
    }
    fn guide(&mut self, f: Fix, home: Geo, pos: Point, raw: Point) -> Result<(), Reason> {
        let mut heading = self.heading(f)?;
        let r = self.run.as_mut().unwrap();
        if r.live && (!self.approved || !f.calibrated || self.declination.is_none()) {
            return Err(MAG);
        }
        if r.live && f.speed > 0.8 {
            return Err("SPEED");
        }
        if (r.index <= 2 && pos.len() <= 3. && raw.len() <= 3.) || r.arrival.is_some() {
            r.guide = Guidance {
                target: home,
                ..Guidance::default()
            };
            if pos.len() > 3.5 || raw.len() > 3.5 {
                return Err("DRIFT");
            }
            if f.still() {
                if f.ms - *r.arrival.get_or_insert(f.ms) >= 2000 {
                    return Err(END);
                }
            } else {
                r.arrival = Some(f.ms);
                if f.ms - r.progress >= 10000 {
                    return Err("STUCK");
                }
            }
            return Ok(());
        }
        let aim = r.target(&self.path, pos, f.ms)?;
        if let Some(start) = r.forward
            && pos.diff(start).len() >= 1.
            && f.speed >= 0.4
            && f.pwm.iter().all(|v| *v > 0)
            && let Some(course) = f.course
        {
            let delta = wrap(course - heading);
            if delta.abs() > 45. {
                return Err(MAG);
            }
            heading += 0.35 * delta;
        }
        let d = aim.diff(pos);
        let error = wrap(d.bearing() - heading);
        let turn = error.abs() > if r.turning { 15. } else { 45. };
        let mut g = Guidance {
            target: home.geo(aim),
            error,
            ..Guidance::default()
        };
        if d.len() < 0.25 {
            return Err("OFF_ROUTE");
        }
        // At a U-turn tiny compass changes can alternate between +179 and -179.
        if !r.turning || error.abs() < 155. {
            r.turn_sign = error.signum() as f32;
        }
        if turn != r.turning && r.live {
            r.turning = turn;
            r.forward = None;
        } else if turn {
            if f.speed < 0.2 {
                g.steer = 0.35 * r.turn_sign
            }
        } else if f.speed < 0.5 {
            r.forward.get_or_insert(pos);
            let curvature = 2. * error.to_radians().sin() / d.len().max(1.);
            g.throttle = (0.55 - 0.6 * f.speed) as f32;
            g.steer = (curvature * 0.5).clamp(-0.24, 0.24) as f32;
        }
        r.guide = g;
        Ok(())
    }
}

impl Planner {
    // Sample the hold on validated operator inputs. A delayed one-shot command cannot start a drive.
    pub(crate) fn input(
        &mut self,
        now: Instant,
        held: bool,
        neutral: bool,
    ) -> Result<Option<(f32, f32)>, Reason> {
        if !held {
            self.press = None;
            self.blocked = false
        }
        if self.live() && !neutral {
            return Err("CANCEL");
        }
        if held && !self.live() && !self.blocked {
            if !neutral || self.ready(true).is_err() {
                self.press = None;
                self.blocked = true;
            } else if now.duration_since(*self.press.get_or_insert(now)) >= Duration::from_secs(2) {
                self.press = None;
                self.blocked = true;
                self.start(true)?;
            }
        }
        Ok(self
            .run
            .as_ref()
            .filter(|r| r.live)
            .map(|r| (r.guide.throttle, r.guide.steer)))
    }
    pub(crate) fn status(&mut self, now: Instant) -> serde_json::Value {
        let pos = self.filter.pos();
        let mut j = serde_json::json!({
        "mode":if self.collecting{"capture"}else if self.live(){"live"}else if self.preview(){"preview"}else if self.home.is_some(){"record"}else{"idle"},
        "home":self.home,"distance":self.home.map(|_|pos.len()),"bearing":self.home.filter(|_|pos.len()>0.1).map(|_|Point::default().diff(pos).bearing()),
        "seconds":self.capture.first().zip(self.capture.last()).map(|(a,b)|(b.ms-a.ms)/1000),
        "reason":self.reason,"preview_error":self.ready(false).err(),"live_error":self.ready(true).err(),
        "enabled":self.enabled,"hold_ms":self.press.map(|p|now.duration_since(p).as_millis()),
        "guide":self.run.as_ref().map(|r|r.guide),"index":self.run.as_ref().map(|r|r.index)
        });
        if self.dirty {
            // The authenticated WebSocket is ordered. Send only new points to
            // keep control ticks bounded even on long tracks.
            let offset = self.published.min(self.path.len());
            j["offset"] = serde_json::json!(offset);
            j["path"] = serde_json::json!(
                self.path[offset..]
                    .iter()
                    .filter_map(|p| self.home.map(|h| h.geo(*p)))
                    .collect::<Vec<_>>()
            );
            self.published = self.path.len();
            self.dirty = false
        }
        j
    }
}

// Offline only. Output deliberately excludes locations, times and identifiers.
pub(crate) fn replay() -> anyhow::Result<()> {
    let mut planner = Planner::default();
    let mut history = History::configured();
    let mut raw_start = None;
    let mut stationary = Vec::new();
    let mut run: Vec<Point> = Vec::new();
    let mut anchor = Geo::default();
    let mut previous: Option<Fix> = None;
    let mut periods = Vec::new();
    let mut valid = 0;
    let mut total = 0;
    let mut longest = 0;
    let mut chain = 0;
    let mut failures = std::collections::BTreeMap::new();
    let mut first = None;
    let origin = Instant::now();
    let mut raw = Vec::new();
    let mut max_path = 0;
    for line in std::io::stdin().lock().lines() {
        let line = line?;
        let s: Sample = if let Some(json) = line.strip_prefix("NAV1 ") {
            let p: super::Packet = serde_json::from_str(json)?;
            let ms = p.ms;
            let now =
                origin + Duration::from_millis(ms.saturating_sub(*raw_start.get_or_insert(ms)));
            history.push(p, now);
            let Some((mut sample, _)) = history.current(now) else {
                continue;
            };
            sample.received_unix_ms = ms;
            sample
        } else {
            serde_json::from_str(&line)?
        };
        total += 1;
        let time = origin
            + Duration::from_millis(
                s.received_unix_ms
                    .saturating_sub(*first.get_or_insert(s.received_unix_ms)),
            );
        let fix = Fix::read(&s, 0);
        let continuous = previous
            .zip(fix.ok())
            .is_some_and(|(a, b)| a.boot == b.boot && b.ms > a.ms && b.ms - a.ms < GAP);
        if !continuous || !fix.is_ok_and(|f| f.pwm == [0, 0]) {
            if run.len() > stationary.len() {
                stationary = std::mem::take(&mut run);
            }
            run.clear();
        }
        if !continuous {
            chain = 0;
        }
        if let Ok(f) = fix {
            if continuous {
                periods.push((f.ms - previous.unwrap().ms) as f64);
            }
            if f.pwm == [0, 0] {
                if run.is_empty() {
                    anchor = f.geo;
                }
                run.push(anchor.local(f.geo));
            }
        }
        previous = fix.ok();
        if fix.is_ok() {
            valid += 1;
            chain += 1;
            longest = longest.max(chain)
        } else {
            chain = 0
        }
        if planner.home.is_none() && !planner.collecting {
            if !fix.is_ok_and(|f| f.pwm == [0, 0]) {
                continue;
            }
            planner.set_home();
        }
        if let Err(reason) = planner.update(fix, time) {
            *failures.entry(reason).or_insert(0usize) += 1;
            continue;
        }
        max_path = max_path.max(planner.path.len());
        if let Some(h) = planner.home
            && let Ok(f) = fix
            && f.still()
        {
            raw.push(h.local(f.geo).diff(planner.filter.pos()).len());
        }
    }
    if run.len() > stationary.len() {
        stationary = run
    }
    let spread = (!stationary.is_empty()).then(|| {
        let mid = Point {
            x: median(stationary.iter().map(|p| p.x).collect()),
            y: median(stationary.iter().map(|p| p.y).collect()),
        };
        let mut radii: Vec<_> = stationary.iter().map(|p| p.diff(mid).len()).collect();
        radii.sort_by(f64::total_cmp);
        radii[(radii.len() - 1) * 95 / 100]
    });
    println!(
        "{}",
        serde_json::json!({"longest_zero_pwm_samples":stationary.len(),"zero_pwm_radius_p95_m":spread,
        "median_hz":(!periods.is_empty()).then(||1000./median(periods)),
        "samples":total,"eligible":valid,"longest_eligible":longest,
 "max_path_points":max_path,"resets":failures,"stationary_samples":raw.len(),
 "median_stationary_residual_m":(!raw.is_empty()).then(||median(raw))})
    );
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    fn point(x: f64, y: f64) -> Point {
        Point { x, y }
    }
    fn sample(ms: u64, x: f64) -> Fix {
        Fix {
            ms,
            tow: ms as u32,
            geo: Geo::default().geo(point(x, 0.)),
            acc: 1.,
            heading: Some(270.),
            calibrated: true,
            field: 100.,
            ..Fix::default()
        }
    }
    fn outbound() -> (Planner, Instant) {
        let now = Instant::now();
        let mut p = Planner::default();
        p.set_home();
        for i in 0..=250 {
            let ms = i * 100;
            let mut f = sample(
                ms,
                if i < 100 {
                    (i % 5) as f64 / 10. - 0.2
                } else {
                    ((i - 100) as f64 * 0.1).min(14.)
                },
            );
            if (101..=240).contains(&i) {
                f.speed = 1.;
                f.pwm = [190, 190]
            }
            p.update(Ok(f), now + Duration::from_millis(ms)).unwrap();
        }
        assert!(p.home.is_some() && p.path.len() >= 7);
        (p, now + Duration::from_secs(25))
    }
    fn armed() -> (Planner, Instant) {
        let (mut p, t) = outbound();
        p.approved = true;
        p.enabled = true;
        p.declination = Some(0.);
        assert_eq!(p.start(true), Err("PREVIEW"));
        p.start(false).unwrap();
        assert!(p.preview() && !p.live());
        assert_eq!(p.input(t, true, true).unwrap(), None);
        p.cancel();
        p.input(t, false, true).unwrap();
        (p, t)
    }
    #[test]
    fn default_locked_and_hold_must_be_continuous() {
        let (mut p, t) = outbound();
        p.approved = true;
        p.declination = Some(0.);
        assert_eq!(p.start(true), Err("LOCKED"));
        p.declination = None;
        p.approved = true;
        p.enabled = true;
        assert_eq!(p.start(true), Err("CAL"));
        let (mut p, t2) = armed();
        assert!(t2 >= t);
        for i in 0..=40 {
            let now = t2 + Duration::from_millis(i * 100);
            p.update(Ok(sample(25000 + i * 100, 14.)), now).unwrap();
            let axes = p.input(now, i != 19, true).unwrap();
            assert_eq!(axes.is_some(), i == 40)
        }
        assert!(p.live());
        assert_eq!(p.input(t2, false, false), Err("CANCEL"));
        p.cancel();
        assert!(!p.live() && p.home.is_none());
    }
    #[test]
    fn sample_gates_and_logged_format() {
        let mut history = super::super::tests::history();
        let now = Instant::now();
        history.push(super::super::tests::packet(1), now);
        let (s, _) = history.current(now).unwrap();
        let encoded = serde_json::to_string(&s).unwrap();
        let mut s: Sample = serde_json::from_str(&encoded).unwrap();
        assert!(Fix::read(&s, 499).is_ok());
        assert!(Fix::read(&s, 500).is_err());
        s.gps.satellites = Some(7);
        assert!(Fix::read(&s, 0).is_err());
        s.gps.satellites = Some(8);
        s.gps.horizontal_accuracy_m = Some(2.51);
        assert!(Fix::read(&s, 0).is_err());
        s.gps.horizontal_accuracy_m = Some(2.5);
        assert!(Fix::read(&s, 0).is_ok());
        s.gps.fix_valid = false;
        assert!(Fix::read(&s, 0).is_err());
    }
    #[test]
    fn home_rejects_drift_and_tolerates_isolated_velocity_spikes() {
        let mut a: Vec<_> = (0..101).map(|i| sample(i * 100, 0.)).collect();
        for f in a.iter_mut().step_by(3) {
            f.speed = 1.5
        }
        assert!(center(&a).is_ok());
        for (i, f) in a.iter_mut().enumerate() {
            f.geo = Geo::default().geo(point(i as f64 * 0.03, 0.))
        }
        assert!(matches!(center(&a), Err(STILL)));
    }
    #[test]
    fn estimator_reduces_noise_and_rejects_spikes() {
        let mut f = Filter::default();
        for i in 0..100 {
            let x = if i % 2 == 0 { 0.8 } else { -0.8 };
            assert!(f.step(point(x, 0.), 0.1, 1., false).unwrap().len() < 0.55)
        }
        let last = f.pos();
        assert!(f.step(point(20., 0.), 0.1, 1., false).is_err());
        assert_eq!(f.step(point(1., 0.), 0.1, 1., true).unwrap().x, last.x);
        let mut a = Filter::default();
        let mut b = a;
        assert!(
            a.step(point(1., 0.), 0.1, 0.5, false).unwrap().x
                > b.step(point(1., 0.), 0.1, 2.5, false).unwrap().x
        );
    }
    #[test]
    fn aborts_on_gap_restart_repeated_epoch_magnet_jump_and_speed() {
        for i in 0..7 {
            let (mut p, t) = armed();
            p.start(true).unwrap();
            let mut f = sample(25100, 14.);
            match i {
                0 => f.ms += 400,
                1 => f.boot = 1,
                2 => f.tow = 25000,
                3 => f.field = 150.,
                4 => f.geo.lon = 0.1,
                5 => f.speed = 1.,
                _ => f.heading = None,
            }
            assert!(p.update(Ok(f), t + Duration::from_millis(100)).is_err());
            assert!(!p.live() && p.home.is_none());
            assert!(p.start(true).is_err())
        }
    }
    #[test]
    fn simulation_returns_and_does_not_restart() {
        let (mut p, t) = armed();
        p.start(true).unwrap();
        let mut x = 14.;
        for i in 1..400 {
            let driving = p.run.as_ref().unwrap().guide.throttle > 0.;
            let mut f = sample(25000 + i * 100, x);
            if driving {
                f.speed = 0.4;
                f.pwm = [185, 185];
                x -= 0.04
            }
            let now = t + Duration::from_millis(i * 100);
            if let Err(e) = p.update(Ok(f), now) {
                assert_eq!(e, END);
                assert!((2.6..=3.05).contains(&x));
                assert!(p.input(now, false, true).unwrap().is_none());
                return;
            }
        }
        panic!("did not arrive");
    }
    #[test]
    fn turn_stop_and_wrong_course() {
        let (mut p, _) = armed();
        p.latest.as_mut().unwrap().heading = Some(170.);
        p.start(true).unwrap();
        assert_eq!(p.run.as_ref().unwrap().guide.steer, 0.);
        let home = p.home.unwrap();
        let pos = p.filter.pos();
        let mut f = p.latest.unwrap();
        f.ms += 100;
        p.guide(f, home, pos, pos).unwrap();
        assert!(p.run.as_ref().unwrap().guide.steer > 0.);
        f.heading = Some(270.);
        for _ in 0..2 {
            f.ms += 100;
            p.guide(f, home, pos, pos).unwrap()
        }
        f.speed = 0.45;
        f.pwm = [180, 180];
        f.course = Some(90.);
        let next = point(pos.x - 1.2, 0.);
        assert_eq!(p.guide(f, home, next, next), Err(MAG));
    }
    #[test]
    fn crossing_corner_curve_and_stall() {
        let path = [
            point(0., 0.),
            point(2., 0.),
            point(4., 0.),
            point(4., 2.),
            point(3., 3.),
            point(2., 2.),
            point(2., 0.),
            point(2., -2.),
        ];
        let mut r = Run {
            index: 7,
            live: true,
            best: f64::INFINITY,
            ..Run::default()
        };
        let goal = r.target(&path, path[6], 0).unwrap();
        assert_eq!(r.index, 6);
        assert!(goal.y > 2.);
        for i in (2..6).rev() {
            r.target(&path, path[i], 1000).unwrap();
            assert_eq!(r.index, i)
        }
        assert!(matches!(r.target(&path, path[2], 11000), Err("STUCK")));
        assert!(matches!(
            r.target(&path, point(12., 20.), 12000),
            Err("OFF_ROUTE")
        ));
    }
}
