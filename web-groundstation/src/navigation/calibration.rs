// SPDX-License-Identifier: Apache-2.0
//! Private, operator-scoped XY calibration. No ARM or motion authority.
use super::{Compass, History, Sample};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    fs,
    io::Write,
    os::unix::fs::OpenOptionsExt,
    path::Path,
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use tokio::time::Instant;
type Error = &'static str;
const LIMIT: usize = 3000;
#[derive(Clone, Copy, Serialize, Deserialize, Default, Debug)]
pub(crate) struct Profile {
    compass: Compass,
    pub(crate) declination: Option<f64>,
    verified: bool,
    quality: Option<Quality>,
}
#[derive(Clone, Copy, Serialize, Deserialize, Debug)]
struct Quality {
    cv: f64,
    grade: Grade,
    samples: usize,
    timestamp_ms: u64,
}
#[derive(Clone, Copy, Serialize, Deserialize, Debug, PartialEq)]
enum Grade {
    Excellent,
    Good,
    Fair,
    Poor,
}
fn grade(cv: f64) -> Grade {
    if cv <= 0.05 {
        Grade::Excellent
    } else if cv <= 0.10 {
        Grade::Good
    } else if cv <= 0.15 {
        Grade::Fair
    } else {
        Grade::Poor
    }
}
impl Profile {
    pub(crate) fn approved(&self) -> bool {
        self.verified
            && self.quality.is_some_and(|q| q.cv <= 0.10)
            && self.compass.calibration.is_some()
    }
    fn valid(self) -> bool {
        self.compass.valid()
            && self.declination.is_none_or(|d| d.abs() <= 180.)
            && self.quality.is_none_or(|q| {
                self.compass.calibration.is_some()
                    && (50..=LIMIT).contains(&q.samples)
                    && (0.0..=0.10).contains(&q.cv)
                    && q.grade == grade(q.cv)
                    && q.timestamp_ms > 0
            })
    }
}
#[derive(Clone, Copy, Serialize, Deserialize, Default)]
pub(crate) struct Book {
    pub(crate) active: Profile,
    previous: Option<Profile>,
    #[serde(skip)]
    invalid: bool,
}
impl Book {
    pub(crate) fn open(dir: &Path) -> Self {
        match fs::read(dir.join("compass.json")) {
            Ok(bytes) => {
                if let Ok(b) = serde_json::from_slice::<Book>(&bytes)
                    && b.active.valid()
                    && b.previous.is_none_or(Profile::valid)
                {
                    return b;
                }
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                if let Some(compass) = Compass::load() {
                    let declination = std::env::var("OPENFPV_DECLINATION_DEG")
                        .ok()
                        .and_then(|v| v.parse().ok())
                        .filter(|v: &f64| v.abs() <= 180.);
                    return Self {
                        active: Profile {
                            compass,
                            declination,
                            ..Default::default()
                        },
                        ..Default::default()
                    };
                }
            }
            _ => {}
        }
        eprintln!("Invalid compass settings. Live RTH disabled.");
        Self {
            invalid: true,
            ..Default::default()
        }
    }
    pub(crate) fn persist(&self, dir: &Path) -> anyhow::Result<()> {
        anyhow::ensure!(self.active.valid() && self.previous.is_none_or(Profile::valid));
        fs::create_dir_all(dir)?;
        let temp = dir.join(format!(".compass-{:016x}", rand::random::<u64>()));
        let mut f = fs::OpenOptions::new()
            .create_new(true)
            .write(true)
            .mode(0o600)
            .open(&temp)?;
        let result = (|| -> anyhow::Result<()> {
            f.write_all(&serde_json::to_vec_pretty(self)?)?;
            f.sync_all()?;
            fs::rename(&temp, dir.join("compass.json"))?;
            Ok(())
        })();
        if result.is_err() {
            let _ = fs::remove_file(temp);
        }
        result
    }
}
impl History {
    pub(crate) fn apply(&mut self, book: Book) {
        self.book = book;
        self.compass = (!book.invalid).then_some(book.active.compass);
        if let Some((s, _)) = &mut self.latest {
            s.magnetic_deg = s.mag_raw.and_then(|v| self.compass.as_ref()?.heading(v));
            s.calibration = if book.invalid {
                "invalid"
            } else if book.active.compass.calibration.is_some() {
                "xy"
            } else {
                "raw"
            }
            .into();
        }
    }
    pub(crate) fn motor_activity(&mut self, now: Instant) {
        self.calibration_fault = self.calibration_fault.wrapping_add(1);
        self.last_moving = Some(now);
    }
    pub(crate) fn observation(&self, now: Instant) -> Observation {
        let current = self.current(now);
        Observation {
            gps: current
                .as_ref()
                .is_some_and(|(s, age)| super::rth::eligible(s, *age)),
            sample: current.map(|(s, _)| s),
            fault: self.calibration_fault,
            moving: self
                .last_moving
                .is_some_and(|t| now.duration_since(t) < Duration::from_millis(250)),
        }
    }
}
pub(crate) struct Observation {
    gps: bool,
    moving: bool,
    sample: Option<Sample>,
    fault: u64,
}
impl Observation {
    fn check(&self) -> Result<&Sample, Error> {
        let s = self.sample.as_ref().ok_or("sensor")?;
        if self.moving || s.pwm != [0, 0] {
            return Err("moving");
        }
        if s.mag_status != "ok" || s.mag_raw.is_none() || s.mag_ms.is_none() {
            return Err("sensor");
        }
        Ok(s)
    }
}
#[derive(Serialize, Default)]
struct Fit {
    bins: [usize; 12],
    samples: usize,
    calibration: Option<[f64; 4]>,
    cv: Option<f64>,
    grade: Option<Grade>,
    complete: bool,
    direction: Option<usize>,
    rotation: i8,
}
type XY = [f64; 2];
fn sector([x, y]: XY) -> usize {
    ((-y).atan2(x).to_degrees() + 375.)
        .rem_euclid(360.)
        .div_euclid(30.) as usize
}
fn bounds(data: &[XY], axis: usize) -> (f64, f64) {
    let mut values: Vec<_> = data.iter().map(|p| p[axis]).collect();
    values.sort_by(f64::total_cmp);
    let trim = data.len() / 50;
    let (lo, hi) = (values[trim], values[values.len() - 1 - trim]);
    ((hi + lo) / 2., (hi - lo) / 2.)
}
fn fit(data: &[XY]) -> Fit {
    let mut f = Fit {
        samples: data.len(),
        ..Default::default()
    };
    if data.len() < 3 {
        return f;
    }
    // Trim the tails before estimating the ellipse, then discard isolated radial spikes.
    let (bx, rx) = bounds(data, 0);
    let (by, ry) = bounds(data, 1);
    if rx.min(ry) < 1. {
        return f;
    }
    let retained: Vec<_> = data
        .iter()
        .copied()
        .filter(|[x, y]| ((x - bx) / rx).hypot((y - by) / ry) <= 1.8)
        .collect();
    if retained.len() < 3 {
        return f;
    }
    let (bx, rx) = bounds(&retained, 0);
    let (by, ry) = bounds(&retained, 1);
    if rx.min(ry) < 1. || !(0.001..=1000.).contains(&(rx / ry)) {
        return f;
    }
    f.samples = retained.len();
    let mut sum = 0.;
    let mut sq = 0.;
    if let (Some(first), Some(last)) = (retained.iter().rev().nth(4), retained.last()) {
        let angle = |p: &XY| (-(p[1] - by) / ry).atan2((p[0] - bx) / rx).to_degrees();
        let delta = (angle(last) - angle(first) + 180.).rem_euclid(360.) - 180.;
        if delta.abs() > 2. {
            f.rotation = delta.signum() as i8;
        }
    }
    for [x, y] in retained {
        let p = [(x - bx) / rx, (y - by) / ry];
        let radius = p[0].hypot(p[1]);
        let bin = sector(p);
        f.bins[bin] += 1;
        f.direction = Some(bin);
        sum += radius;
        sq += radius * radius;
    }
    f.calibration = Some([bx, by, 1., rx / ry]);
    f.complete = f.samples >= 50 && f.bins.iter().all(|n| *n >= 3);
    if f.complete && sum > 0. {
        let cv = (sq * f.samples as f64 / (sum * sum) - 1.).max(0.).sqrt();
        f.cv = Some(cv);
        f.grade = Some(grade(cv));
    }
    f
}
#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "snake_case", deny_unknown_fields)]
pub(crate) enum Action {
    Start,
    Cancel,
    Finish,
    Reset,
    Restore,
    Save {
        candidate: bool,
        yaw_deg: f64,
        invert_y: bool,
        declination: Option<f64>,
        verified: bool,
    },
}
struct Rotation {
    start: Instant,
    boot: u32,
    fault: u64,
    last: u64,
    points: Vec<XY>,
    review: Option<Fit>,
}
#[derive(Default)]
pub(crate) struct Session {
    rotation: Option<Rotation>,
    pub(crate) notice: Option<Error>,
}
impl Session {
    pub(crate) fn busy(&self) -> bool {
        self.rotation.is_some()
    }
    pub(crate) fn cancel(&mut self) {
        self.rotation = None;
        self.notice = None
    }
    pub(crate) fn poll(&mut self, ob: &Observation, now: Instant) {
        if let Some(r) = &mut self.rotation {
            let err = match ob.check() {
                Err(e) => Some(e),
                Ok(s) if s.boot != r.boot || ob.fault != r.fault => Some("interrupted"),
                Ok(_) if now.duration_since(r.start) >= Duration::from_secs(120) => Some("timeout"),
                Ok(s) => {
                    let ms = s.mag_ms.unwrap();
                    if ms > r.last && r.review.is_none() && r.points.len() < LIMIT {
                        let [x, y, _] = s.mag_raw.unwrap();
                        r.points.push([x.into(), y.into()]);
                        r.last = ms;
                    }
                    None
                }
            };
            if let Some(e) = err {
                self.cancel();
                self.notice = Some(e)
            }
        }
    }
    pub(crate) fn request(
        &mut self,
        action: Action,
        book: Book,
        ob: &Observation,
        now: Instant,
    ) -> Result<Option<Book>, Error> {
        let busy = self.busy();
        self.poll(ob, now);
        if busy && !self.busy() {
            return Err(self.notice.unwrap_or("interrupted"));
        }
        self.notice = None;
        let mut profile = book.active;
        match action {
            Action::Start => {
                let s = ob.check()?;
                self.rotation = Some(Rotation {
                    start: now,
                    boot: s.boot,
                    fault: ob.fault,
                    last: s.mag_ms.unwrap(),
                    points: Vec::new(),
                    review: None,
                });
                return Ok(None);
            }
            Action::Cancel => {
                self.cancel();
                return Ok(None);
            }
            Action::Finish => {
                let r = self.rotation.as_mut().ok_or("invalid")?;
                let f = fit(&r.points);
                if !f.complete {
                    return Err("incomplete");
                }
                r.review = Some(f);
                return Ok(None);
            }
            Action::Restore if !busy => profile = book.previous.ok_or("invalid")?,
            Action::Reset if !busy => profile = Profile::default(),
            Action::Save {
                candidate,
                yaw_deg,
                invert_y,
                declination,
                verified,
            } => {
                if candidate != busy {
                    return Err("invalid");
                }
                if yaw_deg.abs() > 180.
                    || declination.is_some_and(|d| {
                        d.abs() > 180. || (d * 10. - (d * 10.).round()).abs() > 1e-6
                    })
                {
                    return Err("invalid");
                }
                if let Some(r) = &self.rotation {
                    let f = r.review.as_ref().ok_or("incomplete")?;
                    let cv = f.cv.filter(|v| *v <= 0.10).ok_or("poor")?;
                    profile.compass.calibration = f.calibration;
                    profile.quality = Some(Quality {
                        cv,
                        grade: grade(cv),
                        samples: f.samples,
                        timestamp_ms: SystemTime::now()
                            .duration_since(UNIX_EPOCH)
                            .unwrap_or_default()
                            .as_millis() as u64,
                    });
                }
                profile.compass.yaw_deg = yaw_deg;
                profile.compass.invert_y = invert_y;
                profile.declination = declination;
                if verified
                    && (!profile.verified
                        || busy
                        || yaw_deg != book.active.compass.yaw_deg
                        || invert_y != book.active.compass.invert_y)
                {
                    let s = ob.check()?;
                    if s.mag_raw.and_then(|v| profile.compass.heading(v)).is_none() {
                        return Err("sensor");
                    }
                }
                profile.verified = verified;
            }
            _ => return Err("invalid"),
        }
        if !profile.valid() {
            return Err("invalid");
        }
        Ok(Some(Book {
            active: profile,
            previous: (!book.invalid).then_some(book.active),
            invalid: false,
        }))
    }
    pub(crate) fn status(&self, book: Book, ob: &Observation, now: Instant) -> Value {
        let s = ob.sample.as_ref();
        let r = self.rotation.as_ref();
        let live = r.filter(|r| r.review.is_none()).map(|r| fit(&r.points));
        let result = live.as_ref().or_else(|| r.and_then(|r| r.review.as_ref()));
        json!({
            "profile":book.active, "restore":book.previous.is_some(),
            "notice":self.notice.or(book.invalid.then_some("invalid")),
            "phase":if live.is_some(){"rotate"}else if r.is_some(){"review"}else{"idle"},
            "fit":result,
            "seconds":r.map(|r|120u64.saturating_sub(now.duration_since(r.start).as_secs())),
            "raw":s.and_then(|s|s.mag_raw), "ready":ob.check().is_ok(),
            "gps":ob.gps, "mag":s.is_some_and(|s|s.magnetic_deg.is_some())
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::navigation::tests::packet;
    fn sweep(n: usize) -> Vec<XY> {
        (0..n)
            .map(|i| {
                let t = std::f64::consts::TAU * i as f64 / 120.;
                [10. + 400. * t.cos(), 20. - 200. * t.sin()]
            })
            .collect()
    }
    #[test]
    fn ellipse_spikes_and_missing_sectors() {
        let mut points = sweep(120);
        assert!(!fit(&points[..60]).complete);
        assert!(!fit(&points[..49]).complete);
        assert!(!fit(&[[0., 10.]; 100]).complete);
        points.push([25000., -31000.]);
        let f = fit(&points);
        assert_eq!(f.samples, 120);
        assert!(f.complete);
        assert_eq!(f.grade, Some(Grade::Excellent));
        for (v, expected) in f.calibration.unwrap().into_iter().zip([10., 20., 1., 2.]) {
            assert!((v - expected).abs() < 0.01)
        }
        points.truncate(120);
        for xy in points.iter_mut().step_by(2) {
            xy[0] *= 0.55;
            xy[1] *= 0.55;
        }
        assert_eq!(fit(&points).grade, Some(Grade::Poor));
        assert_eq!(grade(0.05), Grade::Excellent);
        assert_eq!(grade(0.1), Grade::Good);
        assert_eq!(grade(0.15), Grade::Fair);
    }
    fn initial() -> (History, Session, Instant) {
        let mut h = History::default();
        let t = Instant::now();
        let mut p = packet(1);
        p.pvt = None;
        p.pwm = [0, 0];
        h.push(p, t);
        let mut session = Session::default();
        session
            .request(Action::Start, h.book, &h.observation(t), t)
            .unwrap();
        (h, session, t)
    }
    #[test]
    fn faults_and_duplicate_observations() {
        for kind in 0..6 {
            let (mut h, mut session, t) = initial();
            let mut p = packet(2);
            p.pwm = [0, 0];
            p.pvt = None;
            let mut at = t + Duration::from_millis(100);
            match kind {
                0 => p.pwm = [0, -1],
                1 => p.boot += 1,
                2 => p.mag = "overflow".into(),
                3 => at = t + Duration::from_millis(250),
                4 => at = t + Duration::from_secs(120),
                _ => p.mag_ms = 1100,
            }
            h.push(p, at);
            let ob = h.observation(at);
            session.poll(&ob, at);
            if kind == 5 {
                assert_eq!(session.rotation.as_ref().unwrap().points.len(), 0);
                session.poll(
                    &h.observation(at + Duration::from_millis(250)),
                    at + Duration::from_millis(250),
                );
            }
            assert!(!session.busy());
            assert!(session.notice.is_some());
        }
    }
    fn save() -> Action {
        Action::Save {
            candidate: true,
            yaw_deg: 90.,
            invert_y: true,
            declination: Some(-7.5),
            verified: true,
        }
    }
    #[test]
    fn only_approved_server_results_can_be_committed() {
        let (h, mut session, t) = initial();
        let ob = h.observation(t);
        assert!(session.request(save(), h.book, &ob, t).is_err());
        let r = session.rotation.as_mut().unwrap();
        r.points = sweep(120);
        for xy in r.points.iter_mut().step_by(2) {
            xy[0] *= 0.55;
            xy[1] *= 0.55;
        }
        session.request(Action::Finish, h.book, &ob, t).unwrap();
        assert!(matches!(
            session.request(save(), h.book, &ob, t),
            Err("poor")
        ));
        session.cancel();
        assert!(session.request(save(), h.book, &ob, t).is_err());
        assert!(serde_json::from_str::<Action>(r#"{"action":"save","candidate":false,"yaw_deg":0,"invert_y":false,"verified":true,"quality":{}}"#).is_err());
    }
    #[test]
    fn saved_profile_reloads_restores_and_survives_bad_write() {
        let (h, mut session, t) = initial();
        let ob = h.observation(t);
        session.rotation.as_mut().unwrap().points = sweep(120);
        session.request(Action::Finish, h.book, &ob, t).unwrap();
        let book = session.request(save(), h.book, &ob, t).unwrap().unwrap();
        session.cancel();
        let dir = std::env::temp_dir().join(format!("openfpv-cal-{:016x}", rand::random::<u64>()));
        book.persist(&dir).unwrap();
        let reopened = Book::open(&dir);
        assert!(reopened.active.approved());
        assert_eq!(reopened.active.declination, Some(-7.5));
        let reset = session
            .request(Action::Reset, reopened, &ob, t)
            .unwrap()
            .unwrap();
        assert!(!reset.active.approved());
        assert!(reset.persist(&dir.join("compass.json")).is_err());
        assert!(Book::open(&dir).active.approved());
        reset.persist(&dir).unwrap();
        let recovered = session
            .request(Action::Restore, Book::open(&dir), &ob, t)
            .unwrap()
            .unwrap();
        assert!(recovered.active.approved());
        let bytes = fs::read_to_string(dir.join("compass.json")).unwrap();
        assert!(!bytes.contains("mag_raw") && !bytes.contains("lat_deg"));
        fs::write(dir.join("compass.json"), "broken").unwrap();
        assert!(Book::open(&dir).invalid);
        fs::remove_dir_all(dir).unwrap();
    }
}
