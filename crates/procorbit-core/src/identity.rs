/// Identity for one process lifetime. The start time is the exact raw Windows
/// FILETIME tick count, independent of the millisecond display conversion. A
/// missing or zero creation time is unverified evidence.
#[derive(Clone, Copy, Debug, Eq, Hash, Ord, PartialEq, PartialOrd)]
pub struct ProcessIdentity {
    pid: u32,
    started_at_filetime_ticks: Option<u64>,
}

impl ProcessIdentity {
    /// Construct identity from the exact, valid, nonzero 64-bit FILETIME value
    /// supplied by the process source. Never pass a Unix-millisecond display
    /// timestamp. Failed or invalid OS reads must be supplied as `None`.
    pub const fn from_filetime_ticks(pid: u32, started_at_filetime_ticks: Option<u64>) -> Self {
        Self {
            pid,
            started_at_filetime_ticks: match started_at_filetime_ticks {
                Some(0) | None => None,
                ticks => ticks,
            },
        }
    }

    pub const fn pid(self) -> u32 {
        self.pid
    }

    pub const fn started_at_filetime_ticks(self) -> Option<u64> {
        self.started_at_filetime_ticks
    }

    /// Millisecond Unix timestamp for display only. This rounded value must
    /// never be used for identity, lifetime, ordering, or baseline decisions.
    pub const fn started_at_unix_ms(self) -> Option<u64> {
        const FILETIME_UNIX_EPOCH_OFFSET_TICKS: u64 = 116_444_736_000_000_000;
        const TICKS_PER_MILLISECOND: u64 = 10_000;

        let Some(ticks) = self.started_at_filetime_ticks else {
            return None;
        };
        match ticks.checked_sub(FILETIME_UNIX_EPOCH_OFFSET_TICKS) {
            Some(unix_ticks) => Some(unix_ticks / TICKS_PER_MILLISECOND),
            None => None,
        }
    }

    pub const fn is_verified(self) -> bool {
        self.started_at_filetime_ticks.is_some()
    }
}
