use crate::{CpuPercent, Metric, MetricStatus, MonotonicTimestamp};

const MAX_HOST_CPU_AGE_NS: u64 = 30_000_000_000;

/// Provenance of host-level CPU and physical memory observations.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum HostMetricsProvenance {
    SyntheticFixture,
    WindowsSystemApi,
    Unavailable,
}

/// Raw cumulative host CPU time counters following Win32 `GetSystemTimes`
/// semantics where `kernel_ticks` includes `idle_ticks`.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct HostCpuCounterSample {
    idle_ticks: u64,
    kernel_ticks: u64,
    user_ticks: u64,
    monotonic: MonotonicTimestamp,
    processor_group_count: u16,
}

impl HostCpuCounterSample {
    pub const fn new(
        idle_ticks: u64,
        kernel_ticks: u64,
        user_ticks: u64,
        monotonic: MonotonicTimestamp,
        processor_group_count: u16,
    ) -> Option<Self> {
        if processor_group_count == 0 {
            return None;
        }
        Some(Self {
            idle_ticks,
            kernel_ticks,
            user_ticks,
            monotonic,
            processor_group_count,
        })
    }

    pub const fn idle_ticks(&self) -> u64 {
        self.idle_ticks
    }

    pub const fn kernel_ticks(&self) -> u64 {
        self.kernel_ticks
    }

    pub const fn user_ticks(&self) -> u64 {
        self.user_ticks
    }

    pub const fn monotonic(&self) -> MonotonicTimestamp {
        self.monotonic
    }

    pub const fn processor_group_count(&self) -> u16 {
        self.processor_group_count
    }
}

/// Validated host physical memory reading (`used_bytes = total_bytes - available_bytes`).
/// Never derived from summed per-process RSS.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct HostMemorySample {
    total_bytes: u64,
    available_bytes: u64,
    used_bytes: u64,
}

impl HostMemorySample {
    pub const fn new(total_bytes: u64, available_bytes: u64) -> Option<Self> {
        if total_bytes == 0 || available_bytes > total_bytes {
            return None;
        }
        Some(Self {
            total_bytes,
            available_bytes,
            used_bytes: total_bytes - available_bytes,
        })
    }

    pub const fn total_bytes(&self) -> u64 {
        self.total_bytes
    }

    pub const fn available_bytes(&self) -> u64 {
        self.available_bytes
    }

    pub const fn used_bytes(&self) -> u64 {
        self.used_bytes
    }
}

/// Raw host-level metrics attached to one [`crate::ProcessScan`].
#[derive(Clone, Debug, PartialEq)]
pub struct HostMetricsObservation {
    provenance: HostMetricsProvenance,
    cpu_counter: Metric<HostCpuCounterSample>,
    memory: Metric<HostMemorySample>,
}

impl HostMetricsObservation {
    pub const fn new(
        provenance: HostMetricsProvenance,
        cpu_counter: Metric<HostCpuCounterSample>,
        memory: Metric<HostMemorySample>,
    ) -> Self {
        Self {
            provenance,
            cpu_counter,
            memory,
        }
    }

    pub const fn unavailable() -> Self {
        Self {
            provenance: HostMetricsProvenance::Unavailable,
            cpu_counter: Metric::unknown(MetricStatus::Unavailable),
            memory: Metric::unknown(MetricStatus::Unavailable),
        }
    }

    pub const fn provenance(&self) -> HostMetricsProvenance {
        self.provenance
    }

    pub const fn cpu_counter(&self) -> &Metric<HostCpuCounterSample> {
        &self.cpu_counter
    }

    pub const fn memory(&self) -> &Metric<HostMemorySample> {
        &self.memory
    }
}

/// Reconciled host-level CPU utilization and physical memory on a [`crate::ProcessSnapshot`].
#[derive(Clone, Debug, PartialEq)]
pub struct HostMetricsSnapshot {
    provenance: HostMetricsProvenance,
    processor_group_count: Option<u16>,
    cpu: Metric<CpuPercent>,
    memory: Metric<HostMemorySample>,
}

