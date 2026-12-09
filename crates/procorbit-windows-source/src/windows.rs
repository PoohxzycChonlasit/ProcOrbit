use std::collections::HashSet;
use std::error::Error;
use std::fmt::{Display, Formatter};
use std::mem::size_of;
use std::ptr::NonNull;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use procorbit_core::{
    ApplicationIdentity, ApplicationIdentityEvidence, ApplicationIdentityEvidenceKind,
    ClockDomainId, CpuCounterSample, CpuCounterUnit, CpuNormalizationBasis, HostCpuCounterSample,
    HostMemorySample, HostMetricsObservation, HostMetricsProvenance, MemoryBytes, Metric,
    MetricStatus, MonotonicTimestamp, ProcessIdentity, ProcessObservation, ProcessScan,
    ProcessSource, ScanError,
};
use windows_sys::Win32::Foundation::{
    APPMODEL_ERROR_NO_APPLICATION, CloseHandle, ERROR_ACCESS_DENIED, ERROR_INVALID_PARAMETER,
    ERROR_SUCCESS, FILETIME, GetLastError, HANDLE,
};
use windows_sys::Win32::Storage::Packaging::Appx::{
    APPLICATION_USER_MODEL_ID_MAX_LENGTH, GetApplicationUserModelId,
};
use windows_sys::Win32::System::ProcessStatus::{
    K32EnumProcesses, K32GetProcessMemoryInfo, PROCESS_MEMORY_COUNTERS, PROCESS_MEMORY_COUNTERS_EX,
};
use windows_sys::Win32::System::SystemInformation::{GlobalMemoryStatusEx, MEMORYSTATUSEX};
use windows_sys::Win32::System::Threading::{
    ALL_PROCESSOR_GROUPS, GetActiveProcessorCount, GetActiveProcessorGroupCount, GetProcessTimes,
    GetSystemTimes, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION, QueryFullProcessImageNameW,
};

const INITIAL_PID_CAPACITY: usize = 64;
const MAX_PID_CAPACITY: usize = 1_048_576;
const MAX_ENUMERATION_ATTEMPTS: usize = 15;
const MAX_IMAGE_PATH_CHARS: usize = 32_768;

