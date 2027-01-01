use super::*;
use serde::Deserialize;
use std::{fs, io::Write, os::unix::fs::OpenOptionsExt};

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Failsafe {
    pub video_stop_ms: u64,
    pub hold_ack_ms: u64,
    #[serde(default)]
    pub hold_enabled: bool,
    pub auto_rearm: bool,
    pub resume_percent: u8,
}

impl Default for Failsafe {
    fn default() -> Self {
        Self {
            video_stop_ms: 5000,
            hold_ack_ms: 3000,
            hold_enabled: false,
            auto_rearm: false,
            resume_percent: 15,
        }
    }
}

impl Failsafe {
    pub fn normalized(mut self) -> Self {
        self.auto_rearm &= self.hold_enabled;
        self
    }

    pub fn valid(&self) -> bool {
        (500..=5000).contains(&self.video_stop_ms)
            && (400..=3000).contains(&self.hold_ack_ms)
            && (10..=50).contains(&self.resume_percent)
    }
    pub fn video_stop(self) -> Duration {
        Duration::from_millis(self.video_stop_ms)
    }
}

pub struct Settings {
    pub(crate) directory: PathBuf,
    pub current: Mutex<Failsafe>,
}

impl Settings {
    pub fn load() -> Result<Self> {
        let directory = env::var_os("OPENFPV_STATE_DIR")
            .or_else(|| env::var_os("STATE_DIRECTORY"))
            .map(PathBuf::from)
            .or_else(|| {
                env::var_os("HOME")
                    .map(|p| PathBuf::from(p).join(".local/state/openfpv-groundstation"))
            })
            .context("set OPENFPV_STATE_DIR for persistent station settings")?;
        Self::open(directory)
    }

    fn open(directory: PathBuf) -> Result<Self> {
        let config = match fs::read(directory.join("failsafe.json")) {
            Ok(bytes) => serde_json::from_slice::<Failsafe>(&bytes)
                .context("invalid failsafe.json")?
                .normalized(),
            Err(e) if e.kind() == io::ErrorKind::NotFound => Failsafe::default(),
            Err(e) => return Err(e.into()),
        };
        if !config.valid() {
            bail!("invalid failsafe settings")
        }
        Ok(Self {
            directory,
            current: Mutex::new(config),
        })
    }

    // Called only by the single idle operator, outside the control loop's runtime thread.
    pub fn save(&self, config: Failsafe) -> Result<()> {
        let config = config.normalized();
        if !config.valid() {
            bail!("invalid failsafe settings")
        }
        fs::create_dir_all(&self.directory)?;
        let temp = self
            .directory
            .join(format!(".failsafe-{:016x}", rand::random::<u64>()));
        let mut file = fs::OpenOptions::new()
            .create_new(true)
            .write(true)
            .mode(0o600)
            .open(&temp)?;
        let result = (|| -> Result<()> {
            file.write_all(&serde_json::to_vec_pretty(&config)?)?;
            file.sync_all()?;
            fs::rename(&temp, self.directory.join("failsafe.json"))?;
            *self.current.lock().unwrap() = config;
            Ok(())
        })();
        if result.is_err() {
            let _ = fs::remove_file(temp);
        }
        result
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn legacy_auto_rearm_does_not_opt_into_hold() {
        let legacy: Failsafe = serde_json::from_str(
            r#"{"video_stop_ms":5000,"hold_ack_ms":3000,"resume_percent":15,"auto_rearm":true}"#,
        )
        .unwrap();
        assert_eq!(legacy.normalized(), Failsafe::default());
        let explicit = Failsafe {
            hold_enabled: true,
            auto_rearm: true,
            ..legacy
        };
        assert_eq!(explicit.normalized(), explicit);
    }

    #[test]
    fn validate_and_reload() {
        let dir = env::temp_dir().join(format!("rover-settings-{:016x}", rand::random::<u64>()));
        let store = Settings::open(dir.clone()).unwrap();
        assert_eq!(*store.current.lock().unwrap(), Failsafe::default());
        let config = Failsafe {
            video_stop_ms: 500,
            hold_ack_ms: 400,
            hold_enabled: false,
            auto_rearm: false,
            resume_percent: 50,
        };
        store.save(config).unwrap();
        for bad in [
            Failsafe {
                video_stop_ms: 499,
                ..config
            },
            Failsafe {
                video_stop_ms: 5001,
                ..config
            },
            Failsafe {
                hold_ack_ms: 399,
                ..config
            },
            Failsafe {
                hold_ack_ms: 3001,
                ..config
            },
            Failsafe {
                resume_percent: 9,
                ..config
            },
            Failsafe {
                resume_percent: 51,
                ..config
            },
        ] {
            assert!(store.save(bad).is_err());
        }
        assert_eq!(
            *Settings::open(dir.clone()).unwrap().current.lock().unwrap(),
            config
        );
        fs::remove_dir_all(dir).unwrap();
    }
}
