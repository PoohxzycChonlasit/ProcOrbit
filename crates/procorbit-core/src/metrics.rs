use std::error::Error;
use std::fmt::{Display, Formatter};

/// CPU usage normalized to one hundred percent of the declared logical CPUs.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct CpuPercent(f64);

impl CpuPercent {
    pub fn new(value: f64) -> Result<Self, InvalidCpuPercent> {
        if value.is_finite() && value >= 0.0 {
            Ok(Self(value))
        } else {
            Err(InvalidCpuPercent)
        }
    }

    pub const fn value(self) -> f64 {
        self.0
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct InvalidCpuPercent;

impl Display for InvalidCpuPercent {
    fn fmt(&self, formatter: &mut Formatter<'_>) -> std::fmt::Result {
        formatter.write_str("CPU percentage must be finite and non-negative")
    }
}

impl Error for InvalidCpuPercent {}

/// Byte count. Its meaning comes from the named metric field, not this type.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct MemoryBytes(u64);

impl MemoryBytes {
    pub const fn new(value: u64) -> Self {
        Self(value)
    }

    pub const fn value(self) -> u64 {
        self.0
    }
}

/// Unit for a cumulative CPU counter. The frequency makes raw counter values
/// convertible to CPU seconds without assuming a platform-specific tick size.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct CpuCounterUnit {
    units_per_second: u64,
}

impl CpuCounterUnit {
    pub const fn nanoseconds() -> Self {
        Self {
            units_per_second: 1_000_000_000,
        }
    }

    pub const fn hundred_nanoseconds() -> Self {
        Self {
            units_per_second: 10_000_000,
        }
    }

    pub const fn ticks_per_second(units_per_second: u64) -> Option<Self> {
        if units_per_second == 0 {
            None
        } else {
            Some(Self { units_per_second })
        }
    }

    pub const fn units_per_second(self) -> u64 {
        self.units_per_second
    }
}

/// Identifies one monotonic clock origin. Values from distinct domains cannot
/// be subtracted to produce a sampling interval.
#[derive(Clone, Copy, Debug, Eq, Hash, Ord, PartialEq, PartialOrd)]
pub struct ClockDomainId(u64);

impl ClockDomainId {
    pub const fn new(value: u64) -> Self {
        Self(value)
    }

    pub const fn value(self) -> u64 {
        self.0
    }
}

/// A monotonic timestamp measured in nanoseconds from one clock-domain origin.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct MonotonicTimestamp {
    clock_domain: ClockDomainId,
    nanoseconds: u64,
}

impl MonotonicTimestamp {
    pub const fn new(clock_domain: ClockDomainId, nanoseconds: u64) -> Self {
        Self {
            clock_domain,
            nanoseconds,
        }
    }

    pub const fn clock_domain(self) -> ClockDomainId {
        self.clock_domain
    }

    pub const fn nanoseconds(self) -> u64 {
        self.nanoseconds
    }
}

/// The explicit logical-CPU normalization basis for one CPU reading.
#[derive(Clone, Copy, Debug, Eq, Ord, PartialEq, PartialOrd)]
pub struct CpuNormalizationBasis {
    logical_cpu_count: u32,
}

impl CpuNormalizationBasis {
    pub const fn new(logical_cpu_count: u32) -> Option<Self> {
        if logical_cpu_count == 0 {
            None
        } else {
            Some(Self { logical_cpu_count })
        }
    }

    pub const fn logical_cpu_count(self) -> u32 {
        self.logical_cpu_count
    }
}

/// One cumulative CPU-time counter reading with its clock and normalization
/// context. Wall-clock collection time remains on the enclosing `Metric`.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct CpuCounterSample {
    value: u64,
    unit: CpuCounterUnit,
    monotonic: MonotonicTimestamp,
    normalization: CpuNormalizationBasis,
}

impl CpuCounterSample {
    pub const fn new(
        value: u64,
        unit: CpuCounterUnit,
        monotonic: MonotonicTimestamp,
        normalization: CpuNormalizationBasis,
    ) -> Self {
        Self {
            value,
            unit,
            monotonic,
            normalization,
        }
    }

