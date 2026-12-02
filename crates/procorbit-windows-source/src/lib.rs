//! Windows-owned, read-only process collection for the platform-independent core.
//!
//! This crate is intentionally not connected to the desktop fixture or runtime.

#[cfg(windows)]
mod windows;

#[cfg(windows)]
pub use windows::{WindowsProcessSource, WindowsProcessSourceError};
