use crate::ProcessScan;

/// Boundary for production or controlled raw process observations.
/// Implementations own data collection and provide process identities using
/// the exact raw Windows FILETIME creation ticks when available (never rounded
/// Unix milliseconds), cumulative CPU counters with explicit units, monotonic
/// clock domains, and logical-CPU basis. Failed or invalid creation-time reads
/// remain unverified; preserving 100 ns FILETIME units does not guarantee that
/// the OS clock has that effective resolution or that lifetimes are unique.
/// The domain crate derives utilization and does not enumerate the host
/// process table.
pub trait ProcessSource {
    type Error;

    fn scan(&mut self) -> Result<ProcessScan, Self::Error>;
}
