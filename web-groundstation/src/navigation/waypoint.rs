use serde::{Deserialize, Serialize};

pub const ARRIVAL_M: f64 = 3.0;
pub const MAX_START_M: f64 = 15.0;
pub const MAX_STEPS: u8 = 20;

#[derive(Clone, Copy, Deserialize, PartialEq, Debug)]
pub struct Goal {
    pub lat: f64,
    pub lon: f64,
}
impl Goal {
    pub fn valid(self) -> bool {
        self.lat.abs() <= 85.0 && self.lon.abs() <= 180.0
    }
}

#[derive(Clone, Copy, Serialize)]
pub struct Fix {
    pub lat: f64,
    pub lon: f64,
    pub heading_deg: f64,
    pub horizontal_accuracy_m: f64,
    pub fix_age_ms: u64,
    #[serde(skip)]
    pub epoch: (u32, u32),
}

#[derive(Clone, Copy, Debug, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Guidance {
    Forward,
    Left,
    Right,
    WithinRadius,
}

#[derive(Clone, Copy, Serialize)]
pub struct Plan {
    pub distance_m: f64,
    pub bearing_deg: f64,
    pub heading_error_deg: f64,
    pub guidance: Guidance,
}

pub fn plan(fix: Fix, goal: Goal) -> Plan {
    let (lat, target) = (fix.lat.to_radians(), goal.lat.to_radians());
    let dl = (goal.lon - fix.lon).to_radians();
    let h =
        ((target - lat) / 2.0).sin().powi(2) + lat.cos() * target.cos() * (dl / 2.0).sin().powi(2);
    let distance_m = 12_742_000.0 * h.clamp(0.0, 1.0).sqrt().asin();
    let bearing_deg = (dl.sin() * target.cos())
        .atan2(lat.cos() * target.sin() - lat.sin() * target.cos() * dl.cos())
        .to_degrees()
        .rem_euclid(360.0);
    let heading_error_deg = (bearing_deg - fix.heading_deg + 180.0).rem_euclid(360.0) - 180.0;
    let guidance = if distance_m <= ARRIVAL_M {
        Guidance::WithinRadius
    } else if heading_error_deg > 15.0 {
        Guidance::Right
    } else if heading_error_deg < -15.0 {
        Guidance::Left
    } else {
        Guidance::Forward
    };
    Plan {
        distance_m,
        bearing_deg,
        heading_error_deg,
        guidance,
    }
}

#[derive(Default)]
pub struct Arrival {
    epoch: Option<(u32, u32)>,
    count: u8,
}
impl Arrival {
    pub fn observe(&mut self, fix: Fix, plan: Plan) -> u8 {
        if self.epoch.is_some_and(|(boot, _)| boot != fix.epoch.0)
            || plan.guidance != Guidance::WithinRadius
        {
            self.count = 0;
        }
        if self.epoch != Some(fix.epoch) && plan.guidance == Guidance::WithinRadius {
            self.count = (self.count + 1).min(3);
        }
        self.epoch = Some(fix.epoch);
        self.count
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fix(heading_deg: f64) -> Fix {
        Fix {
            lat: 0.0,
            lon: 0.0,
            heading_deg,
            horizontal_accuracy_m: 1.0,
            fix_age_ms: 0,
            epoch: (1, 0),
        }
    }

    #[test]
    fn guidance_turns_then_advances_and_wraps_heading() {
        let goal = Goal {
            lat: 0.0,
            lon: 0.00008,
        };
        let ahead = plan(fix(90.), goal);
        assert!((ahead.distance_m - 8.90).abs() < 0.05);
        assert_eq!(ahead.guidance, Guidance::Forward);
        assert_eq!(plan(fix(0.), goal).guidance, Guidance::Right);
        assert_eq!(plan(fix(180.), goal).guidance, Guidance::Left);
        let north = Goal {
            lat: 0.00008,
            lon: 0.0,
        };
        assert_eq!(plan(fix(355.), north).guidance, Guidance::Forward);
        assert!(
            !Goal {
                lat: f64::NAN,
                lon: 0.0
            }
            .valid()
        );
    }

    #[test]
    fn repeated_fix_is_one_observation_and_exit_resets() {
        let goal = Goal { lat: 0., lon: 0. };
        let mut fix = fix(0.);
        let mut arrival = Arrival::default();
        assert_eq!(arrival.observe(fix, plan(fix, goal)), 1);
        assert_eq!(arrival.observe(fix, plan(fix, goal)), 1);
        fix.epoch.1 += 1;
        assert_eq!(arrival.observe(fix, plan(fix, goal)), 2);
        fix.lat = 0.001;
        assert_eq!(arrival.observe(fix, plan(fix, goal)), 0);
        fix.lat = 0.;
        fix.epoch.1 += 1;
        assert_eq!(arrival.observe(fix, plan(fix, goal)), 1);
        fix.epoch.1 += 1;
        assert_eq!(arrival.observe(fix, plan(fix, goal)), 2);
        fix.epoch.1 += 1;
        assert_eq!(arrival.observe(fix, plan(fix, goal)), 3);
    }
}