    pub const fn value(self) -> u64 {
        self.value
    }

    pub const fn unit(self) -> CpuCounterUnit {
        self.unit
    }

    pub const fn monotonic(self) -> MonotonicTimestamp {
        self.monotonic
    }

    pub const fn normalization(self) -> CpuNormalizationBasis {
        self.normalization
    }
}

/// One valid monotonic CPU sampling interval.
#[derive(Clone, Copy, Debug, Eq, Ord, PartialEq, PartialOrd)]
pub struct CpuSamplingWindow {
    clock_domain: ClockDomainId,
    start_ns: u64,
    end_ns: u64,
}

impl CpuSamplingWindow {
    pub const fn new(clock_domain: ClockDomainId, start_ns: u64, end_ns: u64) -> Option<Self> {
        if end_ns > start_ns {
            Some(Self {
                clock_domain,
                start_ns,
                end_ns,
            })
        } else {
            None
        }
    }

    pub const fn clock_domain(self) -> ClockDomainId {
        self.clock_domain
    }

    pub const fn start_ns(self) -> u64 {
        self.start_ns
    }

    pub const fn end_ns(self) -> u64 {
        self.end_ns
    }
}

/// CPU utilization derived from two compatible cumulative counter readings.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct CpuMeasurement {
    utilization: CpuPercent,
    window: CpuSamplingWindow,
    normalization: CpuNormalizationBasis,
}

impl CpuMeasurement {
    pub const fn utilization(self) -> CpuPercent {
        self.utilization
    }

    pub const fn window(self) -> CpuSamplingWindow {
        self.window
    }

    pub const fn normalization(self) -> CpuNormalizationBasis {
        self.normalization
    }
}

/// Reason a metric is unknown. Unknown is distinct from a measured zero.
#[derive(Clone, Copy, Debug, Eq, Ord, PartialEq, PartialOrd)]
pub enum MetricStatus {
    AccessDenied,
    Unavailable,
    WaitingForSecondSample,
    WaitingForFreshBaseline,
    IdentityUnverified,
    CounterReset,
    ClockDomainChanged,
    CpuCounterUnitChanged,
    NormalizationBasisChanged,
    InvalidSamplingInterval,
    NotSampled,
}

impl MetricStatus {
    pub const fn label(self) -> &'static str {
        match self {
            Self::AccessDenied => "Access denied",
            Self::Unavailable => "Unavailable",
            Self::WaitingForSecondSample => "Waiting for second CPU sample",
            Self::WaitingForFreshBaseline => "Waiting for a fresh CPU baseline",
            Self::IdentityUnverified => "Creation time unavailable; identity is unverified",
            Self::CounterReset => "CPU counter reset; waiting for a fresh baseline",
            Self::ClockDomainChanged => "Monotonic clock domain changed",
            Self::CpuCounterUnitChanged => "CPU counter unit changed",
            Self::NormalizationBasisChanged => "Logical CPU normalization basis changed",
            Self::InvalidSamplingInterval => "Invalid monotonic sampling interval",
            Self::NotSampled => "Waiting for resource sample",
        }
    }
}

/// A metric retains its wall-clock sample time independently of monotonic
/// intervals. Unknown observations may also retain the time of the failed or
/// invalid attempt; they never carry an invented value.
#[derive(Clone, Debug, PartialEq)]
pub enum Metric<T> {
    Measured {
        value: T,
        sampled_at_unix_ms: u64,
    },
    Unknown {
        status: MetricStatus,
        sampled_at_unix_ms: Option<u64>,
    },
}

impl<T> Metric<T> {
    pub const fn measured(value: T, sampled_at_unix_ms: u64) -> Self {
        Self::Measured {
            value,
            sampled_at_unix_ms,
        }
    }

    pub const fn unknown(status: MetricStatus) -> Self {
        Self::Unknown {
            status,
            sampled_at_unix_ms: None,
        }
    }

    pub const fn unknown_at(status: MetricStatus, sampled_at_unix_ms: u64) -> Self {
        Self::Unknown {
            status,
            sampled_at_unix_ms: Some(sampled_at_unix_ms),
        }
    }

