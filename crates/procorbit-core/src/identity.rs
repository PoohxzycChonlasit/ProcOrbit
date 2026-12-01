/// Identity for one process lifetime. A PID without a start time is unverified.
#[derive(Clone, Copy, Debug, Eq, Hash, Ord, PartialEq, PartialOrd)]
pub struct ProcessIdentity {
    pid: u32,
    started_at_unix_ms: Option<u64>,
}

impl ProcessIdentity {
    pub const fn new(pid: u32, started_at_unix_ms: Option<u64>) -> Self {
        Self {
            pid,
            started_at_unix_ms,
        }
    }

    pub const fn pid(self) -> u32 {
        self.pid
    }

    pub const fn started_at_unix_ms(self) -> Option<u64> {
        self.started_at_unix_ms
    }

    pub const fn is_verified(self) -> bool {
        self.started_at_unix_ms.is_some()
    }
}
