use std::error::Error;
use std::fmt::{Display, Formatter};
use std::sync::{Arc, Condvar, Mutex, RwLock};

use crate::{ProcessApplication, ProcessSnapshot, ProcessSource, RefreshError};

/// Explicit lifecycle state for bounded monitoring coordination.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum MonitoringLifecycleState {
    Running,
    ShuttingDown,
    Stopped,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
struct ControlState {
    in_flight: bool,
    lifecycle: MonitoringLifecycleState,
}

/// Error returned when reading coordinator state fails due to a poisoned lock.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum MonitoringStateError {
    LockPoisoned,
}

impl Display for MonitoringStateError {
    fn fmt(&self, formatter: &mut Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::LockPoisoned => formatter.write_str("monitoring snapshot state is unavailable"),
        }
    }
}

impl Error for MonitoringStateError {}

/// Error returned by [`MonitoringCoordinator::refresh`].
#[derive(Debug)]
pub enum MonitoringRefreshError<E> {
    RefreshInProgress,
    ShuttingDown,
    LockPoisoned,
    Refresh(RefreshError<E>),
}

impl<E: Display> Display for MonitoringRefreshError<E> {
    fn fmt(&self, formatter: &mut Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::RefreshInProgress => {
                formatter.write_str("a process refresh is already in flight")
            }
            Self::ShuttingDown => formatter.write_str("monitoring coordinator is shutting down"),
            Self::LockPoisoned => {
                formatter.write_str("monitoring coordinator state is unavailable")
            }
            Self::Refresh(error) => Display::fmt(error, formatter),
        }
    }
}

impl<E: Error + 'static> Error for MonitoringRefreshError<E> {}

struct InFlightGuard<'a> {
    control: &'a Mutex<ControlState>,
    idle: &'a Condvar,
}

impl Drop for InFlightGuard<'_> {
    fn drop(&mut self) {
        release_in_flight(self.control, self.idle);
    }
}

fn release_in_flight(control: &Mutex<ControlState>, idle: &Condvar) {
    let mut guard = control
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    guard.in_flight = false;
    if guard.lifecycle == MonitoringLifecycleState::ShuttingDown {
        guard.lifecycle = MonitoringLifecycleState::Stopped;
    }
    idle.notify_all();
}

/// Owned admission lease for one in-flight refresh. Dropping the permit without
/// calling [`Self::execute`] (for example, on scheduling failure or task panic)
/// releases admission and notifies any shutdown waiter.
pub struct RefreshPermit<S> {
    coordinator: Arc<MonitoringCoordinator<S>>,
}

impl<S> Drop for RefreshPermit<S> {
    fn drop(&mut self) {
        release_in_flight(&self.coordinator.control, &self.coordinator.idle);
    }
}

impl<S: ProcessSource> RefreshPermit<S> {
    /// Executes the admitted synchronous scan and publishes the accepted
    /// snapshot before releasing the admission lease on drop.
    pub fn execute(self) -> Result<Arc<ProcessSnapshot>, MonitoringRefreshError<S::Error>> {
        self.coordinator.execute_admitted()
    }
}

/// Coordinates bounded, at-most-one-in-flight refreshes over a
/// [`ProcessApplication`] while keeping snapshot reads independent of slow
/// collection.
///
/// Because [`ProcessSource::scan`] is synchronous and non-cancellable,
/// [`Self::shutdown_and_wait`] prevents new refreshes from starting and waits
/// for any single in-flight scan to return; it does not cancel an active scan
/// or guarantee bounded shutdown latency beyond the source's scan duration.
pub struct MonitoringCoordinator<S> {
    application: Mutex<ProcessApplication<S>>,
    latest_snapshot: RwLock<Option<Arc<ProcessSnapshot>>>,
    control: Mutex<ControlState>,
    idle: Condvar,
}