    pub const fn value(&self) -> Option<&T> {
        match self {
            Self::Measured { value, .. } => Some(value),
            Self::Unknown { .. } => None,
        }
    }

    pub const fn sampled_at_unix_ms(&self) -> Option<u64> {
        match self {
            Self::Measured {
                sampled_at_unix_ms, ..
            } => Some(*sampled_at_unix_ms),
            Self::Unknown {
                sampled_at_unix_ms, ..
            } => *sampled_at_unix_ms,
        }
    }

    pub const fn status(&self) -> Option<MetricStatus> {
        match self {
            Self::Measured { .. } => None,
            Self::Unknown { status, .. } => Some(*status),
        }
    }

    /// Returns no age if the wall clock is earlier than the preserved sample
    /// time. Saturating subtraction would falsely present that reading as new.
    pub fn age_ms_at(&self, snapshot_at_unix_ms: u64) -> Option<u64> {
        self.sampled_at_unix_ms()
            .and_then(|sampled_at| snapshot_at_unix_ms.checked_sub(sampled_at))
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) struct CpuBaseline {
    sample: CpuCounterSample,
}

impl CpuBaseline {
    const MAX_AGE_NS: u64 = 30_000_000_000;

    pub(crate) const fn new(sample: CpuCounterSample) -> Self {
        Self { sample }
    }

    /// A same-domain timestamp that does not advance is not a valid new
    /// baseline. Keep the previous point so a later valid reading can still
    /// cover that elapsed CPU time. A new clock domain starts a new origin.
    pub(crate) fn should_replace(self, current: CpuCounterSample) -> bool {
        current.monotonic.clock_domain != self.sample.monotonic.clock_domain
            || current.monotonic.nanoseconds > self.sample.monotonic.nanoseconds
    }

    pub(crate) fn measure(
        self,
        current: CpuCounterSample,
        sampled_at_unix_ms: u64,
    ) -> Metric<CpuMeasurement> {
        if self.sample.monotonic.clock_domain != current.monotonic.clock_domain {
            return Metric::unknown_at(MetricStatus::ClockDomainChanged, sampled_at_unix_ms);
        }
        if self.sample.unit != current.unit {
            return Metric::unknown_at(MetricStatus::CpuCounterUnitChanged, sampled_at_unix_ms);
        }
        if self.sample.normalization != current.normalization {
            return Metric::unknown_at(MetricStatus::NormalizationBasisChanged, sampled_at_unix_ms);
        }

        let Some(elapsed_ns) = current
            .monotonic
            .nanoseconds
            .checked_sub(self.sample.monotonic.nanoseconds)
            .filter(|elapsed| *elapsed > 0)
        else {
            return Metric::unknown_at(MetricStatus::InvalidSamplingInterval, sampled_at_unix_ms);
        };
        let Some(counter_delta) = current.value.checked_sub(self.sample.value) else {
            return Metric::unknown_at(MetricStatus::CounterReset, sampled_at_unix_ms);
        };
        if elapsed_ns > Self::MAX_AGE_NS {
            return Metric::unknown_at(MetricStatus::WaitingForFreshBaseline, sampled_at_unix_ms);
        }

        let cpu_seconds = counter_delta as f64 / current.unit.units_per_second as f64;
        let elapsed_seconds = elapsed_ns as f64 / 1_000_000_000.0;
        let logical_cpu_count = current.normalization.logical_cpu_count as f64;
        let utilization = cpu_seconds / elapsed_seconds / logical_cpu_count * 100.0;
        let Ok(utilization) = CpuPercent::new(utilization) else {
            return Metric::unknown_at(MetricStatus::Unavailable, sampled_at_unix_ms);
        };
        let window = CpuSamplingWindow {
            clock_domain: current.monotonic.clock_domain,
            start_ns: self.sample.monotonic.nanoseconds,
            end_ns: current.monotonic.nanoseconds,
        };
        Metric::measured(
            CpuMeasurement {
                utilization,
                window,
                normalization: current.normalization,
            },
            sampled_at_unix_ms,
        )
    }
}