static NEXT_CLOCK_DOMAIN: AtomicU64 = AtomicU64::new(1);

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum ApiFailureKind {
    AccessDenied,
    ProcessGone,
    Unavailable,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
struct ApiFailure {
    kind: ApiFailureKind,
    code: u32,
}

impl ApiFailure {
    fn from_code(code: u32) -> Self {
        let kind = match code {
            ERROR_ACCESS_DENIED => ApiFailureKind::AccessDenied,
            ERROR_INVALID_PARAMETER => ApiFailureKind::ProcessGone,
            _ => ApiFailureKind::Unavailable,
        };
        Self { kind, code }
    }

    const fn invalid_reading() -> Self {
        Self {
            kind: ApiFailureKind::Unavailable,
            code: 0,
        }
    }

    const fn metric_status(self) -> MetricStatus {
        match self.kind {
            ApiFailureKind::AccessDenied => MetricStatus::AccessDenied,
            ApiFailureKind::ProcessGone | ApiFailureKind::Unavailable => MetricStatus::Unavailable,
        }
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
struct RawProcessTimes {
    creation_filetime_ticks: u64,
    kernel_time_100ns: u64,
    user_time_100ns: u64,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
struct RawMemoryCounters {
    working_set_bytes: u64,
    private_commit_bytes: u64,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
struct RawSystemTimes {
    idle_100ns: u64,
    kernel_100ns: u64,
    user_100ns: u64,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
struct RawGlobalMemory {
    total_phys_bytes: u64,
    avail_phys_bytes: u64,
}

/// Narrow OS boundary. Tests provide deterministic values here and never call
/// `WindowsProcessSource::scan`, so they cannot enumerate the host process list.
trait WindowsApi {
    type Handle;

    fn enumerate_process_ids(&mut self, buffer: &mut [u32]) -> Result<u32, ApiFailure>;
    fn open_process(&mut self, pid: u32) -> Result<Self::Handle, ApiFailure>;
    fn process_times(&mut self, handle: &Self::Handle) -> Result<RawProcessTimes, ApiFailure>;
    fn memory_counters(&mut self, handle: &Self::Handle) -> Result<RawMemoryCounters, ApiFailure>;
    fn application_user_model_id(
        &mut self,
        handle: &Self::Handle,
    ) -> Result<Option<String>, ApiFailure>;
    fn image_basename(&mut self, handle: &Self::Handle) -> Option<String>;
    fn active_processor_count(&mut self) -> u32;
    fn system_times(&mut self) -> Result<RawSystemTimes, ApiFailure> {
        Err(ApiFailure::invalid_reading())
    }
    fn active_processor_group_count(&mut self) -> u16 {
        1
    }
    fn global_memory_status(&mut self) -> Result<RawGlobalMemory, ApiFailure> {
        Err(ApiFailure::invalid_reading())
    }
    fn monotonic_timestamp_ns(&mut self) -> Option<u64>;
    fn wall_timestamp_unix_ms(&mut self) -> Option<u64>;
}

/// Read-only process source. Keep one instance for a sampling stream so its
/// monotonic origin and clock-domain identity remain stable across scans.
pub struct WindowsProcessSource {
    api: SystemWindowsApi,
    clock_domain: ClockDomainId,
}

impl WindowsProcessSource {
    pub fn new() -> Result<Self, WindowsProcessSourceError> {
        let domain = NEXT_CLOCK_DOMAIN
            .fetch_update(Ordering::Relaxed, Ordering::Relaxed, |next| {
                next.checked_add(1)
            })
            .map_err(|_| WindowsProcessSourceError::ClockDomainExhausted)?;
        Ok(Self {
            api: SystemWindowsApi::new(),
            clock_domain: ClockDomainId::new(domain),
        })
    }
}

impl ProcessSource for WindowsProcessSource {
    type Error = WindowsProcessSourceError;

    fn scan(&mut self) -> Result<ProcessScan, Self::Error> {
        collect_scan(&mut self.api, self.clock_domain)
    }
}

#[derive(Debug)]
pub enum WindowsProcessSourceError {
    EnumerationFailed(u32),
    InvalidEnumerationResult,
    WallClockUnavailable,
    ClockDomainExhausted,
    InvalidScan(ScanError),
}

impl Display for WindowsProcessSourceError {
    fn fmt(&self, formatter: &mut Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::EnumerationFailed(code) => {
                write!(formatter, "process enumeration failed ({code})")
            }
            Self::InvalidEnumerationResult => {
                formatter.write_str("process enumeration returned an invalid byte count")
            }
            Self::WallClockUnavailable => {
                formatter.write_str("wall-clock sample time is unavailable")
            }
            Self::ClockDomainExhausted => {
                formatter.write_str("monotonic clock-domain identifiers are exhausted")
            }
            Self::InvalidScan(error) => write!(formatter, "process scan was invalid: {error}"),
        }
    }
}

impl Error for WindowsProcessSourceError {}

fn collect_scan<A: WindowsApi>(
    api: &mut A,
    clock_domain: ClockDomainId,
) -> Result<ProcessScan, WindowsProcessSourceError> {
    let (pids, mut complete) = enumerate_pids(api)?;
    let mut seen = HashSet::with_capacity(pids.len());
    let mut observations = Vec::with_capacity(pids.len());

    for pid in pids {
        // PID 0 is the System Idle pseudo-process and cannot be opened.
        if pid == 0 {
            continue;
        }
        if !seen.insert(pid) {
            complete = false;
            continue;
        }

        match api.open_process(pid) {
            Ok(handle) => observations.push(observe_process(api, handle, pid, clock_domain)),
            Err(failure) if failure.kind == ApiFailureKind::ProcessGone => {
                // The process ended after enumeration; a complete PID scan is
                // still complete for the time at which it was enumerated.
            }
            Err(failure) => observations.push(unavailable_process(
                pid,
                failure.metric_status(),
                api.wall_timestamp_unix_ms(),
            )),
        }
    }

    let host_metrics = observe_host_metrics(api, clock_domain);
    let sampled_at_unix_ms = api
        .wall_timestamp_unix_ms()
        .ok_or(WindowsProcessSourceError::WallClockUnavailable)?;
    ProcessScan::new(sampled_at_unix_ms, complete, observations)
        .map(|scan| scan.with_host_metrics(host_metrics))
        .map_err(WindowsProcessSourceError::InvalidScan)
}

fn observe_host_metrics<A: WindowsApi>(
    api: &mut A,
    clock_domain: ClockDomainId,
) -> HostMetricsObservation {
    let cpu_counter = match api.system_times() {
        Ok(times) => {
            let cpu_monotonic = api.monotonic_timestamp_ns();
            let cpu_wall = api.wall_timestamp_unix_ms();
            let group_count = api.active_processor_group_count();
            match (cpu_monotonic, cpu_wall) {
                (Some(monotonic_ns), Some(wall_ms)) => {
                    match HostCpuCounterSample::new(
                        times.idle_100ns,
                        times.kernel_100ns,
                        times.user_100ns,
                        MonotonicTimestamp::new(clock_domain, monotonic_ns),
                        group_count,
                    ) {
                        Some(sample) => Metric::measured(sample, wall_ms),
                        None => Metric::unknown_at(MetricStatus::Unavailable, wall_ms),
                    }
                }
                (_, wall) => unknown_metric(MetricStatus::Unavailable, wall),
            }
        }
        Err(failure) => Metric::unknown(failure.metric_status()),
    };

    let memory = match api.global_memory_status() {
        Ok(raw) => match api.wall_timestamp_unix_ms() {
            Some(wall_ms) => {
                match HostMemorySample::new(raw.total_phys_bytes, raw.avail_phys_bytes) {
                    Some(sample) => Metric::measured(sample, wall_ms),
                    None => Metric::unknown_at(MetricStatus::Unavailable, wall_ms),
                }
            }
            None => Metric::unknown(MetricStatus::Unavailable),
        },
        Err(failure) => Metric::unknown(failure.metric_status()),
    };

    HostMetricsObservation::new(HostMetricsProvenance::WindowsSystemApi, cpu_counter, memory)
}

fn enumerate_pids<A: WindowsApi>(
    api: &mut A,
) -> Result<(Vec<u32>, bool), WindowsProcessSourceError> {
    let mut capacity = INITIAL_PID_CAPACITY;
    let mut last_pids = Vec::new();

    for attempt in 0..MAX_ENUMERATION_ATTEMPTS {
        let capacity_bytes = capacity
            .checked_mul(size_of::<u32>())
            .and_then(|bytes| u32::try_from(bytes).ok())
            .ok_or(WindowsProcessSourceError::InvalidEnumerationResult)?;
        let mut buffer = vec![0_u32; capacity];
        let bytes_returned = api
            .enumerate_process_ids(&mut buffer)
            .map_err(|failure| WindowsProcessSourceError::EnumerationFailed(failure.code))?;

        if bytes_returned > capacity_bytes || bytes_returned as usize % size_of::<u32>() != 0 {
            return Err(WindowsProcessSourceError::InvalidEnumerationResult);
        }
        let count = bytes_returned as usize / size_of::<u32>();
        last_pids.clear();
        last_pids.extend_from_slice(&buffer[..count]);

        // Windows gives no explicit truncation flag. An exact fill is
        // ambiguous and must be retried with a larger bounded buffer.
        if bytes_returned < capacity_bytes {
            return Ok((last_pids, true));
        }
        if attempt + 1 == MAX_ENUMERATION_ATTEMPTS || capacity == MAX_PID_CAPACITY {
            return Ok((last_pids, false));
        }
        capacity = capacity
            .checked_mul(2)
            .unwrap_or(MAX_PID_CAPACITY)
            .min(MAX_PID_CAPACITY);
    }

    Ok((last_pids, false))
}

fn observe_process<A: WindowsApi>(
    api: &mut A,
    handle: A::Handle,
    pid: u32,
    clock_domain: ClockDomainId,
) -> ProcessObservation {
    // Identity and cumulative CPU counters are read from this same owned
    // process handle. The monotonic timestamp is captured immediately after
    // the counter read, not once for the whole sequential scan.
    let times = api.process_times(&handle);
    let monotonic_ns = times
        .as_ref()
        .ok()
        .and_then(|_| api.monotonic_timestamp_ns());
    let logical_cpus = times
        .as_ref()
        .ok()
        .map(|_| api.active_processor_count())
        .unwrap_or(0);
    let cpu_wall_time = api.wall_timestamp_unix_ms();
    let creation_ticks = times
        .as_ref()
        .ok()
        .map(|value| value.creation_filetime_ticks)
        .filter(|ticks| *ticks != 0);
    let identity = ProcessIdentity::from_filetime_ticks(pid, creation_ticks);
    let application_identity_evidence = if identity.is_verified() {
        api.application_user_model_id(&handle)
            .ok()
            .flatten()
            .and_then(|value| application_identity_from_user_model_id(&value))
            .map(|application| {
                vec![ApplicationIdentityEvidence::new(
                    identity,
                    application,
                    ApplicationIdentityEvidenceKind::ExplicitWindowsAumid,
                )]
            })
            .unwrap_or_default()
    } else {
        Vec::new()
    };
    let cpu = cpu_metric(
        times,
        monotonic_ns,
        logical_cpus,
        clock_domain,
        cpu_wall_time,
    );

    let memory = api.memory_counters(&handle);
    let memory_wall_time = api.wall_timestamp_unix_ms();
    let (rss, private_commit) = memory_metrics(memory, memory_wall_time);
    let name = api.image_basename(&handle).filter(|name| is_basename(name));
    ProcessObservation::new(identity, name, cpu, rss)
        .with_application_identity_evidence(application_identity_evidence)
        .with_private_working_set(Metric::unknown(MetricStatus::Unavailable))
        .with_private_commit(private_commit)
    // `ProcessObservation::new` intentionally leaves parent evidence unknown.
    // K32EnumProcesses provides no lifetime-safe ancestry evidence.
}

fn cpu_metric(
    times: Result<RawProcessTimes, ApiFailure>,
    monotonic_ns: Option<u64>,
    logical_cpu_count: u32,
    clock_domain: ClockDomainId,
    wall_time: Option<u64>,
) -> Metric<CpuCounterSample> {
    let times = match times {
        Ok(times) => times,
        Err(failure) => return unknown_metric(failure.metric_status(), wall_time),
    };
    let Some(monotonic_ns) = monotonic_ns else {
        return unknown_metric(MetricStatus::Unavailable, wall_time);
    };
    let Some(cpu_time_100ns) = times.kernel_time_100ns.checked_add(times.user_time_100ns) else {
        return unknown_metric(MetricStatus::Unavailable, wall_time);
    };
    let Some(normalization) = CpuNormalizationBasis::new(logical_cpu_count) else {
        return unknown_metric(MetricStatus::Unavailable, wall_time);
    };
    let Some(wall_time) = wall_time else {
        return Metric::unknown(MetricStatus::Unavailable);
    };

    Metric::measured(
        CpuCounterSample::new(
            cpu_time_100ns,
            CpuCounterUnit::hundred_nanoseconds(),
            MonotonicTimestamp::new(clock_domain, monotonic_ns),
            normalization,
        ),
        wall_time,
    )
}

fn memory_metrics(
    memory: Result<RawMemoryCounters, ApiFailure>,
    wall_time: Option<u64>,
) -> (Metric<MemoryBytes>, Metric<MemoryBytes>) {
    match memory {
        Ok(counters) => match wall_time {
            Some(sampled_at) => (
                Metric::measured(MemoryBytes::new(counters.working_set_bytes), sampled_at),
                Metric::measured(MemoryBytes::new(counters.private_commit_bytes), sampled_at),
            ),
            None => (
                Metric::unknown(MetricStatus::Unavailable),
                Metric::unknown(MetricStatus::Unavailable),
            ),
        },
        Err(failure) => (
            unknown_metric(failure.metric_status(), wall_time),
            unknown_metric(failure.metric_status(), wall_time),
        ),
    }
}

fn unavailable_process(
    pid: u32,
    status: MetricStatus,
    wall_time: Option<u64>,
) -> ProcessObservation {
    ProcessObservation::new(
        ProcessIdentity::from_filetime_ticks(pid, None),
        None,
        unknown_metric(status, wall_time),
        unknown_metric(status, wall_time),
    )
    .with_private_working_set(Metric::unknown(MetricStatus::Unavailable))
    .with_private_commit(unknown_metric(status, wall_time))
}

fn unknown_metric<T>(status: MetricStatus, wall_time: Option<u64>) -> Metric<T> {
    match wall_time {
        Some(sampled_at) => Metric::unknown_at(status, sampled_at),
        None => Metric::unknown(status),
    }
}

fn is_basename(value: &str) -> bool {
    !value.is_empty() && !value.contains(['\\', '/']) && !value.contains('\0')
}

fn filetime_ticks(value: FILETIME) -> u64 {
    (u64::from(value.dwHighDateTime) << 32) | u64::from(value.dwLowDateTime)
}

fn duration_as_monotonic_ns(duration: Duration) -> Option<u64> {
    u64::try_from(duration.as_nanos()).ok()
}

fn system_time_unix_ms(time: SystemTime) -> Option<u64> {
    let duration = time.duration_since(UNIX_EPOCH).ok()?;
    u64::try_from(duration.as_millis()).ok()
}

fn basename_from_utf16_path(path: &[u16]) -> Option<String> {
    let end = path
        .iter()
        .position(|unit| *unit == 0)
        .unwrap_or(path.len());
    let path = &path[..end];
    let start = path
        .iter()
        .rposition(|unit| *unit == u16::from(b'\\') || *unit == u16::from(b'/'))
        .map_or(0, |index| index + 1);
    let basename = String::from_utf16(&path[start..]).ok()?;
    is_basename(&basename).then_some(basename)
}

fn application_user_model_id_from_buffer(buffer: &[u16], length: u32) -> Option<String> {
    let length = usize::try_from(length).ok()?;
    if length < 2
        || length > APPLICATION_USER_MODEL_ID_MAX_LENGTH as usize
        || length > buffer.len()
        || buffer[length - 1] != 0
    {
        return None;
    }
    let id = &buffer[..length - 1];
    if id.contains(&0) {
        return None;
    }
    let id = String::from_utf16(id).ok()?;
    is_valid_application_user_model_id(&id).then_some(id)
}

fn is_valid_application_user_model_id(value: &str) -> bool {
    let Some((package_family, application)) = value.split_once('!') else {
        return false;
    };
    !package_family.is_empty()
        && !application.is_empty()
        && !application.contains('!')
        && !value
            .chars()
            .any(|character| character.is_control() || matches!(character, '/' | '\\' | ':'))
}

fn application_identity_from_user_model_id(value: &str) -> Option<ApplicationIdentity> {
    if !is_valid_application_user_model_id(value) {
        return None;
    }
    ApplicationIdentity::new(
        format!("windows:aumid:{value}"),
        format!("Windows application ({value})"),
    )
}

struct OwnedProcessHandle(NonNull<std::ffi::c_void>);

impl OwnedProcessHandle {
    const fn raw(&self) -> HANDLE {
        self.0.as_ptr()
    }
}

impl Drop for OwnedProcessHandle {
    fn drop(&mut self) {
        // SAFETY: this wrapper is constructed only from a non-null handle
        // returned by OpenProcess and closes it exactly once.
        unsafe {
            CloseHandle(self.raw());
        }
    }
}

struct SystemWindowsApi {
    monotonic_origin: Instant,
    image_path_buffer: Vec<u16>,
}

impl SystemWindowsApi {
    fn new() -> Self {
        Self {
            monotonic_origin: Instant::now(),
            image_path_buffer: vec![0; MAX_IMAGE_PATH_CHARS],
        }
    }
}

impl WindowsApi for SystemWindowsApi {
    type Handle = OwnedProcessHandle;

    fn enumerate_process_ids(&mut self, buffer: &mut [u32]) -> Result<u32, ApiFailure> {
        let bytes = buffer
            .len()
            .checked_mul(size_of::<u32>())
            .and_then(|value| u32::try_from(value).ok())
            .ok_or_else(ApiFailure::invalid_reading)?;
        let mut bytes_returned = 0_u32;
        // SAFETY: the mutable slice is valid for `bytes` writable bytes and
        // `bytes_returned` is a valid output pointer for the duration of call.
        let succeeded =
            unsafe { K32EnumProcesses(buffer.as_mut_ptr(), bytes, &mut bytes_returned) };
        if succeeded == 0 {
            // SAFETY: GetLastError is called immediately after the failed API.
            Err(ApiFailure::from_code(unsafe { GetLastError() }))
        } else {
            Ok(bytes_returned)
        }
    }

    fn open_process(&mut self, pid: u32) -> Result<Self::Handle, ApiFailure> {
        // PROCESS_QUERY_LIMITED_INFORMATION is sufficient for the read-only
        // APIs below. No mutation, VM_READ, inheritance, or debug rights are requested.
        let raw = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) };
        match NonNull::new(raw) {
            Some(handle) => Ok(OwnedProcessHandle(handle)),
            None => {
                // SAFETY: GetLastError is called immediately after OpenProcess fails.
                Err(ApiFailure::from_code(unsafe { GetLastError() }))
            }
        }
    }

    fn process_times(&mut self, handle: &Self::Handle) -> Result<RawProcessTimes, ApiFailure> {
        let mut creation = FILETIME::default();
        let mut exit = FILETIME::default();
        let mut kernel = FILETIME::default();
        let mut user = FILETIME::default();
        // SAFETY: all output pointers refer to initialized FILETIME values and
        // the process handle remains owned and alive for this call.
        let succeeded = unsafe {
            GetProcessTimes(
                handle.raw(),
                &mut creation,
                &mut exit,
                &mut kernel,
                &mut user,
            )
        };
        if succeeded == 0 {
            // SAFETY: GetLastError is called immediately after the failed API.
            return Err(ApiFailure::from_code(unsafe { GetLastError() }));
        }
        Ok(RawProcessTimes {
            creation_filetime_ticks: filetime_ticks(creation),
            kernel_time_100ns: filetime_ticks(kernel),
            user_time_100ns: filetime_ticks(user),
        })
    }

    fn memory_counters(&mut self, handle: &Self::Handle) -> Result<RawMemoryCounters, ApiFailure> {
        let mut counters = PROCESS_MEMORY_COUNTERS_EX::default();
        let bytes = u32::try_from(size_of::<PROCESS_MEMORY_COUNTERS_EX>())
            .map_err(|_| ApiFailure::invalid_reading())?;
        counters.cb = bytes;
        // SAFETY: PROCESS_MEMORY_COUNTERS_EX has the documented prefix layout
        // and `cb` is exactly its writable size; the handle remains owned.
        let succeeded = unsafe {
            K32GetProcessMemoryInfo(
                handle.raw(),
                (&mut counters as *mut PROCESS_MEMORY_COUNTERS_EX)
                    .cast::<PROCESS_MEMORY_COUNTERS>(),
                bytes,
            )
        };
        if succeeded == 0 {
            // SAFETY: GetLastError is called immediately after the failed API.
            return Err(ApiFailure::from_code(unsafe { GetLastError() }));
        }
        let working_set_bytes =
            u64::try_from(counters.WorkingSetSize).map_err(|_| ApiFailure::invalid_reading())?;
        let private_commit_bytes =
            u64::try_from(counters.PrivateUsage).map_err(|_| ApiFailure::invalid_reading())?;
        Ok(RawMemoryCounters {
            working_set_bytes,
            private_commit_bytes,
        })
    }

    fn application_user_model_id(
        &mut self,
        handle: &Self::Handle,
    ) -> Result<Option<String>, ApiFailure> {
        let mut buffer = [0_u16; APPLICATION_USER_MODEL_ID_MAX_LENGTH as usize];
        let mut length = APPLICATION_USER_MODEL_ID_MAX_LENGTH;
        // SAFETY: the fixed UTF-16 buffer has the documented maximum size, the
        // length pointer is valid, and the process handle remains owned.
        let code =
            unsafe { GetApplicationUserModelId(handle.raw(), &mut length, buffer.as_mut_ptr()) };
        let result = match code {
            ERROR_SUCCESS => application_user_model_id_from_buffer(&buffer, length)
                .map(Some)
                .ok_or_else(ApiFailure::invalid_reading),
            APPMODEL_ERROR_NO_APPLICATION => Ok(None),
            code => Err(ApiFailure::from_code(code)),
        };
        buffer.fill(0);
        result
    }

    fn image_basename(&mut self, handle: &Self::Handle) -> Option<String> {
        self.image_path_buffer.fill(0);
        let mut length = u32::try_from(self.image_path_buffer.len()).ok()?;
        // SAFETY: the UTF-16 buffer is writable for `length` code units, and
        // the handle remains owned. The path is reduced to a basename below.
        let succeeded = unsafe {
            QueryFullProcessImageNameW(
                handle.raw(),
                0,
                self.image_path_buffer.as_mut_ptr(),
                &mut length,
            )
        };
        let basename = if succeeded == 0 || length as usize > self.image_path_buffer.len() {
            // Read the OS error immediately; this optional metadata failure is
            // intentionally not logged or exposed.
            let _ = unsafe { GetLastError() };
            None
        } else {
            basename_from_utf16_path(&self.image_path_buffer[..length as usize])
        };
        // The full path is transient only and cleared before returning.
        self.image_path_buffer.fill(0);
        basename
    }

    fn active_processor_count(&mut self) -> u32 {
        // SAFETY: ALL_PROCESSOR_GROUPS is a documented selector and the call
        // has no pointer arguments or memory-safety preconditions.
        unsafe { GetActiveProcessorCount(ALL_PROCESSOR_GROUPS) }
    }

    fn system_times(&mut self) -> Result<RawSystemTimes, ApiFailure> {
        let mut idle = FILETIME {
            dwLowDateTime: 0,
            dwHighDateTime: 0,
        };
        let mut kernel = FILETIME {
            dwLowDateTime: 0,
            dwHighDateTime: 0,
        };
        let mut user = FILETIME {
            dwLowDateTime: 0,
            dwHighDateTime: 0,
        };
        // SAFETY: all three FILETIME out-pointers are valid and writable.
        let succeeded = unsafe { GetSystemTimes(&mut idle, &mut kernel, &mut user) };
        if succeeded == 0 {
            let code = unsafe { GetLastError() };
            return Err(ApiFailure::from_code(code));
        }
        Ok(RawSystemTimes {
            idle_100ns: filetime_ticks(idle),
            kernel_100ns: filetime_ticks(kernel),
            user_100ns: filetime_ticks(user),
        })
    }

    fn active_processor_group_count(&mut self) -> u16 {
        // SAFETY: GetActiveProcessorGroupCount has no pointer arguments or
        // memory-safety preconditions; returns 0 on failure.
        unsafe { GetActiveProcessorGroupCount() }
    }

    fn global_memory_status(&mut self) -> Result<RawGlobalMemory, ApiFailure> {
        let mut status: MEMORYSTATUSEX = unsafe { std::mem::zeroed() };
        status.dwLength = u32::try_from(size_of::<MEMORYSTATUSEX>())
            .map_err(|_| ApiFailure::invalid_reading())?;
        // SAFETY: status is zero-initialized with dwLength set to the exact
        // struct size required by GlobalMemoryStatusEx.
        let succeeded = unsafe { GlobalMemoryStatusEx(&mut status) };
        if succeeded == 0 {
            let code = unsafe { GetLastError() };
            return Err(ApiFailure::from_code(code));
        }
        Ok(RawGlobalMemory {
            total_phys_bytes: status.ullTotalPhys,
            avail_phys_bytes: status.ullAvailPhys,
        })
    }

    fn monotonic_timestamp_ns(&mut self) -> Option<u64> {
        duration_as_monotonic_ns(self.monotonic_origin.elapsed())
    }

    fn wall_timestamp_unix_ms(&mut self) -> Option<u64> {
        system_time_unix_ms(SystemTime::now())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use procorbit_core::{
        ApplicationAttribution, ApplicationAttributionUnknownReason,
        ApplicationIdentityEvidenceSource, ProcessApplication,
    };
    use std::collections::{HashMap, VecDeque};
    use std::convert::Infallible;
    use std::ffi::OsStr;
    use std::hint::black_box;
    use std::sync::Arc;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use windows_sys::Win32::System::Threading::{GetCurrentProcess, GetCurrentProcessId};

    const SELF_SMOKE_OPT_IN: &str = "PROCORBIT_RUN_WINDOWS_ADAPTER_SELF_SMOKE";
    const SELF_SMOKE_MAX_INTERVAL: Duration = Duration::from_secs(10);

    #[derive(Clone)]
    enum EnumerationStep {
        Pids(Vec<u32>),
        AlwaysFull,
        Fail(ApiFailure),
    }

    struct FakeProcess {
        open: Option<Result<(), ApiFailure>>,
        times: VecDeque<Result<RawProcessTimes, ApiFailure>>,
        memory: VecDeque<Result<RawMemoryCounters, ApiFailure>>,
        name: Option<String>,
    }

    impl FakeProcess {
        fn readable(times: RawProcessTimes, memory: RawMemoryCounters, name: &str) -> Self {
            Self {
                open: None,
                times: VecDeque::from([Ok(times)]),
                memory: VecDeque::from([Ok(memory)]),
                name: Some(name.to_owned()),
            }
        }
    }

    struct FakeHandle {
        id: usize,
        pid: u32,
        drops: Arc<AtomicUsize>,
    }

    impl Drop for FakeHandle {
        fn drop(&mut self) {
            self.drops.fetch_add(1, Ordering::SeqCst);
        }
    }

    struct FakeApi {
        enumeration: VecDeque<EnumerationStep>,
        processes: HashMap<u32, FakeProcess>,
        application_user_model_ids: HashMap<u32, VecDeque<Result<Option<String>, ApiFailure>>>,
        cpu_counts: VecDeque<u32>,
        monotonic: VecDeque<Option<u64>>,
        wall: VecDeque<Option<u64>>,
        capacities: Vec<usize>,
        opened: Vec<u32>,
        queried_handles: Vec<usize>,
        application_identity_query_count: Arc<AtomicUsize>,
        drops: Arc<AtomicUsize>,
        next_handle: usize,
    }

    impl FakeApi {
        fn new(enumeration: impl IntoIterator<Item = EnumerationStep>) -> Self {
            Self {
                enumeration: enumeration.into_iter().collect(),
                processes: HashMap::new(),
                application_user_model_ids: HashMap::new(),
                cpu_counts: VecDeque::new(),
                monotonic: VecDeque::new(),
                wall: VecDeque::new(),
                capacities: Vec::new(),
                opened: Vec::new(),
                queried_handles: Vec::new(),
                application_identity_query_count: Arc::new(AtomicUsize::new(0)),
                drops: Arc::new(AtomicUsize::new(0)),
                next_handle: 1,
            }
        }

        fn add_process(&mut self, pid: u32, process: FakeProcess) {
            self.processes.insert(pid, process);
        }

        fn set_application_user_model_ids<I, S>(&mut self, pid: u32, values: I)
        where
            I: IntoIterator<Item = Result<Option<S>, ApiFailure>>,
            S: Into<String>,
        {
            self.application_user_model_ids.insert(
                pid,
                values
                    .into_iter()
                    .map(|value| value.map(|id| id.map(Into::into)))
                    .collect(),
            );
        }

        fn process_drop_count(&self) -> usize {
            self.drops.load(Ordering::SeqCst)
        }
    }

    impl WindowsApi for FakeApi {
        type Handle = FakeHandle;

        fn enumerate_process_ids(&mut self, buffer: &mut [u32]) -> Result<u32, ApiFailure> {
            self.capacities.push(buffer.len());
            match self
                .enumeration
                .pop_front()
                .unwrap_or(EnumerationStep::Pids(Vec::new()))
            {
                EnumerationStep::Pids(pids) => {
                    let count = pids.len().min(buffer.len());
                    buffer[..count].copy_from_slice(&pids[..count]);
                    Ok(u32::try_from(count * size_of::<u32>()).unwrap())
                }
                EnumerationStep::AlwaysFull => {
                    for (index, pid) in buffer.iter_mut().enumerate() {
                        *pid = u32::try_from(index + 1).unwrap();
                    }
                    Ok(u32::try_from(buffer.len() * size_of::<u32>()).unwrap())
                }
                EnumerationStep::Fail(error) => Err(error),
            }
        }

        fn open_process(&mut self, pid: u32) -> Result<Self::Handle, ApiFailure> {
            self.opened.push(pid);
            if let Some(process) = self.processes.get_mut(&pid) {
                if let Some(open) = process.open.take() {
                    open?;
                }
            } else {
                return Err(ApiFailure {
                    kind: ApiFailureKind::ProcessGone,
                    code: ERROR_INVALID_PARAMETER,
                });
            }
            let id = self.next_handle;
            self.next_handle += 1;
            Ok(FakeHandle {
                id,
                pid,
                drops: Arc::clone(&self.drops),
            })
        }

        fn process_times(&mut self, handle: &Self::Handle) -> Result<RawProcessTimes, ApiFailure> {
            self.queried_handles.push(handle.id);
            self.processes
                .get_mut(&handle.pid)
                .and_then(|process| process.times.pop_front())
                .unwrap_or(Err(ApiFailure::invalid_reading()))
        }

        fn memory_counters(
            &mut self,
            handle: &Self::Handle,
        ) -> Result<RawMemoryCounters, ApiFailure> {
            self.queried_handles.push(handle.id);
            self.processes
                .get_mut(&handle.pid)
                .and_then(|process| process.memory.pop_front())
                .unwrap_or(Err(ApiFailure::invalid_reading()))
        }

        fn application_user_model_id(
            &mut self,
            handle: &Self::Handle,
        ) -> Result<Option<String>, ApiFailure> {
            self.application_identity_query_count
                .fetch_add(1, Ordering::SeqCst);
            self.application_user_model_ids
                .get_mut(&handle.pid)
                .and_then(VecDeque::pop_front)
                .unwrap_or(Ok(None))
        }

        fn image_basename(&mut self, handle: &Self::Handle) -> Option<String> {
            self.queried_handles.push(handle.id);
            self.processes
                .get(&handle.pid)
                .and_then(|process| process.name.clone())
        }

        fn active_processor_count(&mut self) -> u32 {
            self.cpu_counts.pop_front().unwrap_or(0)
        }

        fn monotonic_timestamp_ns(&mut self) -> Option<u64> {
            self.monotonic.pop_front().unwrap_or(Some(1))
        }

        fn wall_timestamp_unix_ms(&mut self) -> Option<u64> {
            self.wall.pop_front().unwrap_or(Some(100))
        }
    }

    fn times(creation: u64, kernel: u64, user: u64) -> RawProcessTimes {
        RawProcessTimes {
            creation_filetime_ticks: creation,
            kernel_time_100ns: kernel,
            user_time_100ns: user,
        }
    }

    fn memory(rss: u64, private: u64) -> RawMemoryCounters {
        RawMemoryCounters {
            working_set_bytes: rss,
            private_commit_bytes: private,
        }
    }

    fn scan(api: &mut FakeApi) -> Result<ProcessScan, WindowsProcessSourceError> {
        collect_scan(api, ClockDomainId::new(17))
    }

    struct FakeAdapterSource(FakeApi);

    impl ProcessSource for FakeAdapterSource {
        type Error = WindowsProcessSourceError;

        fn scan(&mut self) -> Result<ProcessScan, Self::Error> {
            scan(&mut self.0)
        }
    }

    fn measured_cpu(process: &ProcessObservation) -> CpuCounterSample {
        *process
            .cpu_counter()
            .value()
            .expect("CPU counter should be measured")
    }

    #[test]
    fn application_attribution_uses_aumid_and_replaces_evidence_on_pid_reuse() {
        const EDITOR_AUMID: &str = "Contoso.Product_1234567890123!Editor";
        const WORKER_AUMID: &str = "Contoso.Product_1234567890123!Worker";

        let mut editor = FakeProcess::readable(times(100, 10, 20), memory(30, 40), "same.exe");
        editor.times.push_back(Ok(times(101, 11, 21)));
        let mut other_editor =
            FakeProcess::readable(times(200, 10, 20), memory(30, 40), "same.exe");
        other_editor.times.push_back(Ok(times(200, 11, 21)));
        let mut editor_helper =
            FakeProcess::readable(times(300, 10, 20), memory(30, 40), "editor-helper.exe");
        editor_helper.times.push_back(Ok(times(300, 11, 21)));
        let mut api = FakeApi::new([
            EnumerationStep::Pids(vec![42, 43, 44]),
            EnumerationStep::Pids(vec![42, 43, 44]),
        ]);
        api.add_process(42, editor);
        api.add_process(43, other_editor);
        api.add_process(44, editor_helper);
        api.set_application_user_model_ids(42, [Ok(Some(EDITOR_AUMID)), Ok(Some(WORKER_AUMID))]);
        api.set_application_user_model_ids(43, [Ok(Some(EDITOR_AUMID)), Ok(Some(EDITOR_AUMID))]);
        api.set_application_user_model_ids(44, [Ok(Some(EDITOR_AUMID)), Ok(Some(EDITOR_AUMID))]);

        let mut application = ProcessApplication::new(FakeAdapterSource(api));
        let first = application.refresh().unwrap();
        let first_process = first
            .processes()
            .iter()
            .find(|process| process.identity().pid() == 42)
            .unwrap();
        let second_process = first
            .processes()
            .iter()
            .find(|process| process.identity().pid() == 43)
            .unwrap();
        let helper_process = first
            .processes()
            .iter()
            .find(|process| process.identity().pid() == 44)
            .unwrap();
        let editor_identity = match first_process.application_attribution() {
            ApplicationAttribution::Attributed {
                identity,
                evidence_source: ApplicationIdentityEvidenceSource::WindowsAumid,
            } => identity.clone(),
            other => panic!("expected explicit Windows AUMID evidence, got {other:?}"),
        };
        assert_eq!(first_process.name(), Some("same.exe"));
        assert_eq!(
            editor_identity.id(),
            format!("windows:aumid:{EDITOR_AUMID}")
        );
        assert_eq!(
            editor_identity.display_name(),
            format!("Windows application ({EDITOR_AUMID})"),
        );
        assert!(!editor_identity.display_name().contains("same.exe"));
        assert_eq!(
            second_process.application_attribution(),
            &ApplicationAttribution::Attributed {
                identity: editor_identity.clone(),
                evidence_source: ApplicationIdentityEvidenceSource::WindowsAumid,
            },
            "same application IDs group across executable instances",
        );
        assert_eq!(helper_process.name(), Some("editor-helper.exe"));
        assert_eq!(
            helper_process.application_attribution(),
            second_process.application_attribution(),
            "one AUMID groups process instances with different executable basenames",
        );

        let second = application.refresh().unwrap();
        let replacement = second
            .processes()
            .iter()
            .find(|process| process.identity().pid() == 42)
            .unwrap();
        assert_eq!(
            replacement.identity().started_at_filetime_ticks(),
            Some(101)
        );
        assert_eq!(replacement.name(), Some("same.exe"));
        let worker_identity = match replacement.application_attribution() {
            ApplicationAttribution::Attributed {
                identity,
                evidence_source: ApplicationIdentityEvidenceSource::WindowsAumid,
            } => identity,
            other => panic!("expected replacement Windows AUMID evidence, got {other:?}"),
        };
        assert_eq!(
            worker_identity.id(),
            format!("windows:aumid:{WORKER_AUMID}")
        );
        assert_ne!(worker_identity, &editor_identity);
        let remaining_editor = second
            .processes()
            .iter()
            .find(|process| process.identity().pid() == 43)
            .unwrap();
        assert_eq!(remaining_editor.name(), Some("same.exe"));
        let remaining_helper = second
            .processes()
            .iter()
            .find(|process| process.identity().pid() == 44)
            .unwrap();
        assert_eq!(remaining_helper.name(), Some("editor-helper.exe"));
        assert_eq!(
            remaining_editor.application_attribution(),
            remaining_helper.application_attribution(),
            "same AUMID remains grouped across different executable basenames",
        );
        assert_ne!(
            replacement.application_attribution(),
            remaining_editor.application_attribution(),
            "same executable basenames remain separate under distinct application IDs",
        );
    }

    #[test]
    fn missing_inaccessible_and_malformed_aumid_evidence_remains_unknown() {
        let mut api = FakeApi::new([EnumerationStep::Pids(vec![42, 43, 44])]);
        for pid in [42, 43, 44] {
            api.add_process(
                pid,
                FakeProcess::readable(times(u64::from(pid), 10, 20), memory(30, 40), "same.exe"),
            );
        }
        api.set_application_user_model_ids(
            42,
            [Err::<Option<&str>, _>(ApiFailure {
                kind: ApiFailureKind::AccessDenied,
                code: ERROR_ACCESS_DENIED,
            })],
        );
        api.set_application_user_model_ids(43, [Ok(Some("same.exe"))]);
        api.set_application_user_model_ids(44, [Ok(None::<&str>)]);

        let mut application = ProcessApplication::new(FakeAdapterSource(api));
        let snapshot = application.refresh().unwrap();
        for process in snapshot.processes() {
            assert_eq!(
                process.application_attribution(),
                &ApplicationAttribution::Unknown(
                    ApplicationAttributionUnknownReason::MissingEvidence,
                ),
                "PID {} must not be attributed without a valid direct application ID",
                process.identity().pid(),
            );
        }
    }

    #[test]
    fn unverified_creation_time_skips_application_identity_query() {
        let mut process = FakeProcess::readable(times(0, 10, 20), memory(30, 40), "same.exe");
        process.times = VecDeque::from([Ok(times(0, 10, 20))]);
        let mut api = FakeApi::new([EnumerationStep::Pids(vec![42])]);
        api.add_process(42, process);
        api.set_application_user_model_ids(42, [Ok(Some("Contoso.Product_1234567890123!Editor"))]);
        let query_count = Arc::clone(&api.application_identity_query_count);

        let result = scan(&mut api).unwrap();
        assert_eq!(query_count.load(Ordering::SeqCst), 0);
        assert_eq!(
            result.processes()[0].identity().started_at_filetime_ticks(),
            None,
        );
    }

    #[test]
    fn injected_windows_adapter_observations_flow_through_core_refresh_and_lifetime_rules() {
        let denied = ApiFailure {
            kind: ApiFailureKind::AccessDenied,
            code: ERROR_ACCESS_DENIED,
        };
        let mut api = FakeApi::new([
            EnumerationStep::Pids(vec![42, 43]),
            EnumerationStep::Fail(ApiFailure::invalid_reading()),
            EnumerationStep::Pids(vec![42]),
            EnumerationStep::Pids(vec![42]),
            EnumerationStep::Pids(vec![42]),
        ]);
        let mut process = FakeProcess::readable(times(100, 0, 0), memory(0, 12), "fixture.exe");
        process.times.extend([
            Ok(times(100, 25_000_000, 0)),
            Ok(times(101, 0, 0)),
            Ok(times(101, 25_000_000, 0)),
        ]);
        process
            .memory
            .extend([Ok(memory(10, 14)), Ok(memory(20, 24)), Ok(memory(30, 34))]);
        api.add_process(42, process);
        api.add_process(
            43,
            FakeProcess {
                open: Some(Err(denied)),
                times: VecDeque::new(),
                memory: VecDeque::new(),
                name: None,
            },
        );
        api.cpu_counts = VecDeque::from([2, 2, 2, 2]);
        api.monotonic = VecDeque::from([
            Some(1_000_000_000),
            Some(6_000_000_000),
            Some(11_000_000_000),
            Some(16_000_000_000),
        ]);
        let mut application = ProcessApplication::new(FakeAdapterSource(api));

        let first = application
            .refresh()
            .expect("first fake adapter scan succeeds");
        assert_eq!(first.sequence(), 1);
        assert!(first.is_complete());
        let initial = first
            .processes()
            .iter()
            .find(|row| row.identity().pid() == 42)
            .unwrap();
        assert_eq!(initial.identity().started_at_filetime_ticks(), Some(100));
        assert_eq!(initial.cpu().value(), None);
        assert_eq!(
            initial.cpu().status(),
            Some(MetricStatus::WaitingForSecondSample)
        );
        assert_eq!(initial.memory_rss().value().unwrap().value(), 0);
        assert_eq!(initial.memory_private_commit().value().unwrap().value(), 12);
        assert_eq!(
            initial.memory_private_working_set().status(),
            Some(MetricStatus::Unavailable)
        );

        let denied_row = first
            .processes()
            .iter()
            .find(|row| row.identity().pid() == 43)
            .unwrap();
        assert!(!denied_row.identity().is_verified());
        assert_eq!(denied_row.cpu().status(), Some(MetricStatus::AccessDenied));
        assert_eq!(
            denied_row.memory_rss().status(),
            Some(MetricStatus::AccessDenied)
        );
        assert_eq!(
            denied_row.memory_private_working_set().status(),
            Some(MetricStatus::Unavailable)
        );

        let failure = application
            .refresh()
            .err()
            .expect("enumeration failure reaches the core");
        assert!(failure.to_string().contains("process source failed"));
        assert_eq!(application.state().snapshot().unwrap().sequence(), 1);

        let second = application
            .refresh()
            .expect("same lifetime recovers after source failure");
        assert_eq!(second.sequence(), 2);
        let recovered = second
            .processes()
            .iter()
            .find(|row| row.identity().pid() == 42)
            .unwrap();
        assert_eq!(recovered.cpu().value().unwrap().utilization().value(), 25.0);

        let reused = application
            .refresh()
            .expect("PID reuse is a successful new lifetime");
        assert_eq!(reused.sequence(), 3);
        let new_lifetime = reused
            .processes()
            .iter()
            .find(|row| row.identity().pid() == 42)
            .unwrap();
        assert_eq!(
            new_lifetime.identity().started_at_filetime_ticks(),
            Some(101)
        );
        assert_eq!(new_lifetime.cpu().value(), None);
        assert_eq!(
            new_lifetime.cpu().status(),
            Some(MetricStatus::WaitingForSecondSample)
        );

        let measured_again = application
            .refresh()
            .expect("new lifetime establishes its own baseline");
        assert_eq!(measured_again.sequence(), 4);
        let current = measured_again
            .processes()
            .iter()
            .find(|row| row.identity().pid() == 42)
            .unwrap();
        assert_eq!(current.cpu().value().unwrap().utilization().value(), 25.0);
    }

    #[test]
    fn exact_fill_retries_before_marking_enumeration_complete() {
        let mut pids = (1..=INITIAL_PID_CAPACITY as u32 + 1).collect::<Vec<_>>();
        let first = pids.clone();
        pids.truncate(INITIAL_PID_CAPACITY + 1);
        let mut api = FakeApi::new([EnumerationStep::Pids(first), EnumerationStep::Pids(pids)]);

        let result = scan(&mut api).unwrap();

        assert_eq!(
            api.capacities,
            [INITIAL_PID_CAPACITY, INITIAL_PID_CAPACITY * 2]
        );
        assert!(result.is_complete());
    }

    #[test]
    fn retry_exhaustion_returns_a_partial_scan() {
        let mut api =
            FakeApi::new((0..MAX_ENUMERATION_ATTEMPTS).map(|_| EnumerationStep::AlwaysFull));

        let result = scan(&mut api).unwrap();

        assert!(!result.is_complete());
        assert_eq!(api.capacities.len(), MAX_ENUMERATION_ATTEMPTS);
    }

    #[test]
    fn enumeration_failure_is_an_error_not_a_complete_empty_scan() {
        let mut api = FakeApi::new([EnumerationStep::Fail(ApiFailure {
            kind: ApiFailureKind::Unavailable,
            code: 123,
        })]);

        assert!(matches!(
            scan(&mut api),
            Err(WindowsProcessSourceError::EnumerationFailed(123))
        ));
    }

    #[test]
    fn failed_retry_does_not_promote_the_truncated_scan_to_complete() {
        let full = (1..=INITIAL_PID_CAPACITY as u32).collect::<Vec<_>>();
        let mut api = FakeApi::new([
            EnumerationStep::Pids(full),
            EnumerationStep::Fail(ApiFailure {
                kind: ApiFailureKind::Unavailable,
                code: 9,
            }),
        ]);

        assert!(matches!(
            scan(&mut api),
            Err(WindowsProcessSourceError::EnumerationFailed(9))
        ));
    }

    #[test]
    fn reserved_and_duplicate_pids_are_handled_conservatively() {
        let mut api = FakeApi::new([EnumerationStep::Pids(vec![0, 41, 41])]);
        api.add_process(
            41,
            FakeProcess {
                open: Some(Err(ApiFailure {
                    kind: ApiFailureKind::ProcessGone,
                    code: ERROR_INVALID_PARAMETER,
                })),
                times: VecDeque::new(),
                memory: VecDeque::new(),
                name: None,
            },
        );

        let result = scan(&mut api).unwrap();

        assert!(
            !result.is_complete(),
            "duplicate process IDs invalidate completeness"
        );
        assert_eq!(api.opened, [41], "PID 0 is reserved and is never opened");
        assert!(result.processes().is_empty());
    }

    #[test]
    fn access_denied_keeps_pid_with_unknown_metrics_and_unverified_identity() {
        let mut api = FakeApi::new([EnumerationStep::Pids(vec![42])]);
        api.add_process(
            42,
            FakeProcess {
                open: Some(Err(ApiFailure {
                    kind: ApiFailureKind::AccessDenied,
                    code: ERROR_ACCESS_DENIED,
                })),
                times: VecDeque::new(),
                memory: VecDeque::new(),
                name: None,
            },
        );
        api.wall = VecDeque::from([Some(101), Some(102)]);

        let result = scan(&mut api).unwrap();
        let process = &result.processes()[0];

        assert!(result.is_complete());
        assert_eq!(process.identity().started_at_filetime_ticks(), None);
        assert_eq!(
            process.cpu_counter().status(),
            Some(MetricStatus::AccessDenied)
        );
        assert_eq!(process.cpu_counter().sampled_at_unix_ms(), Some(101));
        assert_eq!(
            process.memory_rss().status(),
            Some(MetricStatus::AccessDenied)
        );
        assert_eq!(
            process.memory_private_commit().status(),
            Some(MetricStatus::AccessDenied)
        );
        assert_eq!(
            process.memory_private_working_set().status(),
            Some(MetricStatus::Unavailable)
        );
        assert_eq!(
            process.parent_evidence(),
            procorbit_core::ParentEvidence::Unknown
        );
    }

    #[test]
    fn process_disappearance_after_enumeration_is_not_fabricated_as_a_row() {
        let mut api = FakeApi::new([EnumerationStep::Pids(vec![43])]);
        api.add_process(
            43,
            FakeProcess {
                open: Some(Err(ApiFailure {
                    kind: ApiFailureKind::ProcessGone,
                    code: ERROR_INVALID_PARAMETER,
                })),
                times: VecDeque::new(),
                memory: VecDeque::new(),
                name: None,
            },
        );

        let result = scan(&mut api).unwrap();

        assert!(result.is_complete());
        assert!(result.processes().is_empty());
    }

    #[test]
    fn exact_filetime_and_all_metrics_use_the_same_owned_handle() {
        let creation = 0x0123_4567_89ab_cdef;
        let mut api = FakeApi::new([EnumerationStep::Pids(vec![77])]);
        api.add_process(
            77,
            FakeProcess::readable(times(creation, 20, 30), memory(400, 800), "worker.exe"),
        );
        api.cpu_counts.push_back(8);
        api.monotonic.push_back(Some(5_000));

        let result = scan(&mut api).unwrap();
        let process = &result.processes()[0];

        assert_eq!(
            process.identity().started_at_filetime_ticks(),
            Some(creation)
        );
        assert_eq!(process.name(), Some("worker.exe"));
        let cpu = measured_cpu(process);
        assert_eq!(cpu.value(), 50);
        assert_eq!(cpu.unit(), CpuCounterUnit::hundred_nanoseconds());
        assert_eq!(cpu.monotonic().nanoseconds(), 5_000);
        assert_eq!(cpu.normalization().logical_cpu_count(), 8);
        assert_eq!(process.memory_rss().value().unwrap().value(), 400);
        assert_eq!(
            process.memory_private_commit().value().unwrap().value(),
            800
        );
        assert_eq!(
            process.memory_private_working_set().status(),
            Some(MetricStatus::Unavailable)
        );
        assert!(api.queried_handles.iter().all(|handle| *handle == 1));
        assert_eq!(api.process_drop_count(), 1);
    }

    #[test]
    fn reused_pid_gets_a_new_exact_identity_and_current_cpu_basis() {
        let mut api = FakeApi::new([
            EnumerationStep::Pids(vec![88]),
            EnumerationStep::Pids(vec![88]),
        ]);
        let mut process = FakeProcess::readable(times(100, 10, 20), memory(1, 2), "same.exe");
        process.times.push_back(Ok(times(101, 30, 40)));
        process.memory.push_back(Ok(memory(3, 4)));
        api.add_process(88, process);
        api.cpu_counts = VecDeque::from([2, 4]);
        api.monotonic = VecDeque::from([Some(100), Some(200)]);

        let first = scan(&mut api).unwrap();
        let second = scan(&mut api).unwrap();

        assert_eq!(
            first.processes()[0].identity().started_at_filetime_ticks(),
            Some(100)
        );
        assert_eq!(
            second.processes()[0].identity().started_at_filetime_ticks(),
            Some(101)
        );
        assert_eq!(
            measured_cpu(&first.processes()[0])
                .normalization()
                .logical_cpu_count(),
            2
        );
        assert_eq!(
            measured_cpu(&second.processes()[0])
                .normalization()
                .logical_cpu_count(),
            4
        );
        assert_eq!(api.process_drop_count(), 2);
    }

    #[test]
    fn cpu_counter_overflow_is_unknown_without_losing_identity_or_memory() {
        let mut api = FakeApi::new([EnumerationStep::Pids(vec![90])]);
        api.add_process(
            90,
            FakeProcess::readable(times(123, u64::MAX, 1), memory(0, 12), "overflow.exe"),
        );
        api.cpu_counts.push_back(2);

        let result = scan(&mut api).unwrap();
        let process = &result.processes()[0];

        assert_eq!(process.identity().started_at_filetime_ticks(), Some(123));
        assert_eq!(
            process.cpu_counter().status(),
            Some(MetricStatus::Unavailable)
        );
        assert_eq!(process.memory_rss().value().unwrap().value(), 0);
        assert_eq!(process.memory_private_commit().value().unwrap().value(), 12);
    }

    #[test]
    fn per_process_times_are_distinct_and_wall_time_is_never_replaced() {
        let mut api = FakeApi::new([EnumerationStep::Pids(vec![1, 2])]);
        api.add_process(
            1,
            FakeProcess::readable(times(10, 1, 2), memory(1, 2), "one.exe"),
        );
        api.add_process(
            2,
            FakeProcess::readable(times(20, 3, 4), memory(3, 4), "two.exe"),
        );
        api.cpu_counts = VecDeque::from([2, 2]);
        api.monotonic = VecDeque::from([Some(111), Some(222)]);
        api.wall = VecDeque::from([Some(500), Some(501), Some(450), Some(452), Some(400)]);

        let result = scan(&mut api).unwrap();

        assert_eq!(
            measured_cpu(&result.processes()[0])
                .monotonic()
                .nanoseconds(),
            111
        );
        assert_eq!(
            measured_cpu(&result.processes()[1])
                .monotonic()
                .nanoseconds(),
            222
        );
        assert_eq!(
            result.processes()[1].cpu_counter().sampled_at_unix_ms(),
            Some(450)
        );
        assert_eq!(
            result.sampled_at_unix_ms(),
            400,
            "wall-clock rollback remains observable"
        );
    }

    #[test]
    fn missing_timestamps_remain_unknown_and_zero_remains_measured() {
        let mut api = FakeApi::new([EnumerationStep::Pids(vec![5])]);
        api.add_process(
            5,
            FakeProcess::readable(times(50, 0, 0), memory(0, 0), "zero.exe"),
        );
        api.cpu_counts.push_back(2);
        api.monotonic.push_back(None);
        api.wall = VecDeque::from([None, Some(10), Some(9)]);

        let result = scan(&mut api).unwrap();
        let process = &result.processes()[0];

        assert_eq!(
            process.cpu_counter().status(),
            Some(MetricStatus::Unavailable)
        );
        assert_eq!(process.cpu_counter().sampled_at_unix_ms(), None);
        assert_eq!(process.memory_rss().value().unwrap().value(), 0);
        assert_eq!(process.memory_private_commit().value().unwrap().value(), 0);
        assert_eq!(process.memory_rss().sampled_at_unix_ms(), Some(10));
        assert_eq!(result.sampled_at_unix_ms(), 9);
    }

    #[test]
    fn absent_final_wall_clock_fails_the_scan() {
        let mut api = FakeApi::new([EnumerationStep::Pids(Vec::new())]);
        api.wall.push_back(None);

        assert!(matches!(
            scan(&mut api),
            Err(WindowsProcessSourceError::WallClockUnavailable)
        ));
    }

    #[test]
    fn process_memory_failure_is_unknown_and_handle_closes_on_failure() {
        let mut process = FakeProcess::readable(times(50, 1, 1), memory(2, 3), "failed.exe");
        process.memory = VecDeque::from([Err(ApiFailure {
            kind: ApiFailureKind::AccessDenied,
            code: ERROR_ACCESS_DENIED,
        })]);
        let mut api = FakeApi::new([EnumerationStep::Pids(vec![6])]);
        api.add_process(6, process);

        let result = scan(&mut api).unwrap();
        let observation = &result.processes()[0];

        assert_eq!(
            observation.memory_rss().status(),
            Some(MetricStatus::AccessDenied)
        );
        assert_eq!(
            observation.memory_private_commit().status(),
            Some(MetricStatus::AccessDenied)
        );
        assert_eq!(api.process_drop_count(), 1);
    }

    #[test]
    fn basename_parser_never_returns_the_full_path() {
        let path: Vec<u16> = "C:\\Users\\private\\worker.exe\0".encode_utf16().collect();
        assert_eq!(
            basename_from_utf16_path(&path).as_deref(),
            Some("worker.exe")
        );
    }

    #[test]
    fn application_user_model_id_parser_accepts_only_bounded_well_formed_ids() {
        let value = "Contoso.Product_1234567890123!Editor";
        let encoded: Vec<u16> = value.encode_utf16().chain([0]).collect();
        assert_eq!(
            application_user_model_id_from_buffer(&encoded, encoded.len() as u32),
            Some(value.to_owned()),
        );

        let mut unterminated = encoded.clone();
        *unterminated.last_mut().unwrap() = u16::from(b'X');
        assert_eq!(
            application_user_model_id_from_buffer(&unterminated, unterminated.len() as u32),
            None,
        );
        assert_eq!(application_user_model_id_from_buffer(&[0xD800, 0], 2), None);
        let path_like: Vec<u16> = "Contoso.Product_1234567890123!C:\\private.exe\0"
            .encode_utf16()
            .collect();
        assert_eq!(
            application_user_model_id_from_buffer(&path_like, path_like.len() as u32),
            None,
        );
        assert_eq!(
            application_user_model_id_from_buffer(
                &encoded,
                APPLICATION_USER_MODEL_ID_MAX_LENGTH + 1
            ),
            None,
        );
        let embedded_null = [u16::from(b'A'), 0, u16::from(b'!'), u16::from(b'B'), 0];
        assert_eq!(
            application_user_model_id_from_buffer(&embedded_null, embedded_null.len() as u32),
            None,
        );
    }

    #[test]
    fn filetime_conversion_preserves_both_words_exactly() {
        let value = FILETIME {
            dwLowDateTime: 0x89ab_cdef,
            dwHighDateTime: 0x0123_4567,
        };
        assert_eq!(filetime_ticks(value), 0x0123_4567_89ab_cdef);
        assert_eq!(
            ProcessIdentity::from_filetime_ticks(9, Some(filetime_ticks(FILETIME::default())))
                .started_at_filetime_ticks(),
            None
        );
    }

    #[test]
    fn invalid_clock_values_are_rejected_without_fabricated_timestamps() {
        assert_eq!(
            duration_as_monotonic_ns(Duration::from_secs(u64::MAX)),
            None
        );
        let before_epoch = UNIX_EPOCH.checked_sub(Duration::from_millis(1)).unwrap();
        assert_eq!(system_time_unix_ms(before_epoch), None);
    }

    #[test]
    fn zero_logical_processors_make_cpu_unknown() {
        let mut api = FakeApi::new([EnumerationStep::Pids(vec![7])]);
        api.add_process(
            7,
            FakeProcess::readable(times(70, 10, 20), memory(30, 40), "zero-cpu.exe"),
        );
        api.cpu_counts.push_back(0);
        api.monotonic.push_back(Some(1_000));

        let result = scan(&mut api).unwrap();

        assert_eq!(
            result.processes()[0].cpu_counter().status(),
            Some(MetricStatus::Unavailable)
        );
    }

    #[test]
    fn process_disappearance_during_identity_read_keeps_metrics_conservative() {
        let mut process = FakeProcess::readable(times(70, 10, 20), memory(30, 40), "vanished.exe");
        process.times = VecDeque::from([Err(ApiFailure {
            kind: ApiFailureKind::ProcessGone,
            code: ERROR_INVALID_PARAMETER,
        })]);
        let mut api = FakeApi::new([EnumerationStep::Pids(vec![8])]);
        api.add_process(8, process);

        let result = scan(&mut api).unwrap();
        let observation = &result.processes()[0];

        assert_eq!(observation.identity().started_at_filetime_ticks(), None);
        assert_eq!(
            observation.cpu_counter().status(),
            Some(MetricStatus::Unavailable)
        );
        assert_eq!(observation.memory_rss().value().unwrap().value(), 30);
        assert_eq!(api.process_drop_count(), 1);
    }

    fn self_smoke_opted_in(value: Option<&OsStr>) -> bool {
        value == Some(OsStr::new("1"))
    }

    #[test]
    fn native_self_smoke_requires_exact_opt_in_value() {
        assert!(!self_smoke_opted_in(None));
        assert!(!self_smoke_opted_in(Some(OsStr::new("0"))));
        assert!(!self_smoke_opted_in(Some(OsStr::new("true"))));
        assert!(self_smoke_opted_in(Some(OsStr::new("1"))));
    }

    struct SelfOnlyRecordingApi {
        inner: SystemWindowsApi,
        target_pid: u32,
        memory_reads: Vec<RawMemoryCounters>,
        processor_counts: Vec<u32>,
    }

    impl WindowsApi for SelfOnlyRecordingApi {
        type Handle = OwnedProcessHandle;

        fn enumerate_process_ids(&mut self, _buffer: &mut [u32]) -> Result<u32, ApiFailure> {
            panic!("the one-process native smoke must never enumerate process IDs");
        }

        fn open_process(&mut self, pid: u32) -> Result<Self::Handle, ApiFailure> {
            assert_eq!(
                pid, self.target_pid,
                "native smoke escaped its self-PID boundary"
            );
            self.inner.open_process(pid)
        }

        fn process_times(&mut self, handle: &Self::Handle) -> Result<RawProcessTimes, ApiFailure> {
            self.inner.process_times(handle)
        }

        fn memory_counters(
            &mut self,
            handle: &Self::Handle,
        ) -> Result<RawMemoryCounters, ApiFailure> {
            let reading = self.inner.memory_counters(handle)?;
            self.memory_reads.push(reading);
            Ok(reading)
        }

        fn application_user_model_id(
            &mut self,
            handle: &Self::Handle,
        ) -> Result<Option<String>, ApiFailure> {
            self.inner.application_user_model_id(handle)
        }

        fn image_basename(&mut self, handle: &Self::Handle) -> Option<String> {
            self.inner.image_basename(handle)
        }

        fn active_processor_count(&mut self) -> u32 {
            let count = self.inner.active_processor_count();
            self.processor_counts.push(count);
            count
        }

        fn monotonic_timestamp_ns(&mut self) -> Option<u64> {
            self.inner.monotonic_timestamp_ns()
        }

        fn wall_timestamp_unix_ms(&mut self) -> Option<u64> {
            self.inner.wall_timestamp_unix_ms()
        }
    }

    struct SelfObservationRead {
        observation: ProcessObservation,
        cpu_reference_before: RawProcessTimes,
        cpu_reference_after: RawProcessTimes,
        cpu_reference_before_monotonic_ns: u64,
        cpu_reference_after_monotonic_ns: u64,
        processor_count_reference_before: u32,
        processor_count_reference_after: u32,
        memory_reference_before: RawMemoryCounters,
        memory_reference_after: RawMemoryCounters,
        memory_reference_before_unix_ms: u64,
        memory_reference_after_unix_ms: u64,
        wall_before_unix_ms: u64,
        wall_after_unix_ms: u64,
        adapter_memory: RawMemoryCounters,
    }

    fn reference_self_process_times() -> RawProcessTimes {
        let process = unsafe { GetCurrentProcess() };
        let mut creation = FILETIME::default();
        let mut exit = FILETIME::default();
        let mut kernel = FILETIME::default();
        let mut user = FILETIME::default();
        let succeeded =
            unsafe { GetProcessTimes(process, &mut creation, &mut exit, &mut kernel, &mut user) };
        if succeeded == 0 {
            panic!(
                "reference GetProcessTimes for the current process failed ({})",
                unsafe { GetLastError() }
            );
        }
        RawProcessTimes {
            creation_filetime_ticks: filetime_ticks(creation),
            kernel_time_100ns: filetime_ticks(kernel),
            user_time_100ns: filetime_ticks(user),
        }
    }

    fn reference_self_memory_counters() -> RawMemoryCounters {
        let process = unsafe { GetCurrentProcess() };
        let mut counters = PROCESS_MEMORY_COUNTERS_EX::default();
        let bytes = u32::try_from(size_of::<PROCESS_MEMORY_COUNTERS_EX>())
            .expect("reference memory counter size fits in u32");
        counters.cb = bytes;
        let succeeded = unsafe {
            K32GetProcessMemoryInfo(
                process,
                (&mut counters as *mut PROCESS_MEMORY_COUNTERS_EX)
                    .cast::<PROCESS_MEMORY_COUNTERS>(),
                bytes,
            )
        };
        if succeeded == 0 {
            panic!(
                "reference K32GetProcessMemoryInfo for the current process failed ({})",
                unsafe { GetLastError() }
            );
        }
        RawMemoryCounters {
            working_set_bytes: u64::try_from(counters.WorkingSetSize)
                .expect("working set fits in u64"),
            private_commit_bytes: u64::try_from(counters.PrivateUsage)
                .expect("private commit fits in u64"),
        }
    }

    fn reference_active_processor_count() -> u32 {
        unsafe { GetActiveProcessorCount(ALL_PROCESSOR_GROUPS) }
    }

    fn reference_self_memory_at() -> (RawMemoryCounters, u64) {
        let memory = reference_self_memory_counters();
        let sampled_at = system_time_unix_ms(SystemTime::now())
            .expect("reference wall-clock timestamp is available");
        (memory, sampled_at)
    }

    fn observe_self_process(
        api: &mut SelfOnlyRecordingApi,
        clock_domain: ClockDomainId,
    ) -> SelfObservationRead {
        let pid = std::process::id();
        assert_eq!(pid, api.target_pid);

        let cpu_reference_before_monotonic_ns = api
            .monotonic_timestamp_ns()
            .expect("reference monotonic clock is available");
        let cpu_reference_before = reference_self_process_times();
        let (memory_reference_before, memory_reference_before_unix_ms) = reference_self_memory_at();
        let processor_count_reference_before = reference_active_processor_count();
        let wall_before_unix_ms = system_time_unix_ms(SystemTime::now())
            .expect("wall-clock timestamp before observation is available");

        let handle = api
            .open_process(pid)
            .expect("the test runner can open its own process with query-only rights");
        let observation = observe_process(api, handle, pid, clock_domain);

        let wall_after_unix_ms = system_time_unix_ms(SystemTime::now())
            .expect("wall-clock timestamp after observation is available");
        let cpu_reference_after = reference_self_process_times();
        let (memory_reference_after, memory_reference_after_unix_ms) = reference_self_memory_at();
        let processor_count_reference_after = reference_active_processor_count();
        let cpu_reference_after_monotonic_ns = api
            .monotonic_timestamp_ns()
            .expect("reference monotonic clock is available");
        let adapter_memory = *api
            .memory_reads
            .last()
            .expect("the adapter made one recorded memory read");

        SelfObservationRead {
            observation,
            cpu_reference_before,
            cpu_reference_after,
            cpu_reference_before_monotonic_ns,
            cpu_reference_after_monotonic_ns,
            processor_count_reference_before,
            processor_count_reference_after,
            memory_reference_before,
            memory_reference_after,
            memory_reference_before_unix_ms,
            memory_reference_after_unix_ms,
            wall_before_unix_ms,
            wall_after_unix_ms,
            adapter_memory,
        }
    }

    struct SelfObservationSequence(VecDeque<ProcessObservation>);

    impl ProcessSource for SelfObservationSequence {
        type Error = Infallible;

        fn scan(&mut self) -> Result<ProcessScan, Self::Error> {
            let observation = self
                .0
                .pop_front()
                .expect("the native smoke supplies exactly two self observations");
            let sampled_at = [
                observation.cpu_counter().sampled_at_unix_ms(),
                observation.memory_rss().sampled_at_unix_ms(),
                observation.memory_private_commit().sampled_at_unix_ms(),
            ]
            .into_iter()
            .flatten()
            .max()
            .expect("at least one self-process metric carries its wall-clock sample time");
            // This is deliberately partial and contains only the target PID;
            // it is not presented as a complete system snapshot.
            Ok(ProcessScan::new(sampled_at, false, vec![observation])
                .expect("a single self-PID observation has no duplicate row"))
        }
    }

    fn process_cpu_100ns(times: RawProcessTimes) -> u64 {
        times
            .kernel_time_100ns
            .checked_add(times.user_time_100ns)
            .expect("kernel and user CPU counters fit in u64")
    }

    fn sampled_memory(metric: &Metric<MemoryBytes>) -> (u64, u64) {
        let value = metric.value().expect("native memory metric is measured");
        let sampled_at = metric
            .sampled_at_unix_ms()
            .expect("measured native memory metric has a wall-clock timestamp");
        (value.value(), sampled_at)
    }

    fn bounded_self_cpu_work() -> u64 {
        let started = Instant::now();
        let mut state = 0x517c_c1b7_2722_0a95_u64;
        while started.elapsed() < Duration::from_millis(125) {
            state = state
                .rotate_left(7)
                .wrapping_mul(0x9e37_79b9_7f4a_7c15)
                .wrapping_add(1);
            black_box(state);
        }
        black_box(state)
    }

    #[test]
    #[ignore = "requires exact environment opt-in and an exact single-test invocation"]
    fn native_current_process_adapter_smoke() {
        let opt_in = std::env::var_os(SELF_SMOKE_OPT_IN);
        assert!(
            self_smoke_opted_in(opt_in.as_deref()),
            "set {SELF_SMOKE_OPT_IN}=1 for this exact ignored test only"
        );

        let pid = std::process::id();
        let native_pid = unsafe { GetCurrentProcessId() };
        assert_eq!(
            native_pid, pid,
            "Win32 and Rust self-PID references disagree"
        );

        let executable = std::env::current_exe().expect("test runner executable path is available");
        let expected_basename = executable
            .file_name()
            .expect("test runner executable has a basename")
            .to_string_lossy()
            .into_owned();

        let mut api = SelfOnlyRecordingApi {
            inner: SystemWindowsApi::new(),
            target_pid: pid,
            memory_reads: Vec::new(),
            processor_counts: Vec::new(),
        };
        let clock_domain = ClockDomainId::new(u64::MAX);
        let first = observe_self_process(&mut api, clock_domain);
        let workload_result = bounded_self_cpu_work();
        let second = observe_self_process(&mut api, clock_domain);

        let first_identity = first.observation.identity();
        let second_identity = second.observation.identity();
        assert_eq!(first_identity.pid(), pid);
        assert_eq!(second_identity.pid(), pid);
        assert!(first_identity.is_verified());
        assert!(second_identity.is_verified());
        let creation_filetime = first_identity
            .started_at_filetime_ticks()
            .expect("first current-process identity has creation FILETIME");
        assert_ne!(creation_filetime, 0);
        assert_eq!(
            second_identity.started_at_filetime_ticks(),
            Some(creation_filetime)
        );
        for reading in [&first, &second] {
            assert_eq!(
                reading.cpu_reference_before.creation_filetime_ticks,
                creation_filetime
            );
            assert_eq!(
                reading.cpu_reference_after.creation_filetime_ticks,
                creation_filetime
            );
        }

        for reading in [&first, &second] {
            assert_eq!(
                reading.observation.name().map(str::to_ascii_lowercase),
                Some(expected_basename.to_ascii_lowercase())
            );
        }

        let first_cpu = measured_cpu(&first.observation);
        let second_cpu = measured_cpu(&second.observation);
        assert_eq!(first_cpu.unit(), CpuCounterUnit::hundred_nanoseconds());
        assert_eq!(second_cpu.unit(), CpuCounterUnit::hundred_nanoseconds());
        assert_eq!(first_cpu.monotonic().clock_domain(), clock_domain);
        assert_eq!(second_cpu.monotonic().clock_domain(), clock_domain);
        assert_eq!(first_cpu.normalization(), second_cpu.normalization());
        assert_eq!(api.processor_counts.len(), 2);
        assert!(api.processor_counts.iter().all(|count| *count > 0));
        assert_eq!(
            first_cpu.normalization().logical_cpu_count(),
            api.processor_counts[0]
        );
        assert_eq!(
            second_cpu.normalization().logical_cpu_count(),
            api.processor_counts[1]
        );
        assert!(
            first.processor_count_reference_before <= api.processor_counts[0]
                && api.processor_counts[0] <= first.processor_count_reference_after
        );
        assert!(
            second.processor_count_reference_before <= api.processor_counts[1]
                && api.processor_counts[1] <= second.processor_count_reference_after
        );

        for (reading, cpu) in [(&first, first_cpu), (&second, second_cpu)] {
            let reference_before = process_cpu_100ns(reading.cpu_reference_before);
            let reference_after = process_cpu_100ns(reading.cpu_reference_after);
            assert!(reference_before <= cpu.value());
            assert!(cpu.value() <= reference_after);
            assert!(reading.cpu_reference_before_monotonic_ns <= cpu.monotonic().nanoseconds());
            assert!(cpu.monotonic().nanoseconds() <= reading.cpu_reference_after_monotonic_ns);
            let sampled_at = reading
                .observation
                .cpu_counter()
                .sampled_at_unix_ms()
                .expect("measured CPU counter carries wall-clock sample time");
            assert!(reading.wall_before_unix_ms <= sampled_at);
            assert!(sampled_at <= reading.wall_after_unix_ms);
        }

        let elapsed_ns = second_cpu
            .monotonic()
            .nanoseconds()
            .checked_sub(first_cpu.monotonic().nanoseconds())
            .filter(|elapsed| *elapsed > 0)
            .expect("two CPU observations form a positive sampling window");
        assert!(
            elapsed_ns <= u64::try_from(SELF_SMOKE_MAX_INTERVAL.as_nanos()).unwrap(),
            "self-process CPU sampling interval exceeded the bounded 10-second window"
        );
        let counter_delta = second_cpu
            .value()
            .checked_sub(first_cpu.value())
            .expect("cumulative self-process CPU counter did not decrease");
        let expected_cpu_percent = (counter_delta as f64
            / second_cpu.unit().units_per_second() as f64)
            / (elapsed_ns as f64 / 1_000_000_000.0)
            / second_cpu.normalization().logical_cpu_count() as f64
            * 100.0;

        let mut application = ProcessApplication::new(SelfObservationSequence(VecDeque::from([
            first.observation.clone(),
            second.observation.clone(),
        ])));
        {
            let snapshot = application
                .refresh()
                .expect("partial single-process baseline applies through the core");
            assert_eq!(snapshot.sequence(), 1);
            assert!(!snapshot.is_complete());
            assert!(snapshot.was_observed(pid));
            assert_eq!(snapshot.processes().len(), 1);
            assert_eq!(snapshot.processes()[0].identity(), first_identity);
            assert_eq!(
                snapshot.processes()[0].cpu().status(),
                Some(MetricStatus::WaitingForSecondSample)
            );
        }
        let (actual_cpu_percent, measured_window, measured_normalization) = {
            let snapshot = application
                .refresh()
                .expect("second partial single-process observation applies through the core");
            assert_eq!(snapshot.sequence(), 2);
            assert!(!snapshot.is_complete());
            assert!(snapshot.was_observed(pid));
            assert_eq!(snapshot.processes().len(), 1);
            assert_eq!(snapshot.processes()[0].identity(), second_identity);
            let measurement = snapshot.processes()[0]
                .cpu()
                .value()
                .expect("same-lifetime CPU counters produce a measured utilization");
            (
                measurement.utilization().value(),
                measurement.window(),
                measurement.normalization(),
            )
        };
        assert_eq!(actual_cpu_percent, expected_cpu_percent);
        assert_eq!(measured_window.clock_domain(), clock_domain);
        assert_eq!(
            measured_window.start_ns(),
            first_cpu.monotonic().nanoseconds()
        );
        assert_eq!(
            measured_window.end_ns(),
            second_cpu.monotonic().nanoseconds()
        );
        assert_eq!(measured_normalization, second_cpu.normalization());

        assert_eq!(api.memory_reads.len(), 2);
        for (reading, observation) in [(&first, &first.observation), (&second, &second.observation)]
        {
            let (rss_bytes, rss_sampled_at) = sampled_memory(observation.memory_rss());
            let (private_commit_bytes, commit_sampled_at) =
                sampled_memory(observation.memory_private_commit());
            assert!(rss_bytes > 0, "current test process has nonzero RSS");
            assert!(
                private_commit_bytes > 0,
                "current test process has nonzero Private Commit"
            );
            assert_eq!(rss_bytes, reading.adapter_memory.working_set_bytes);
            assert_eq!(
                private_commit_bytes,
                reading.adapter_memory.private_commit_bytes
            );
            assert!(reading.memory_reference_before.working_set_bytes > 0);
            assert!(reading.memory_reference_after.working_set_bytes > 0);
            assert!(reading.memory_reference_before.private_commit_bytes > 0);
            assert!(reading.memory_reference_after.private_commit_bytes > 0);
            assert!(reading.memory_reference_before_unix_ms <= rss_sampled_at);
            assert!(rss_sampled_at <= reading.memory_reference_after_unix_ms);
            assert!(reading.memory_reference_before_unix_ms <= commit_sampled_at);
            assert!(commit_sampled_at <= reading.memory_reference_after_unix_ms);
            assert_eq!(
                observation.memory_private_working_set().status(),
                Some(MetricStatus::Unavailable)
            );
            assert!(observation.memory_private_working_set().value().is_none());
        }

        println!(
            "PW_NATIVE_ADAPTER_SELF_SMOKE pid={pid} expected_basename={expected_basename} adapter_basename={} creation_filetime_ticks={creation_filetime} cpu_logical_count={} cpu_unit=100ns cpu1_counter={} cpu1_reference_before={} cpu1_reference_after={} cpu1_mono_ns={} cpu1_reference_before_mono_ns={} cpu1_reference_after_mono_ns={} cpu1_logical_count={} cpu1_logical_reference_before={} cpu1_logical_reference_after={} cpu2_counter={} cpu2_reference_before={} cpu2_reference_after={} cpu2_mono_ns={} cpu2_reference_before_mono_ns={} cpu2_reference_after_mono_ns={} cpu2_logical_count={} cpu2_logical_reference_before={} cpu2_logical_reference_after={} cpu_delta_100ns={counter_delta} cpu_window_ns={elapsed_ns} cpu_percent_expected={expected_cpu_percent:.12} cpu_percent_core={actual_cpu_percent:.12} bounded_work_result={workload_result} max_window_ms={} rss1_bytes={} rss1_reference_before={} rss1_reference_before_ms={} rss1_reference_after={} rss1_reference_after_ms={} rss1_sample_ms={} private_commit1_bytes={} private_commit1_reference_before={} private_commit1_reference_after={} private_commit1_sample_ms={} rss2_bytes={} rss2_reference_before={} rss2_reference_before_ms={} rss2_reference_after={} rss2_reference_after_ms={} rss2_sample_ms={} private_commit2_bytes={} private_commit2_reference_before={} private_commit2_reference_after={} private_commit2_sample_ms={} private_working_set=Unavailable partial_rows=1 partial_scan=true enumeration_calls=0",
            first.observation.name().unwrap(),
            second_cpu.normalization().logical_cpu_count(),
            first_cpu.value(),
            process_cpu_100ns(first.cpu_reference_before),
            process_cpu_100ns(first.cpu_reference_after),
            first_cpu.monotonic().nanoseconds(),
            first.cpu_reference_before_monotonic_ns,
            first.cpu_reference_after_monotonic_ns,
            api.processor_counts[0],
            first.processor_count_reference_before,
            first.processor_count_reference_after,
            second_cpu.value(),
            process_cpu_100ns(second.cpu_reference_before),
            process_cpu_100ns(second.cpu_reference_after),
            second_cpu.monotonic().nanoseconds(),
            second.cpu_reference_before_monotonic_ns,
            second.cpu_reference_after_monotonic_ns,
            api.processor_counts[1],
            second.processor_count_reference_before,
            second.processor_count_reference_after,
            SELF_SMOKE_MAX_INTERVAL.as_millis(),
            first.observation.memory_rss().value().unwrap().value(),
            first.memory_reference_before.working_set_bytes,
            first.memory_reference_before_unix_ms,
            first.memory_reference_after.working_set_bytes,
            first.memory_reference_after_unix_ms,
            first.observation.memory_rss().sampled_at_unix_ms().unwrap(),
            first
                .observation
                .memory_private_commit()
                .value()
                .unwrap()
                .value(),
            first.memory_reference_before.private_commit_bytes,
            first.memory_reference_after.private_commit_bytes,
            first
                .observation
                .memory_private_commit()
                .sampled_at_unix_ms()
                .unwrap(),
            second.observation.memory_rss().value().unwrap().value(),
            second.memory_reference_before.working_set_bytes,
            second.memory_reference_before_unix_ms,
            second.memory_reference_after.working_set_bytes,
            second.memory_reference_after_unix_ms,
            second
                .observation
                .memory_rss()
                .sampled_at_unix_ms()
                .unwrap(),
            second
                .observation
                .memory_private_commit()
                .value()
                .unwrap()
                .value(),
            second.memory_reference_before.private_commit_bytes,
            second.memory_reference_after.private_commit_bytes,
            second
                .observation
                .memory_private_commit()
                .sampled_at_unix_ms()
                .unwrap(),
        );
    }
}
