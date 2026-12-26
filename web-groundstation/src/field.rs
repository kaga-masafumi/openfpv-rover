// Optional local kiosk login. Linux verifies the caller's UID on the Unix socket.
use super::*;
use std::os::unix::fs::PermissionsExt;
use subtle::ConstantTimeEq;
use tokio::net::UnixListener;

#[derive(Default)]
pub struct Tickets {
    pending: Mutex<Option<(String, Instant)>>,
    browser: Mutex<Option<String>>,
}

impl Tickets {
    pub fn resume(&self, supplied: &str) -> bool {
        self.browser
            .lock()
            .unwrap()
            .as_ref()
            .is_some_and(|key| bool::from(key.as_bytes().ct_eq(supplied.as_bytes())))
    }

    pub fn issue(&self) -> String {
        let key = format!("{:032x}", rand::random::<u128>());
        *self.browser.lock().unwrap() = Some(key.clone());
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

    pub fn start(self: &Arc<Self>) -> Result<()> {
        let Some(uid) = env::var_os("OPENFPV_FIELD_UID") else {
            return Ok(());
        };
        let uid = uid.to_str().context("invalid field UID")?.parse::<u32>()?;
        if uid == 0 {
            bail!("field account must be unprivileged");
        }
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