impl<S> MonitoringCoordinator<S> {
    pub fn new(application: ProcessApplication<S>) -> Self {
        let initial_snapshot = application.state().snapshot().cloned().map(Arc::new);
        Self {
            application: Mutex::new(application),
            latest_snapshot: RwLock::new(initial_snapshot),
            control: Mutex::new(ControlState {
                in_flight: false,
                lifecycle: MonitoringLifecycleState::Running,
            }),
            idle: Condvar::new(),
        }
    }

    /// Returns the latest accepted snapshot without waiting on an in-flight scan.
    pub fn latest_snapshot(&self) -> Result<Option<Arc<ProcessSnapshot>>, MonitoringStateError> {
        let guard = self
            .latest_snapshot
            .read()
            .map_err(|_| MonitoringStateError::LockPoisoned)?;
        Ok(guard.clone())
    }

    /// Returns the current lifecycle state.
    pub fn lifecycle_state(&self) -> MonitoringLifecycleState {
        self.control
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .lifecycle
    }

    /// Begins shutdown, preventing any new refreshes from starting.
    /// Transitions immediately to [`MonitoringLifecycleState::Stopped`] if no
    /// scan is currently in flight.
    pub fn begin_shutdown(&self) -> MonitoringLifecycleState {
        let mut guard = self
            .control
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if guard.lifecycle == MonitoringLifecycleState::Running {
            guard.lifecycle = if guard.in_flight {
                MonitoringLifecycleState::ShuttingDown
            } else {
                MonitoringLifecycleState::Stopped
            };
            self.idle.notify_all();
        }
        guard.lifecycle
    }

    /// Begins shutdown and waits until any single in-flight scan completes.
    pub fn shutdown_and_wait(&self) -> MonitoringLifecycleState {
        let mut guard = self
            .control
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if guard.lifecycle == MonitoringLifecycleState::Running {
            guard.lifecycle = if guard.in_flight {
                MonitoringLifecycleState::ShuttingDown
            } else {
                MonitoringLifecycleState::Stopped
            };
        }
        while guard.in_flight {
            guard = self
                .idle
                .wait(guard)
                .unwrap_or_else(|poisoned| poisoned.into_inner());
        }
        guard.lifecycle = MonitoringLifecycleState::Stopped;
        guard.lifecycle
    }
}

impl<S: ProcessSource> MonitoringCoordinator<S> {
    fn acquire_in_flight(&self) -> Result<(), MonitoringRefreshError<S::Error>> {
        let mut guard = self
            .control
            .lock()
            .map_err(|_| MonitoringRefreshError::LockPoisoned)?;
        if guard.lifecycle != MonitoringLifecycleState::Running {
            return Err(MonitoringRefreshError::ShuttingDown);
        }
        if guard.in_flight {
            return Err(MonitoringRefreshError::RefreshInProgress);
        }
        guard.in_flight = true;
        Ok(())
    }

    fn execute_admitted(&self) -> Result<Arc<ProcessSnapshot>, MonitoringRefreshError<S::Error>> {
        let published = {
            let mut application = self
                .application
                .lock()
                .map_err(|_| MonitoringRefreshError::LockPoisoned)?;
            let snapshot = application
                .refresh()
                .map_err(MonitoringRefreshError::Refresh)?;
            Arc::new(snapshot.clone())
        };

        {
            let mut latest = self
                .latest_snapshot
                .write()
                .map_err(|_| MonitoringRefreshError::LockPoisoned)?;
            *latest = Some(Arc::clone(&published));
        }

        Ok(published)
    }

    /// Admits at most one refresh before scheduling off-thread work. Overlapping
    /// requests are rejected immediately with
    /// [`MonitoringRefreshError::RefreshInProgress`], and post-shutdown requests
    /// are rejected with [`MonitoringRefreshError::ShuttingDown`].
    pub fn try_begin_refresh(
        self: &Arc<Self>,
    ) -> Result<RefreshPermit<S>, MonitoringRefreshError<S::Error>> {
        self.acquire_in_flight()?;
        Ok(RefreshPermit {
            coordinator: Arc::clone(self),
        })
    }

