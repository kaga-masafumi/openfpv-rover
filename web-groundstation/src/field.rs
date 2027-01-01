// Optional local kiosk login. Linux verifies the caller's UID on the Unix socket.
use super::*;
use std::{
    fs,
    io::Write,
    os::unix::fs::{OpenOptionsExt, PermissionsExt},
    path::Path,
};
use subtle::ConstantTimeEq;
use tokio::net::UnixListener;

#[derive(Default)]
pub struct Tickets {
    pending: Mutex<Option<(String, Instant)>>,
    browser: Mutex<BrowserSession>,
}

#[derive(Default)]
struct BrowserSession {
    key: Option<String>,
    store: Option<PathBuf>,
}

impl Tickets {
    pub fn resume(&self, supplied: &str) -> bool {
        self.browser
            .lock()
            .unwrap()
            .key
            .as_ref()
            .is_some_and(|key| bool::from(key.as_bytes().ct_eq(supplied.as_bytes())))
    }

    pub fn issue(&self) -> String {
        let key = format!("{:032x}", rand::random::<u128>());
        let mut browser = self.browser.lock().unwrap();
        if let Some(path) = &browser.store
            && let Err(error) = save_browser_key(path, &key)
        {
            eprintln!("Could not persist kiosk session: {error}");
        }
        browser.key = Some(key.clone());
        key
    }

    pub fn consume(&self, supplied: &str) -> bool {
        let mut pending = self.pending.lock().unwrap();
        if pending.as_ref().is_some_and(|(key, issued)| {
            issued.elapsed() < Duration::from_secs(60)
                && bool::from(key.as_bytes().ct_eq(supplied.as_bytes()))
        }) {
            pending.take();
            return true;
        }
        false
    }

    fn restore_browser(&self, directory: &Path, uid: u32) {
        let path = directory.join(format!("field-browser-{uid}"));
        let key = fs::read_to_string(&path)
            .ok()
            .filter(|value| value.len() == 32 && value.bytes().all(|c| c.is_ascii_hexdigit()));
        *self.browser.lock().unwrap() = BrowserSession {
            key,
            store: Some(path),
        };
    }

    pub fn start(self: &Arc<Self>, directory: &Path) -> Result<()> {
        let Some(uid) = env::var_os("OPENFPV_FIELD_UID") else {
            return Ok(());
        };
        let uid = uid.to_str().context("invalid field UID")?.parse::<u32>()?;
        if uid == 0 {
            bail!("field account must be unprivileged");
        }
        self.restore_browser(directory, uid);
        let path = "/run/openfpv-field/login.sock";
        match std::fs::remove_file(path) {
            Ok(()) => (),
            Err(e) if e.kind() == io::ErrorKind::NotFound => (),
            Err(e) => return Err(e.into()),
        }
        let listener = UnixListener::bind(path)?;
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o666))?;
        let tickets = self.clone();
        tokio::spawn(async move {
            loop {
                let Ok((client, _)) = listener.accept().await else {
                    tokio::time::sleep(Duration::from_millis(200)).await;
                    continue;
                };
                if !client.peer_cred().is_ok_and(|peer| peer.uid() == uid) {
                    continue;
                }
                let key = format!("{:032x}", rand::random::<u128>());
                *tickets.pending.lock().unwrap() = Some((key.clone(), Instant::now()));
                if client.writable().await.is_ok() {
                    let _ = client.try_write(key.as_bytes());
                }
            }
        });
        Ok(())
    }
}

fn save_browser_key(path: &Path, key: &str) -> io::Result<()> {
    let parent = path.parent().ok_or(io::ErrorKind::InvalidInput)?;
    fs::create_dir_all(parent)?;
    let temporary = parent.join(format!(".field-browser-{:032x}", rand::random::<u128>()));
    let result = (|| {
        let mut file = fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(&temporary)?;
        file.write_all(key.as_bytes())?;
        file.sync_all()?;
        fs::rename(&temporary, path)
    })();
    if result.is_err() {
        let _ = fs::remove_file(&temporary);
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn kiosk_key_survives_restart_but_not_uid_change_or_reissue() {
        let path = env::temp_dir().join(format!(
            "openfpv-field-test-{:032x}",
            rand::random::<u128>()
        ));
        let before = Tickets::default();
        before.restore_browser(&path, 1001);
        let key = before.issue();
        let after = Tickets::default();
        after.restore_browser(&path, 1001);
        assert!(after.resume(&key));
        after.restore_browser(&path, 1002);
        assert!(!after.resume(&key));
        after.restore_browser(&path, 1001);
        let new_key = after.issue();
        assert!(!after.resume(&key));
        assert!(after.resume(&new_key));
        fs::remove_dir_all(path).unwrap();
    }
}
