use std::{collections::HashMap, net::SocketAddr, time::Duration};

use bytes::Bytes;
use tokio::time::Instant;

pub const MAX_JPEG: usize = 512 * 1400;
pub const VIDEO_AGE: Duration = Duration::from_millis(500);

#[derive(Clone)]
pub struct Frame {
    pub id: u64,
    pub jpeg: Bytes,
    pub received: Instant,
}

struct Partial {
    created: Instant,
    parts: Vec<Option<Bytes>>,
    missing: usize,
}

#[derive(Default)]
pub struct Reassembly {
    partial: HashMap<(SocketAddr, u16), Partial>,
    last: Option<(SocketAddr, u16, Instant)>,
}

fn newer(id: u16, previous: u16) -> bool {
    matches!(id.wrapping_sub(previous), 1..=0x7fff)
}

impl Reassembly {
    pub fn push(&mut self, packet: &[u8], source: SocketAddr, now: Instant) -> Option<Bytes> {
        let header: &[u8; 16] = packet.get(..16)?.try_into().ok()?;
        let read = |offset| u16::from_le_bytes([header[offset], header[offset + 1]]);
        let id = read(0);
        let index = usize::from(read(2));
        let count = usize::from(read(4));
        let size = usize::from(read(6));
        if index >= count
            || count > 512
            || !(1..=1400).contains(&size)
            || packet.len() != 16 + size
            || (index + 1 < count && size != 1400)
            || header[8..].iter().any(|&byte| byte != 0)
        {
            return None;
        }
        if let Some((peer, previous, completed)) = self.last {
            if now.duration_since(completed) >= VIDEO_AGE {
                self.last = None;
            } else if source != peer || !newer(id, previous) {
                return None;
            }
        }
        self.partial
            .retain(|_, frame| now.duration_since(frame.created) < VIDEO_AGE);
        let key = (source, id);
        if self.partial.len() == 8
            && !self.partial.contains_key(&key)
            && let Some((&oldest, _)) = self.partial.iter().min_by_key(|(_, frame)| frame.created)
        {
            self.partial.remove(&oldest);
        }
        let frame = self.partial.entry(key).or_insert_with(|| Partial {
            created: now,
            parts: vec![None; count],
            missing: count,
        });
        if frame.parts.len() != count || frame.parts[index].is_some() {
            return None;
        }
        frame.parts[index] = Some(Bytes::copy_from_slice(&packet[16..]));
        frame.missing -= 1;
        if frame.missing != 0 {
            return None;
        }
        let frame = self.partial.remove(&key)?;
        let mut jpeg = Vec::with_capacity(count * 1400);
        for chunk in frame.parts {
            jpeg.extend_from_slice(&chunk?);
        }
        if !jpeg.starts_with(&[0xff, 0xd8]) || !jpeg.ends_with(&[0xff, 0xd9]) {
            return None;
        }
        self.last = Some((source, id, now));
        self.partial
            .retain(|&(peer, pending), _| peer == source && newer(pending, id));
        Some(jpeg.into())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn packet(id: u16, index: u16, count: u16, data: &[u8]) -> Vec<u8> {
        [id, index, count, data.len() as u16, 0, 0, 0, 0]
            .into_iter()
            .flat_map(u16::to_le_bytes)
            .chain(data.iter().copied())
            .collect()
    }

    #[test]
    fn reorders_deduplicates_and_expires() {
        let now = Instant::now();
        let peer = "127.0.0.1:6000".parse().unwrap();
        let mut receiver = Reassembly::default();
        let end = packet(u16::MAX, 1, 2, &[0xff, 0xd9]);
        let mut start = [0; 1400];
        start[..2].copy_from_slice(&[0xff, 0xd8]);
        let start = packet(u16::MAX, 0, 2, &start);
        assert!(receiver.push(&end, peer, now).is_none());
        assert!(receiver.push(&end, peer, now).is_none());
        assert_eq!(receiver.push(&start, peer, now).unwrap().len(), 1402);
        assert!(receiver.push(&start, peer, now).is_none());
        let whole = [0xff, 0xd8, 0xff, 0xd9];
        assert!(receiver.push(&packet(0, 0, 1, &whole), peer, now).is_some());
        assert!(
            receiver
                .push(&packet(0, 0, 1, &whole), peer, now + VIDEO_AGE)
                .is_some()
        );
        assert!(
            receiver
                .push(&packet(1, 0, 1, &[0, 1]), peer, now + VIDEO_AGE)
                .is_none()
        );
    }
}
