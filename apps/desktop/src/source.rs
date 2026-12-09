//! Shared desktop composition for the core process-source boundary.
//!
//! The fixture entrypoint supplies `FixtureProcessSource`. On Windows, the
//! existing Windows source is checked against this same composition and
//! `MonitoringCoordinator` `Send + Sync` boundary at build time, but is not
//! constructed or scanned by the fixture runtime. Live activation fails closed.

use std::fmt::{Display, Formatter};

use procorbit_core::{MonitoringCoordinator, ProcessApplication, ProcessSource};

use crate::fixture::{FixtureCoordinator, initialized_coordinator};

pub(crate) fn application_for<S: ProcessSource>(source: S) -> ProcessApplication<S> {
    ProcessApplication::new(source)
}

pub(crate) fn coordinator_for<S: ProcessSource>(source: S) -> MonitoringCoordinator<S> {
    MonitoringCoordinator::new(application_for(source))
}

#[cfg(windows)]
const _: fn(
    procorbit_windows_source::WindowsProcessSource,
) -> ProcessApplication<procorbit_windows_source::WindowsProcessSource> =
    application_for::<procorbit_windows_source::WindowsProcessSource>;

#[cfg(windows)]
const _: fn(
    procorbit_windows_source::WindowsProcessSource,
) -> MonitoringCoordinator<procorbit_windows_source::WindowsProcessSource> =
    coordinator_for::<procorbit_windows_source::WindowsProcessSource>;

#[cfg(windows)]
const fn assert_send_sync<T: Send + Sync>() {}

#[cfg(windows)]
const _: () =
    assert_send_sync::<MonitoringCoordinator<procorbit_windows_source::WindowsProcessSource>>();

/// Explicit runtime source selection boundary. Live Windows collection is not
/// authorized and remains unreachable through launch arguments or IPC.
#[allow(dead_code)]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum RuntimeSourceMode {
    FixtureOnly,
    WindowsReadOnlyUnauthorized,
}

#[allow(dead_code)]
#[derive(Clone, Debug, Eq, PartialEq)]
pub(crate) enum RuntimeActivationError {
    LiveCollectionUnauthorized,
    FixtureInitialization(String),
}

impl Display for RuntimeActivationError {
    fn fmt(&self, formatter: &mut Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::LiveCollectionUnauthorized => {
                formatter.write_str("live Windows process collection is not authorized")
            }
            Self::FixtureInitialization(error) => {
                write!(formatter, "fixture initialization failed: {error}")
            }
        }
    }
}

#[allow(dead_code)]
pub(crate) fn activate_runtime_source(
    mode: RuntimeSourceMode,
) -> Result<FixtureCoordinator, RuntimeActivationError> {
    match mode {
        RuntimeSourceMode::FixtureOnly => {
            initialized_coordinator().map_err(RuntimeActivationError::FixtureInitialization)
        }
        RuntimeSourceMode::WindowsReadOnlyUnauthorized => {
            Err(RuntimeActivationError::LiveCollectionUnauthorized)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{
        RuntimeActivationError, RuntimeSourceMode, activate_runtime_source, coordinator_for,
    };
    use crate::fixture::initialized_monitor;

    #[test]
    fn desktop_default_uses_the_synthetic_fixture_through_shared_boundary() {
        let application = initialized_monitor().expect("fixture initialization succeeds");
        let snapshot = application
            .state()
            .snapshot()
            .expect("fixture initialization stores its snapshot");

        assert_eq!(snapshot.sequence(), 2);
        assert!(!snapshot.is_complete());
        assert!(
            snapshot
                .processes()
                .iter()
                .any(|process| process.identity().pid() == 4_200)
        );
    }

    #[test]
    fn live_windows_activation_fails_closed_while_fixture_mode_succeeds() {
        let denied = activate_runtime_source(RuntimeSourceMode::WindowsReadOnlyUnauthorized);
        assert!(matches!(
            denied,
            Err(RuntimeActivationError::LiveCollectionUnauthorized)
        ));

        let fixture = activate_runtime_source(RuntimeSourceMode::FixtureOnly)
            .expect("fixture activation succeeds");
        let snapshot = fixture
            .latest_snapshot()
            .expect("snapshot read succeeds")
            .expect("initial fixture snapshot present");
        assert_eq!(snapshot.sequence(), 2);
    }

    #[test]
    fn coordinator_for_composes_without_duplicate_synchronization() {
        let _ = coordinator_for::<crate::fixture::FixtureProcessSource>;
    }
}