    /// Executes at most one scan in flight. Overlapping refreshes are rejected
    /// immediately with [`MonitoringRefreshError::RefreshInProgress`], and
    /// refreshes requested after shutdown begins are rejected with
    /// [`MonitoringRefreshError::ShuttingDown`].
    pub fn refresh(&self) -> Result<Arc<ProcessSnapshot>, MonitoringRefreshError<S::Error>> {
        self.acquire_in_flight()?;
        let _in_flight_guard = InFlightGuard {
            control: &self.control,
            idle: &self.idle,
        };
        self.execute_admitted()
    }
}

#[cfg(test)]
mod tests {
    use std::collections::VecDeque;
    use std::sync::mpsc;
    use std::sync::{Arc, Barrier};
    use std::thread;

    use super::*;
    use crate::{Metric, MetricStatus, ProcessIdentity, ProcessObservation, ProcessScan};

    #[derive(Debug, Eq, PartialEq)]
    struct ControlledError(&'static str);

    impl Display for ControlledError {
        fn fmt(&self, formatter: &mut Formatter<'_>) -> std::fmt::Result {
            formatter.write_str(self.0)
        }
    }

    impl Error for ControlledError {}

    fn sample_scan(sampled_at_unix_ms: u64, pid: u32) -> ProcessScan {
        let row = ProcessObservation::new(
            ProcessIdentity::from_filetime_ticks(pid, Some(100)),
            Some("worker.exe".to_owned()),
            Metric::unknown(MetricStatus::WaitingForSecondSample),
            Metric::unknown(MetricStatus::Unavailable),
        );
        ProcessScan::new(sampled_at_unix_ms, true, vec![row]).expect("valid controlled scan")
    }

    struct BlockingSource {
        outcomes: VecDeque<Result<ProcessScan, ControlledError>>,
        on_scan_entered: Option<mpsc::Sender<()>>,
        release_scan: Option<mpsc::Receiver<()>>,
    }

    impl ProcessSource for BlockingSource {
        type Error = ControlledError;

        fn scan(&mut self) -> Result<ProcessScan, Self::Error> {
            if let Some(entered) = self.on_scan_entered.take() {
                let _ = entered.send(());
            }
            if let Some(release) = self.release_scan.take() {
                let _ = release.recv();
            }
            self.outcomes
                .pop_front()
                .unwrap_or(Err(ControlledError("exhausted")))
        }
    }

    #[test]
    fn concurrent_refresh_is_rejected_and_snapshot_reads_stay_unblocked() {
        let (entered_tx, entered_rx) = mpsc::channel();
        let (release_tx, release_rx) = mpsc::channel();
        let mut app = ProcessApplication::new(BlockingSource {
            outcomes: VecDeque::from([Ok(sample_scan(1_000, 100)), Ok(sample_scan(2_000, 101))]),
            on_scan_entered: None,
            release_scan: None,
        });
        app.refresh().expect("initial snapshot succeeds");

        // Replace with a blocking second scan via a fresh coordinator seeded with sequence 1.
        let mut seeded_outcomes = VecDeque::from([Ok(sample_scan(2_000, 101))]);
        let mut app = ProcessApplication::new(BlockingSource {
            outcomes: VecDeque::from([
                Ok(sample_scan(1_000, 100)),
                seeded_outcomes.pop_front().unwrap(),
            ]),
            on_scan_entered: None,
            release_scan: None,
        });
        app.refresh().expect("seed snapshot");
        // Re-arm blocking channel on the next scan.
        // Construct directly with a two-step blocking source where only scan #2 blocks.
        struct SecondScanBlocks {
            calls: usize,
            entered: Option<mpsc::Sender<()>>,
            release: Option<mpsc::Receiver<()>>,
        }
        impl ProcessSource for SecondScanBlocks {
            type Error = ControlledError;
            fn scan(&mut self) -> Result<ProcessScan, Self::Error> {
                self.calls += 1;
                if self.calls == 2 {
                    if let Some(tx) = self.entered.take() {
                        let _ = tx.send(());
                    }
                    if let Some(rx) = self.release.take() {
                        let _ = rx.recv();
                    }
                }
                Ok(sample_scan(
                    self.calls as u64 * 1_000,
                    100 + self.calls as u32,
                ))
            }
        }

        let mut seeded = ProcessApplication::new(SecondScanBlocks {
            calls: 0,
            entered: Some(entered_tx),
            release: Some(release_rx),
        });
        seeded.refresh().expect("initial seed scan");
        let coordinator = Arc::new(MonitoringCoordinator::new(seeded));

        let worker_coord = Arc::clone(&coordinator);
        let worker = thread::spawn(move || worker_coord.refresh());

        entered_rx.recv().expect("scan #2 entered");

        // Snapshot read succeeds immediately while scan #2 is blocked.
        let during_scan = coordinator
            .latest_snapshot()
            .expect("read lock succeeds")
            .expect("initial snapshot present");
        assert_eq!(during_scan.sequence(), 1);
        assert_eq!(during_scan.sampled_at_unix_ms(), 1_000);

        // Concurrent refresh is rejected immediately with backpressure.
        let overlap = coordinator.refresh();
        assert!(matches!(
            overlap,
            Err(MonitoringRefreshError::RefreshInProgress)
        ));

        release_tx.send(()).expect("release scan #2");
        let refreshed = worker
            .join()
            .expect("worker thread")
            .expect("scan #2 succeeds");
        assert_eq!(refreshed.sequence(), 2);
        assert_eq!(refreshed.sampled_at_unix_ms(), 2_000);
        assert_eq!(
            coordinator.latest_snapshot().unwrap().unwrap().sequence(),
            2
        );
    }

    #[test]
    fn failure_preserves_latest_snapshot_and_subsequent_refresh_recovers() {
        let app = ProcessApplication::new(BlockingSource {
            outcomes: VecDeque::from([
                Ok(sample_scan(1_000, 100)),
                Err(ControlledError("transient failure")),
                Ok(sample_scan(3_000, 102)),
            ]),
            on_scan_entered: None,
            release_scan: None,
        });
        let coordinator = MonitoringCoordinator::new(app);

        let first = coordinator.refresh().expect("first refresh");
        assert_eq!(first.sequence(), 1);

        let err = coordinator
            .refresh()
            .expect_err("second refresh fails cleanly");
        assert!(matches!(
            err,
            MonitoringRefreshError::Refresh(RefreshError::Source(ControlledError(
                "transient failure"
            )))
        ));
        assert_eq!(
            coordinator.latest_snapshot().unwrap().unwrap().sequence(),
            1,
            "latest accepted snapshot must survive failure",
        );

        let recovered = coordinator.refresh().expect("third refresh recovers");
        assert_eq!(recovered.sequence(), 2);
        assert_eq!(recovered.sampled_at_unix_ms(), 3_000);
    }

    #[test]
    fn shutdown_during_idle_stops_immediately_and_rejects_new_refreshes() {
        let app = ProcessApplication::new(BlockingSource {
            outcomes: VecDeque::from([Ok(sample_scan(1_000, 100))]),
            on_scan_entered: None,
            release_scan: None,
        });
        let coordinator = MonitoringCoordinator::new(app);
        assert_eq!(
            coordinator.lifecycle_state(),
            MonitoringLifecycleState::Running
        );

        assert_eq!(
            coordinator.shutdown_and_wait(),
            MonitoringLifecycleState::Stopped
        );
        assert_eq!(
            coordinator.lifecycle_state(),
            MonitoringLifecycleState::Stopped
        );
        assert!(matches!(
            coordinator.refresh(),
            Err(MonitoringRefreshError::ShuttingDown)
        ));
    }

    #[test]
    fn shutdown_during_inflight_scan_blocks_new_work_and_waits_for_completion() {
        let (entered_tx, entered_rx) = mpsc::channel();
        let (release_tx, release_rx) = mpsc::channel();
        let coordinator = Arc::new(MonitoringCoordinator::new(ProcessApplication::new(
            BlockingSource {
                outcomes: VecDeque::from([Ok(sample_scan(1_000, 100))]),
                on_scan_entered: Some(entered_tx),
                release_scan: Some(release_rx),
            },
        )));

        let refresh_coord = Arc::clone(&coordinator);
        let refresh_thread = thread::spawn(move || refresh_coord.refresh());

        entered_rx.recv().expect("in-flight scan entered");

        assert_eq!(
            coordinator.begin_shutdown(),
            MonitoringLifecycleState::ShuttingDown
        );
        assert!(matches!(
            coordinator.refresh(),
            Err(MonitoringRefreshError::ShuttingDown)
        ));

        let barrier = Arc::new(Barrier::new(2));
        let shutdown_coord = Arc::clone(&coordinator);
        let shutdown_barrier = Arc::clone(&barrier);
        let shutdown_thread = thread::spawn(move || {
            shutdown_barrier.wait();
            shutdown_coord.shutdown_and_wait()
        });

        barrier.wait();
        release_tx.send(()).expect("release in-flight scan");

        let scan_result = refresh_thread.join().expect("refresh thread");
        assert_eq!(scan_result.expect("in-flight scan finishes").sequence(), 1);
        assert_eq!(
            shutdown_thread.join().expect("shutdown thread"),
            MonitoringLifecycleState::Stopped
        );
        assert_eq!(
            coordinator.lifecycle_state(),
            MonitoringLifecycleState::Stopped
        );
        assert!(matches!(
            coordinator.refresh(),
            Err(MonitoringRefreshError::ShuttingDown)
        ));
    }

    #[test]
    fn dropped_permit_releases_admission_and_completes_pending_shutdown() {
        let coordinator = Arc::new(MonitoringCoordinator::new(ProcessApplication::new(
            BlockingSource {
                outcomes: VecDeque::from([Ok(sample_scan(1_000, 100))]),
                on_scan_entered: None,
                release_scan: None,
            },
        )));

        let permit = coordinator
            .try_begin_refresh()
            .expect("first admission succeeds");
        assert!(matches!(
            coordinator.try_begin_refresh(),
            Err(MonitoringRefreshError::RefreshInProgress)
        ));
        assert_eq!(
            coordinator.begin_shutdown(),
            MonitoringLifecycleState::ShuttingDown
        );

        // Dropping the permit without executing simulates a scheduling failure.
        drop(permit);
        assert_eq!(
            coordinator.lifecycle_state(),
            MonitoringLifecycleState::Stopped
        );
        assert!(matches!(
            coordinator.try_begin_refresh(),
            Err(MonitoringRefreshError::ShuttingDown)
        ));
    }

    #[test]
    fn panicking_scan_releases_admission_and_unblocks_shutdown() {
        struct PanickingSource;
        impl ProcessSource for PanickingSource {
            type Error = ControlledError;
            fn scan(&mut self) -> Result<ProcessScan, Self::Error> {
                panic!("simulated scan panic");
            }
        }

        let coordinator = Arc::new(MonitoringCoordinator::new(ProcessApplication::new(
            PanickingSource,
        )));
        let permit = coordinator.try_begin_refresh().expect("admission succeeds");

        let join = thread::spawn(move || permit.execute()).join();
        assert!(join.is_err(), "simulated scan panic unwinds worker thread");

        // Admission was released on unwind, so shutdown completes without hanging.
        assert_eq!(
            coordinator.shutdown_and_wait(),
            MonitoringLifecycleState::Stopped
        );
        assert!(
            matches!(coordinator.latest_snapshot(), Ok(None)),
            "latest_snapshot lock remains unpoisoned"
        );
    }
}