impl HostMetricsSnapshot {
    pub const fn new(
        provenance: HostMetricsProvenance,
        processor_group_count: Option<u16>,
        cpu: Metric<CpuPercent>,
        memory: Metric<HostMemorySample>,
    ) -> Self {
        Self {
            provenance,
            processor_group_count,
            cpu,
            memory,
        }
    }

    pub const fn unavailable() -> Self {
        Self {
            provenance: HostMetricsProvenance::Unavailable,
            processor_group_count: None,
            cpu: Metric::unknown(MetricStatus::Unavailable),
            memory: Metric::unknown(MetricStatus::Unavailable),
        }
    }

    pub const fn provenance(&self) -> HostMetricsProvenance {
        self.provenance
    }

    pub const fn processor_group_count(&self) -> Option<u16> {
        self.processor_group_count
    }

    pub const fn cpu(&self) -> &Metric<CpuPercent> {
        &self.cpu
    }

    pub const fn memory(&self) -> &Metric<HostMemorySample> {
        &self.memory
    }
}

/// Stateful host CPU counter baseline owned by [`crate::ProcessState`].
#[derive(Clone, Debug, Default, PartialEq)]
pub(crate) struct HostCpuBaseline {
    previous: Option<(HostMetricsProvenance, HostCpuCounterSample)>,
}

fn unknown_metric<T>(status: MetricStatus, sampled_at: Option<u64>) -> Metric<T> {
    match sampled_at {
        Some(timestamp) => Metric::unknown_at(status, timestamp),
        None => Metric::unknown(status),
    }
}

impl HostCpuBaseline {
    pub(crate) const fn new() -> Self {
        Self { previous: None }
    }

