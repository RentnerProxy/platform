use std::{
    collections::{BTreeMap, VecDeque},
    io,
    os::fd::OwnedFd,
    sync::{Arc, Mutex},
    time::Duration,
};

use serde::Serialize;
use tokio::{
    io::{AsyncRead, AsyncReadExt},
    net::unix::pipe,
    task::JoinHandle,
    time::timeout,
};

const TAIL_BYTES: usize = 64 * 1024;
// In JSON, each control byte can expand to a six-byte escape.
pub(super) const RESPONSE_BYTES: usize = TAIL_BYTES * 6 + 128;

struct Crash {
    generation: u64,
    stderr: Vec<u8>,
}

type Installation = Arc<Mutex<Option<Crash>>>;

#[derive(Clone, Default)]
pub(super) struct CrashLogs(Arc<Mutex<BTreeMap<String, Installation>>>);

#[derive(Serialize)]
pub(super) struct Snapshot {
    generation: u64,
    stderr: String,
}

impl CrashLogs {
    pub(super) fn capture(&self, id: &str, generation: u64) -> io::Result<(Capture, OwnedFd)> {
        let (sender, receiver) = pipe::pipe()?;
        let sender = sender.into_blocking_fd()?;
        let installation = self
            .0
            .lock()
            .map_err(|_| io::Error::other("App crash log unavailable"))?
            .entry(id.to_owned())
            .or_default()
            .clone();
        let reader = tokio::spawn(read_tail(receiver));
        Ok((
            Capture {
                installation,
                generation,
                reader,
            },
            sender,
        ))
    }

    pub(super) fn get(&self, id: &str) -> Option<Snapshot> {
        let installation = self.0.lock().ok()?.get(id)?.clone();
        let crash = installation.lock().ok()?;
        let crash = crash.as_ref()?;
        Some(Snapshot {
            generation: crash.generation,
            stderr: String::from_utf8_lossy(&crash.stderr).into_owned(),
        })
    }

    pub(super) fn purge(&self, id: &str) {
        if let Ok(mut logs) = self.0.lock() {
            // A finishing generation can only write to its detached installation.
            logs.remove(id);
        }
    }
}

pub(super) struct Capture {
    installation: Installation,
    generation: u64,
    reader: JoinHandle<Vec<u8>>,
}

impl Capture {
    pub(super) async fn publish(mut self) {
        if let Ok(Ok(stderr)) = timeout(Duration::from_secs(1), &mut self.reader).await
            && let Ok(mut crash) = self.installation.lock()
            && crash
                .as_ref()
                .is_none_or(|last| last.generation < self.generation)
        {
            *crash = Some(Crash {
                generation: self.generation,
                stderr,
            });
        }
    }
}

impl Drop for Capture {
    fn drop(&mut self) {
        self.reader.abort();
    }
}

async fn read_tail(mut reader: impl AsyncRead + Unpin) -> Vec<u8> {
    let mut tail = VecDeque::new();
    let mut chunk = [0; 8192];
    while let Ok(count @ 1..) = reader.read(&mut chunk).await {
        tail.drain(..(tail.len() + count).saturating_sub(TAIL_BYTES));
        tail.extend(&chunk[..count]);
    }
    tail.into()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{fs::File, io::Write};

    #[tokio::test]
    async fn only_published_crash_tails_are_visible_and_purge_detaches_inflight_capture() {
        let logs = CrashLogs::default();
        let (capture, output) = logs.capture("app", 1).unwrap();
        assert!(logs.get("app").is_none());
        tokio::task::spawn_blocking(move || {
            let mut output = File::from(output);
            output.write_all(&vec![b'a'; TAIL_BYTES + 1]).unwrap();
            output.write_all(b"last stderr").unwrap();
        })
        .await
        .unwrap();
        capture.publish().await;
        let snapshot = logs.get("app").unwrap();
        assert_eq!(snapshot.generation, 1);
        assert_eq!(snapshot.stderr.len(), TAIL_BYTES);
        assert!(snapshot.stderr.ends_with("last stderr"));
        let (capture, output) = logs.capture("app", 2).unwrap();
        drop(output);
        logs.purge("app");
        capture.publish().await;
        assert!(logs.get("app").is_none());
    }
}
