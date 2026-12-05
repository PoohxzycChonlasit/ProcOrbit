//! Shared desktop composition for the core process-source boundary.
//!
//! The fixture entrypoint supplies `FixtureProcessSource`. On Windows, the
//! existing Windows source is checked against this same composition at build
//! time, but is not constructed or scanned by the fixture runtime.

use procorbit_core::{ProcessApplication, ProcessSource};

pub(crate) fn application_for<S: ProcessSource>(source: S) -> ProcessApplication<S> {
    ProcessApplication::new(source)
}

#[cfg(windows)]
const _: fn(
    procorbit_windows_source::WindowsProcessSource,
) -> ProcessApplication<procorbit_windows_source::WindowsProcessSource> =
    application_for::<procorbit_windows_source::WindowsProcessSource>;

#[cfg(test)]
mod tests {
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
}
