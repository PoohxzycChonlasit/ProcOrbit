use crate::ProcessScan;

/// Boundary for production or controlled raw process observations.
/// Implementations own data collection and provide cumulative CPU counters
/// with explicit units, monotonic clock domains, and logical-CPU basis; the
/// domain crate derives utilization and does not enumerate the host process
/// table.
pub trait ProcessSource {
    type Error;

    fn scan(&mut self) -> Result<ProcessScan, Self::Error>;
}