    pub(crate) fn reconcile(
        &mut self,
        observation: &HostMetricsObservation,
    ) -> HostMetricsSnapshot {
        let memory = observation.memory().clone();
        let sampled_at = observation.cpu_counter().sampled_at_unix_ms();
        let Some(current) = observation.cpu_counter().value().copied() else {
            self.previous = None;
            let status = observation
                .cpu_counter()
                .status()
                .unwrap_or(MetricStatus::Unavailable);
            return HostMetricsSnapshot::new(
                observation.provenance(),
                None,
                unknown_metric(status, sampled_at),
                memory,
            );
        };

        let group_count = Some(current.processor_group_count());
        if current.processor_group_count() != 1
            || observation.provenance() == HostMetricsProvenance::Unavailable
        {
            self.previous = None;
            return HostMetricsSnapshot::new(
                observation.provenance(),
                group_count,
                unknown_metric(MetricStatus::Unavailable, sampled_at),
                memory,
            );
        }

        let Some((previous_provenance, previous)) = self.previous else {
            self.previous = Some((observation.provenance(), current));
            return HostMetricsSnapshot::new(
                observation.provenance(),
                group_count,
                unknown_metric(MetricStatus::WaitingForSecondSample, sampled_at),
                memory,
            );
        };

        if previous_provenance != observation.provenance()
            || previous.processor_group_count() != current.processor_group_count()
        {
            self.previous = Some((observation.provenance(), current));
            return HostMetricsSnapshot::new(
                observation.provenance(),
                group_count,
                unknown_metric(MetricStatus::WaitingForFreshBaseline, sampled_at),
                memory,
            );
        }

        if current.monotonic().clock_domain() != previous.monotonic().clock_domain() {
            self.previous = Some((observation.provenance(), current));
            return HostMetricsSnapshot::new(
                observation.provenance(),
                group_count,
                unknown_metric(MetricStatus::ClockDomainChanged, sampled_at),
                memory,
            );
        }

        let Some(elapsed_ns) = current
            .monotonic()
            .nanoseconds()
            .checked_sub(previous.monotonic().nanoseconds())
            .filter(|elapsed| *elapsed > 0)
        else {
            return HostMetricsSnapshot::new(
                observation.provenance(),
                group_count,
                unknown_metric(MetricStatus::InvalidSamplingInterval, sampled_at),
                memory,
            );
        };

        if elapsed_ns > MAX_HOST_CPU_AGE_NS {
            self.previous = Some((observation.provenance(), current));
            return HostMetricsSnapshot::new(
                observation.provenance(),
                group_count,
                unknown_metric(MetricStatus::WaitingForFreshBaseline, sampled_at),
                memory,
            );
        }

        let (Some(delta_idle), Some(delta_kernel), Some(delta_user)) = (
            current.idle_ticks().checked_sub(previous.idle_ticks()),
            current.kernel_ticks().checked_sub(previous.kernel_ticks()),
            current.user_ticks().checked_sub(previous.user_ticks()),
        ) else {
            self.previous = Some((observation.provenance(), current));
            return HostMetricsSnapshot::new(
                observation.provenance(),
                group_count,
                unknown_metric(MetricStatus::CounterReset, sampled_at),
                memory,
            );
        };

        if delta_idle > delta_kernel {
            self.previous = Some((observation.provenance(), current));
            return HostMetricsSnapshot::new(
                observation.provenance(),
                group_count,
                unknown_metric(MetricStatus::CounterReset, sampled_at),
                memory,
            );
        }

        let Some(total) = delta_kernel.checked_add(delta_user) else {
            self.previous = Some((observation.provenance(), current));
            return HostMetricsSnapshot::new(
                observation.provenance(),
                group_count,
                unknown_metric(MetricStatus::Unavailable, sampled_at),
                memory,
            );
        };

        self.previous = Some((observation.provenance(), current));
        if total == 0 {
            return HostMetricsSnapshot::new(
                observation.provenance(),
                group_count,
                unknown_metric(MetricStatus::InvalidSamplingInterval, sampled_at),
                memory,
            );
        }

        let busy = total - delta_idle;
        let percent = (busy as f64 / total as f64) * 100.0;
        let cpu = match (CpuPercent::new(percent), sampled_at) {
            (Ok(value), Some(timestamp)) => Metric::measured(value, timestamp),
            _ => unknown_metric(MetricStatus::Unavailable, sampled_at),
        };
        HostMetricsSnapshot::new(observation.provenance(), group_count, cpu, memory)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ClockDomainId;

    fn sample(idle: u64, kernel: u64, user: u64, ns: u64, groups: u16) -> HostCpuCounterSample {
        HostCpuCounterSample::new(
            idle,
            kernel,
            user,
            MonotonicTimestamp::new(ClockDomainId::new(1), ns),
            groups,
        )
        .expect("valid host CPU counter")
    }

    #[test]
    fn host_cpu_derives_utilization_and_valid_zero_from_advancing_deltas() {
        let mut baseline = HostCpuBaseline::new();
        let mem = HostMemorySample::new(16_000, 6_000).unwrap();
        assert_eq!(mem.used_bytes(), 10_000);

        let first = baseline.reconcile(&HostMetricsObservation::new(
            HostMetricsProvenance::WindowsSystemApi,
            Metric::measured(sample(100, 200, 100, 1_000_000_000, 1), 10_000),
            Metric::measured(mem, 10_000),
        ));
        assert_eq!(
            first.cpu().status(),
            Some(MetricStatus::WaitingForSecondSample)
        );
        assert_eq!(first.processor_group_count(), Some(1));
        assert_eq!(first.memory().value(), Some(&mem));

        // delta_idle=50, delta_kernel=150 (includes idle), delta_user=50 => total=200, busy=150 => 75.0%
        let second = baseline.reconcile(&HostMetricsObservation::new(
            HostMetricsProvenance::WindowsSystemApi,
            Metric::measured(sample(150, 350, 150, 2_000_000_000, 1), 11_000),
            Metric::measured(mem, 11_000),
        ));
        assert_eq!(second.cpu().value().unwrap().value(), 75.0);

        // delta_idle=100, delta_kernel=100, delta_user=0 => total=100, busy=0 => valid 0.0% (single-group)
        let third = baseline.reconcile(&HostMetricsObservation::new(
            HostMetricsProvenance::WindowsSystemApi,
            Metric::measured(sample(250, 450, 150, 3_000_000_000, 1), 12_000),
            Metric::measured(mem, 12_000),
        ));
        assert_eq!(third.cpu().value().unwrap().value(), 0.0);
        assert_eq!(third.processor_group_count(), Some(1));
    }

    #[test]
    fn multi_group_and_unavailable_provenance_fail_closed_and_invalidate_baseline() {
        let mut baseline = HostCpuBaseline::new();
        let mem = HostMemorySample::new(16_000, 6_000).unwrap();

        // Seed a valid single-group baseline.
        let seed = baseline.reconcile(&HostMetricsObservation::new(
            HostMetricsProvenance::WindowsSystemApi,
            Metric::measured(sample(100, 200, 100, 1_000_000_000, 1), 10_000),
            Metric::measured(mem, 10_000),
        ));
        assert_eq!(
            seed.cpu().status(),
            Some(MetricStatus::WaitingForSecondSample)
        );

        // Multi-group observation must fail closed and invalidate the prior baseline.
        let multi = baseline.reconcile(&HostMetricsObservation::new(
            HostMetricsProvenance::WindowsSystemApi,
            Metric::measured(sample(150, 350, 150, 2_000_000_000, 2), 11_000),
            Metric::measured(mem, 11_000),
        ));
        assert_eq!(multi.cpu().status(), Some(MetricStatus::Unavailable));
        assert_eq!(multi.processor_group_count(), Some(2));
        assert_eq!(multi.memory().value(), Some(&mem));

        // Returning to single-group must require a fresh baseline (WaitingForSecondSample).
        let fresh_single = baseline.reconcile(&HostMetricsObservation::new(
            HostMetricsProvenance::WindowsSystemApi,
            Metric::measured(sample(200, 450, 200, 3_000_000_000, 1), 12_000),
            Metric::measured(mem, 12_000),
        ));
        assert_eq!(
            fresh_single.cpu().status(),
            Some(MetricStatus::WaitingForSecondSample)
        );

        // Unavailable provenance with a single-group counter also fails closed & clears baseline.
        let unavailable_prov = baseline.reconcile(&HostMetricsObservation::new(
            HostMetricsProvenance::Unavailable,
            Metric::measured(sample(250, 550, 250, 4_000_000_000, 1), 13_000),
            Metric::measured(mem, 13_000),
        ));
        assert_eq!(
            unavailable_prov.cpu().status(),
            Some(MetricStatus::Unavailable)
        );
        assert_eq!(unavailable_prov.memory().value(), Some(&mem));

        let after_unavailable = baseline.reconcile(&HostMetricsObservation::new(
            HostMetricsProvenance::WindowsSystemApi,
            Metric::measured(sample(300, 650, 300, 5_000_000_000, 1), 14_000),
            Metric::measured(mem, 14_000),
        ));
        assert_eq!(
            after_unavailable.cpu().status(),
            Some(MetricStatus::WaitingForSecondSample)
        );
    }

    #[test]
    fn provenance_change_invalidates_baseline_and_requires_compatible_pair() {
        let mut baseline = HostCpuBaseline::new();
        let mem = HostMemorySample::new(16_000, 6_000).unwrap();

        baseline.reconcile(&HostMetricsObservation::new(
            HostMetricsProvenance::SyntheticFixture,
            Metric::measured(sample(100, 200, 100, 1_000_000_000, 1), 10_000),
            Metric::measured(mem, 10_000),
        ));

        // Switching provenance from SyntheticFixture to WindowsSystemApi must not compute a delta.
        let switched = baseline.reconcile(&HostMetricsObservation::new(
            HostMetricsProvenance::WindowsSystemApi,
            Metric::measured(sample(150, 350, 150, 2_000_000_000, 1), 11_000),
            Metric::measured(mem, 11_000),
        ));
        assert_eq!(
            switched.cpu().status(),
            Some(MetricStatus::WaitingForFreshBaseline)
        );

        // Next compatible WindowsSystemApi sample computes a valid delta.
        let measured = baseline.reconcile(&HostMetricsObservation::new(
            HostMetricsProvenance::WindowsSystemApi,
            Metric::measured(sample(200, 500, 200, 3_000_000_000, 1), 12_000),
            Metric::measured(mem, 12_000),
        ));
        assert_eq!(measured.cpu().value().unwrap().value(), 75.0);
    }

    #[test]
    fn host_cpu_handles_resets_overflow_and_invalid_intervals() {
        let mut baseline = HostCpuBaseline::new();
        baseline.reconcile(&HostMetricsObservation::new(
            HostMetricsProvenance::WindowsSystemApi,
            Metric::measured(sample(100, 200, 100, 1_000_000_000, 1), 10_000),
            Metric::unknown(MetricStatus::Unavailable),
        ));

        // Non-advancing monotonic timestamp keeps prior baseline.
        let non_advancing = baseline.reconcile(&HostMetricsObservation::new(
            HostMetricsProvenance::WindowsSystemApi,
            Metric::measured(sample(120, 240, 120, 1_000_000_000, 1), 10_500),
            Metric::unknown(MetricStatus::Unavailable),
        ));
        assert_eq!(
            non_advancing.cpu().status(),
            Some(MetricStatus::InvalidSamplingInterval)
        );

        // Counter reset (delta_idle > delta_kernel).
        let reset = baseline.reconcile(&HostMetricsObservation::new(
            HostMetricsProvenance::WindowsSystemApi,
            Metric::measured(sample(200, 250, 100, 2_000_000_000, 1), 11_000),
            Metric::unknown(MetricStatus::Unavailable),
        ));
        assert_eq!(reset.cpu().status(), Some(MetricStatus::CounterReset));

        // Gap > 30s yields WaitingForFreshBaseline.
        let stale_gap = baseline.reconcile(&HostMetricsObservation::new(
            HostMetricsProvenance::WindowsSystemApi,
            Metric::measured(sample(210, 270, 110, 33_000_000_000, 1), 42_000),
            Metric::unknown(MetricStatus::Unavailable),
        ));
        assert_eq!(
            stale_gap.cpu().status(),
            Some(MetricStatus::WaitingForFreshBaseline)
        );

        // Overflow on delta_kernel + delta_user yields Unavailable.
        let overflow = baseline.reconcile(&HostMetricsObservation::new(
            HostMetricsProvenance::WindowsSystemApi,
            Metric::measured(sample(210, u64::MAX, u64::MAX, 34_000_000_000, 1), 43_000),
            Metric::unknown(MetricStatus::Unavailable),
        ));
        assert_eq!(overflow.cpu().status(), Some(MetricStatus::Unavailable));
    }

    #[test]
    fn host_memory_rejects_invalid_readings_and_stays_independent_of_cpu_failure() {
        assert!(HostMemorySample::new(0, 0).is_none());
        assert!(HostMemorySample::new(100, 101).is_none());
        assert!(
            HostCpuCounterSample::new(
                0,
                0,
                0,
                MonotonicTimestamp::new(ClockDomainId::new(1), 1),
                0
            )
            .is_none()
        );

        let mut baseline = HostCpuBaseline::new();
        let mem = HostMemorySample::new(8_000, 2_000).unwrap();
        let snapshot = baseline.reconcile(&HostMetricsObservation::new(
            HostMetricsProvenance::WindowsSystemApi,
            Metric::unknown_at(MetricStatus::AccessDenied, 10_000),
            Metric::measured(mem, 10_000),
        ));
        assert_eq!(snapshot.cpu().status(), Some(MetricStatus::AccessDenied));
        assert_eq!(snapshot.processor_group_count(), None);
        assert_eq!(snapshot.memory().value(), Some(&mem));
    }
}
