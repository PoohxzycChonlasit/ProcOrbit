use std::collections::VecDeque;

use procorbit_core::{
    ClockDomainId, CpuCounterSample, CpuCounterUnit, CpuNormalizationBasis, MemoryBytes, Metric,
    MetricStatus, MonotonicTimestamp, ProcessApplication, ProcessIdentity, ProcessObservation,
    ProcessScan, ProcessSource,
};

const EDITOR_FILETIME_START_TICKS: u64 = 133_485_408_000_000_001;
const WORKER_FILETIME_START_TICKS: u64 = 133_485_408_000_000_002;

pub(crate) struct FixtureProcessSource {
    scans: VecDeque<ProcessScan>,
}

#[derive(Debug)]
pub struct FixtureExhausted;

impl std::fmt::Display for FixtureExhausted {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str("controlled fixture has no more scans")
    }
}

impl std::error::Error for FixtureExhausted {}

impl FixtureProcessSource {
    fn new() -> Self {
        let initial = ProcessScan::new(
            10_000,
            true,
            vec![
                ProcessObservation::new(
                    ProcessIdentity::from_filetime_ticks(4_200, Some(EDITOR_FILETIME_START_TICKS)),
                    Some("Fixture Editor".to_owned()),
                    Metric::measured(
                        CpuCounterSample::new(
                            0,
                            CpuCounterUnit::nanoseconds(),
                            MonotonicTimestamp::new(ClockDomainId::new(1), 10_000_000_000),
                            CpuNormalizationBasis::new(2).unwrap(),
                        ),
                        10_000,
                    ),
                    Metric::measured(MemoryBytes::new(58_720_256), 10_000),
                ),
                ProcessObservation::new(
                    ProcessIdentity::from_filetime_ticks(4_300, Some(WORKER_FILETIME_START_TICKS)),
                    Some("Fixture Worker".to_owned()),
                    Metric::measured(
                        CpuCounterSample::new(
                            0,
                            CpuCounterUnit::nanoseconds(),
                            MonotonicTimestamp::new(ClockDomainId::new(1), 10_000_000_000),
                            CpuNormalizationBasis::new(2).unwrap(),
                        ),
                        10_000,
                    ),
                    Metric::measured(MemoryBytes::new(0), 10_000),
                ),
            ],
        )
        .expect("fixture PIDs are unique");
        let partial = ProcessScan::new(
            15_000,
            false,
            vec![ProcessObservation::new(
                ProcessIdentity::from_filetime_ticks(4_200, Some(EDITOR_FILETIME_START_TICKS)),
                Some("Fixture Editor".to_owned()),
                Metric::measured(
                    CpuCounterSample::new(
                        1_750_000_000,
                        CpuCounterUnit::nanoseconds(),
                        MonotonicTimestamp::new(ClockDomainId::new(1), 15_000_000_000),
                        CpuNormalizationBasis::new(2).unwrap(),
                    ),
                    15_000,
                ),
                Metric::unknown_at(MetricStatus::AccessDenied, 15_001),
            )],
        )
        .expect("fixture PIDs are unique");

        Self {
            scans: VecDeque::from([initial, partial]),
        }
    }
}

impl ProcessSource for FixtureProcessSource {
    type Error = FixtureExhausted;

    fn scan(&mut self) -> Result<ProcessScan, Self::Error> {
        self.scans.pop_front().ok_or(FixtureExhausted)
    }
}

pub(crate) type FixtureMonitor = ProcessApplication<FixtureProcessSource>;

pub(crate) fn initialized_monitor() -> Result<FixtureMonitor, String> {
    let mut monitor = ProcessApplication::new(FixtureProcessSource::new());
    monitor.refresh().map_err(|error| error.to_string())?;
    monitor.refresh().map_err(|error| error.to_string())?;
    Ok(monitor)
}
