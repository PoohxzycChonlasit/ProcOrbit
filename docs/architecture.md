# ProcOrbit Architecture and Verification Boundaries

ProcOrbit is a Windows-first Qt desktop process monitor. This note records the
small set of module boundaries and invariants needed to change and verify the
current application safely.

## Runtime path

1. `app/main.py` acquires `SingleInstanceGuard` before importing the Qt UI.
   The production mutex and show event retain stable names; a secondary
   production launch may signal the primary window.
2. `PythonWatchApp` in `app/ui.py` builds the Qt application, `MonitorWindow`,
   tray actions, and a `MonitorWorker`. Its worker factory is reused by
   `restart_monitor`, which stops and waits for the old thread before attaching
   and starting a replacement.
3. `MonitorWorker` scans on its `QThread`. It emits the universal process
   snapshot and the existing Python workload/history signals.
4. `ProcessInventory` in `app/process_inventory.py` assigns PID plus creation
   time identities, computes snapshot semantics and metrics, and delegates
   origin inspection to the existing origin modules.
5. `MonitorWindow` routes accepted snapshots to the Home model and, when open,
   the All Processes model. Queued worker slots reject events from a detached
   worker; each model rejects duplicate or out-of-order snapshot sequences.

## Process-source boundary

`ProcessSource` in `app/process_source.py` owns process enumeration, launcher
ancestry, and PID lookup. `PsutilProcessSource` is the production adapter and
preserves the existing collection semantics. `MonitorWorker` and UI detail
enrichment use the injected source for per-process access. Aggregate host CPU
and memory sampling remains separate.

Controlled fixtures return `ProcessScan` and `ProcessRecord` values through
the same worker, inventory, signals, and Qt models as production. They can
exercise process appearance, disappearance, identity, partial scans and
denied fields without enumerating unrelated host processes or constructing
`psutil.Process` objects. Adapter-specific mocked tests cover the production
psutil translation separately. Fixture coverage does not prove behavior of
the Windows collector against every real process or permission state.

## Instance ownership

The production guard's secondary-launch behavior must remain intact. The
internal `_for_verification(UUID4)` factory derives a per-run Local namespace
for both the mutex and show event. If that private mutex already exists, a
verification launch refuses ownership without opening or signaling the event.
The random namespace is a verification isolation seam, not proof that a
launched process is primary; native verification must observe the acquired
guard and tie the window to that process.

## Data and privacy

- `app/config.py` resolves configuration, the SQLite history database, and
  heartbeat paths under `%LOCALAPPDATA%\ProcOrbit` and creates directories
  when imported.
- Startup shortcut writes resolve under the `%APPDATA%` Startup folder and
  occur only through the explicit settings action.
- Universal process snapshots are in memory. Detailed Python metadata and
  broader workload history remain opt-in according to the existing defaults.
- Tests that import configuration must set isolated profile environment
  variables before import. Tests must not inspect or restore user history or
  settings.

## Verification levels

- Focused unit tests cover adapter translation, namespace behavior, process
  identity, and restart ordering.
- Offscreen Qt integration can verify that controlled worker snapshots reach
  both process views and that queued signals are delivered safely. It does not
  establish Windows compositor, tray, native process-collector, or desktop
  acceptance.
- `tests/test_runtime_integration.py` exercises the default collector and a
  controlled child. It is explicitly gated because it reads the host process
  table. Keep this distinct from fixture-based testing.
- Native acceptance requires an existing safe disposable Windows session,
  isolated profile, private instance names, primary-instance evidence, both
  views, two restarts, fresh snapshots, clean quit, and relaunch. Do not create
  a new session or infrastructure to manufacture a pass.

## Rust-first controlled-fixture foundation

The Rust candidate is a separate implementation path; the Python modules above
remain the frozen behavioral reference. Do not add unrelated features to the
Python implementation or remove it as part of the foundation slice.

The workspace has three bounded packages: `crates/procorbit-core`,
`crates/procorbit-windows-source`, and `apps/desktop`. The core library owns
process identity, typed metric values, snapshot sequencing, and in-memory
process state; it has no Windows, Tauri, or frontend dependency. The Windows
source crate implements the existing `ProcessSource` boundary and depends on
the core plus Windows bindings only for Windows builds. The desktop app keeps
its deterministic fixture source, Tauri command boundary, and presentation.
On Windows it has a target-specific dependency on the Windows-source crate and
type-checks that source through the same private `ProcessApplication` and
`MonitoringCoordinator` (`Send + Sync`) composition helpers used by the fixture.
`activate_runtime_source` fails closed on `WindowsReadOnlyUnauthorized` and is
unreachable from launch arguments or IPC. The fixture entrypoint supplies only
`FixtureProcessSource`; managed Tauri state and IPC handlers remain concretely
fixture-typed. No launch or command constructs or scans `WindowsProcessSource`. The frontend owns its filter text and other view-only
state.

The process identity is PID plus optional exact Windows FILETIME creation
ticks (100 ns units since 1601 UTC). Missing or zero creation-time evidence
remains explicitly unverified; changed exact ticks for the same PID replace
the prior process row. Unix milliseconds are derived separately for display
and are never used for identity, parent ordering, or CPU baseline keys. The
raw tick representation preserves the value supplied by the OS; it does not
promise that OS timestamp resolution is 100 ns or that distinct process
lifetimes always receive distinct ticks. The `ProcessSource` boundary provides
raw cumulative CPU-time counters with an explicit counter unit, monotonic clock
domain and timestamp, logical-CPU normalization basis, and separate wall-clock
sample time. The Rust core derives host-normalized CPU percentage as `100 ×
CPU-time delta ÷ monotonic elapsed time ÷ logical CPU count`; wall time is not
used to calculate the rate. CPU measurements require advancing samples for the
same verified process lifetime, counter unit, clock domain, and normalization
basis. `ProcessState` owns one bounded baseline per retained lifetime. First
samples, unverified lifetimes, counter resets, invalid intervals, changed
clock/unit/basis, and gaps over 30 seconds produce unknown CPU values until a
fresh baseline supports a new measurement. A non-advancing timestamp does not
replace the last valid same-domain baseline.

CPU group subtotals combine only measurements with the same complete monotonic
window and normalization basis. Each bucket reports how many observed group
members contributed; unknown values, incompatible windows, partial scans, or
unresolved membership keep coverage incomplete. Wall-clock sample times remain
on the metrics and are reported separately from monotonic windows.

Parent evidence distinguishes unknown, no parent, PID-only, exact lifetime
identity, and a temporally validated candidate. A PID match may produce a
candidate only when an observed parent lifetime and strict creation-time order
support it. A candidate is not exact evidence and does not establish verified
ancestry or resource attribution. Exact parent links require observed matching
lifetime identities, strict start-time order, and an acyclic relationship;
stale, mismatched, ambiguous, later-starting, or cyclic links are rejected.

RSS, private working set, and private commit are separate optional byte metrics.
RSS is not summed because shared pages make that sum an invalid estimate of
unique physical memory. Host-level CPU and physical memory are collected
independently through `HostMetricsObservation` / `HostMetricsSnapshot` (never
derived from summed process RSS). On Windows, `procorbit-windows-source` reads `GetSystemTimes` (where `kernel`
includes `idle`; utilization is derived in `procorbit-core` from advancing
monotonic counter deltas with `total = delta_kernel + delta_user` and `busy =
total - delta_idle`) and `GetActiveProcessorGroupCount`. Whole-host CPU
utilization is emitted only when single-group scope (`processor_group_count ==
1`) and compatible non-unavailable provenance are established; multi-group
(`processor_group_count > 1`), unknown scope, or provenance changes fail closed
or require a fresh compatible baseline (`Unavailable` /
`WaitingForFreshBaseline`). `GlobalMemoryStatusEx` supplies physical memory
(`used = ullTotalPhys - ullAvailPhys` with `ullTotalPhys > 0` and
`ullAvailPhys <= ullTotalPhys`). Host CPU and memory failures remain
independent; desktop IPC exposes `hostMetrics` with exact decimal `u64` byte
strings while keeping runtime execution fixture-only.
Private-memory aggregation reports a known subtotal,
member coverage, unknown statuses, and the timestamp range of measured
contributors; unknown values are not treated as zero. The controlled fixture
supplies private-memory values only when explicitly present in its input.

`procorbit-windows-source` is a read-only adapter, not a production runtime
connection. It uses bounded `K32EnumProcesses` retries and marks unresolved
exact-fill results partial. Per-process failures remain separate from scan
completeness: access-denied rows keep unknown identity and metrics, while a PID
that disappeared before `OpenProcess` is omitted. PID 0 is excluded as the
System Idle pseudo-process and duplicate PIDs make the scan partial. The source
opens one process handle with `PROCESS_QUERY_LIMITED_INFORMATION`, reads exact
creation FILETIME and cumulative kernel/user counters through that same handle,
and closes it through RAII. CPU counters retain 100 ns units, use checked
addition, and carry a per-process monotonic timestamp and the active logical
CPU count; the core continues to derive CPU utilization and lifetime baselines.
When a nonzero creation FILETIME verifies the lifetime, the adapter also reads
the OS-reported Application User Model ID from that same handle. A validated
AUMID is namespaced as an application key and bound to the exact process
identity; a deterministic AUMID-derived label is used because this boundary
does not look up package manifests or paths for localized names. Missing,
inaccessible, malformed, or unsupported IDs produce no application claim.
Metric wall timestamps remain separate and are not replaced by one scan-wide
sample time. A complete scan means the PID buffer was fully read; sequential
per-process observations are not an atomic system-wide snapshot.
`K32GetProcessMemoryInfo` supplies working-set bytes and `PrivateUsage` commit
bytes. Private working set remains explicitly unavailable in this minimal
adapter; it is not inferred from either other value. Image paths are queried
only to derive a basename; the full path is not returned or retained after the
query. Parent evidence remains unknown because PID enumeration alone does not
prove a parent lifetime. The adapter's deterministic API-seam tests never call
the real collector; successful offline compilation does not validate live
Windows process collection. The desktop fixture still does not validate WebView
behavior, runtime isolation, or desktop acceptance.
Unknown metrics carry a reason and no value; measured zero remains numeric
zero. Unknown observations preserve their wall-clock attempt time when
available. Snapshot IPC carries each row's current-scan observation state
separately from per-metric values and timestamps. The desktop presents retained
rows as stale, keeps unknown values distinct from zero, and reports missing,
invalid, or future metric timestamps without calling them fresh.

Application attribution is a separate Rust-core fact. An opaque
`ApplicationIdentity` and its display label are carried by evidence bound to
one exact `ProcessIdentity`; the resolver preserves explicit evidence
provenance (`SyntheticFixture` or `WindowsAumid`) end-to-end through snapshot
state, IPC (`"syntheticFixture"` or `"windowsAumid"`), and TypeScript/UI
validation without inferring provenance from names or IDs. The resolver returns
explicit attribution, tentative attribution, conflicting candidates, or unknown
for missing, stale, mixed-provenance (`ConflictingEvidenceSource`), or
unverified-lifetime evidence. PID equality cannot verify application evidence
when creation time is missing or zero. Process names, basenames, PIDs, and
parent links do not create application identity. The controlled fixture
supplies explicit or tentative synthetic evidence. The Windows source supplies
explicit OS-reported AUMID evidence only when the API succeeds for a verified
lifetime; it does not infer membership from executable names or ancestry. AUMID
evidence identifies an application-model identity but does not establish
ownership, trust, or a localized display name. The Windows source remains
unconnected to desktop runtime and fixture IPC; internal desktop snapshot
helpers reuse the generic `ProcessApplication<S>` seam while Tauri managed
state and commands remain fixture-typed. Snapshot IPC preserves per-attribution
provenance, and application grouping includes only currently observed,
explicitly attributed rows. Tentative, conflicting, unknown, and retained rows
stay outside application groups. Existing display-name grouping remains a
separate convenience view and does not verify an application. The current
source does not support workspace attribution or exhaustive real-world
application identity, and collects no command lines, environment variables,
package manifests, or retained full executable paths.

Workload roles are a separate Rust-core fact and do not imply an application
identity or workspace association. `WorkloadRoleEvidence` carries one
synthetic role claim bound to an exact `ProcessIdentity`; the resolver
attributes only verified lifetimes with current, unambiguous evidence. Missing
and wrong-lifetime evidence, conflicting claims, unverified lifetimes, and
retained rows remain unknown, conflicting, or stale across IPC. The Inspector
labels attributed roles as synthetic fixture evidence. The fixture demonstrates
an Editor and Worker sharing one application identity, a Build tool, and a
Coding agent with no application attribution. It does not classify live
processes, group by role, associate workspaces, or total resources by role.

The application assigns increasing snapshot sequences and the state accepts
only newer raw scans. Raw `ProcessObservation`/`ProcessScan` inputs are distinct
from reconciled `ProcessSample`/`ProcessSnapshot` outputs; retained rows cannot
be replayed as fresh observations or advance CPU baselines. A partial scan
retains unseen rows for one partial omission. A second consecutive partial
omission expires the retained row without claiming process exit; a complete
scan removes unseen rows. A missing process is therefore not treated as
terminated unless the scan is complete. The frozen Python reference and
`tests/test_universal_processes.py` remain behavioral comparators for existing
identity, unknown-value, partial-scan, stale-time, and sequence behavior; they
do not establish the Rust-specific counter-window or private-memory semantics.

The desktop fixture exposes `get_process_snapshot`, `refresh_process_snapshot`,
and `get_process_resource_aggregate`, registered in both the Tauri handler and
generated app-command manifest. The first passively returns the last accepted
fixture snapshot; it does not consume an observation. The second consumes
exactly one scripted observation after an explicit user request. A source
failure returns an error and leaves the last accepted snapshot, sequence, and
CPU baselines unchanged. Exhausted fixture data remains an error rather than
replaying old observations. The resource aggregate command is a read-only query
scoped to one currently observed, verified process lifetime and the exact
snapshot sequence shown by the UI; stale sequences and identity mismatches are
rejected. It uses `ProcessRelationships` to summarize only exact observed
subtree members. CPU buckets remain separate by monotonic sampling window and
normalization basis. Private Commit and Private Working Set are returned as
coverage-aware known subtotals with unknown counts and measurement-time ranges;
RSS is never summed. The aggregate query does not refresh the source. None of
the three commands invokes the Windows source, and the fixture has no timer or
background polling. Its capability names only the `main` window and these
three commands; every command checks the window label. Snapshot IPC carries
exact FILETIME creation ticks as a decimal string for JavaScript-safe identity
transport, separate display time, row observation state, and distinct RSS,
private-commit, and private-working-set metrics with their own values, statuses,
and timestamps. Aggregate monotonic-window and byte totals also cross IPC as
decimal strings so JavaScript does not round them. Workspace association is a
separate Rust-owned field: observed fixture rows report `unavailable` because
workspace evidence is not collected; retained rows report `stale`. Application
identity, workload role, and parent links do not imply workspace ownership.
Origin evidence is not collected or exposed. Unsupported private working set
remains unavailable. The fixture app has no shell, filesystem,
remote-content, or process-mutation plugin. Its local assets use a restrictive
content security policy. Tauri documents that registered commands otherwise
apply across windows and provides `AppManifest::commands` and capabilities for
explicit restriction
([capabilities and command permissions](https://v2.tauri.app/security/capabilities/),
[frontend commands](https://v2.tauri.app/develop/calling-rust/),
[content security policy](https://v2.tauri.app/security/csp/)).

The desktop frontend uses Next.js with React and TypeScript as a static export
loaded by Tauri 2. It provides Overview and Processes views sharing one
snapshot state and manual refresh lifecycle (no duplicate collectors or
automatic polling). Overview displays host CPU and physical memory bars from
`hostMetrics` (synthetic in fixture mode) and ranks only eligible observed
processes, linking selected consumers directly to the existing Process
Inspector by exact verified lifetime identity. It does not require a production Node.js server, SSR, Server
Actions, or a separate HTTP backend. Rust remains the authoritative domain
implementation; the current desktop fixture continues to provide deterministic
data. Its Windows-source connection is compile-time only: the desktop checks
the existing adapter against the shared source boundary, while fixture startup
and IPC remain synthetic and cannot construct or scan it. Native resource
measurements must include WebView subprocesses, and keyboard and screen-reader
behavior still need native validation under separate authority. Tauri uses the
operating system's WebView rather than bundling one ([Tauri security model](https://v2.tauri.app/security/)).

### Reviewed candidate builds

The isolated Tauri build uses a reusable candidate manifest rather than a
mission-specific path allowlist. `build-output-policy.mjs --tauri-isolated
--write-candidate-manifest` records the full base revision, each exact modified
or added path with its byte size and SHA-256, and the complete resulting source
fingerprint. New source files are admitted only when they appear in that
manifest. Deletions, renames, staged changes, unsafe or linked files, and any
missing, extra, or changed candidate entry fail closed. Owner and generated
paths under `target/`, `apps/desktop/gen/`, `apps/desktop/ui/out/`, and the
untracked `apps/desktop/ui/AGENTS.md` remain outside the source snapshot and
are preserved.

The manifest digest pins candidate bytes; it is not approval. Before a build,
an independent reviewer must inspect the exact candidate and manifest digest,
and the primary must verify that response through the trusted review channel.
The runner checks the manifest digest supplied for that invocation but does
not authenticate reviewer identity or approval. The build copies the verified
tracked baseline and explicitly admitted additions into a fresh source root,
adds the separately verified frontend export, and checks the entire file set
before Cargo. After Cargo, only the reviewed files and the Tauri-generated
`apps/desktop/gen/schemas/` and
`apps/desktop/permissions/autogenerated/` trees are accepted. Cargo resolves
offline with the lockfile and a separate fresh target directory. The only
configuration overlay changes `frontendDist` to that existing export; `ui/out`
is never regenerated by this path, and protected outputs and owner files are
checked for preservation.

The observed local toolchain is Rust/Cargo 1.98.0 with the
`x86_64-pc-windows-msvc` target; Visual Studio 2022 Build Tools and Windows SDK
10.0.26100 are installed. The selected Tauri and Serde versions are pinned in
the desktop manifest and must resolve offline; no dependency installation is
part of this slice. First-party source and assets for which the project has
rights are licensed under MIT; third-party crates and assets remain subject to
their own license terms. No third-party dependency source is vendored in this
source repository. Source licensing does not clear binary redistribution:
target-specific notice review, packaging, signing, native acceptance, and
redistribution remain separate release constraints. The prior source baseline
is published. The static compile-time source link and offline build-policy
verification do not establish native acceptance or release readiness. Gate A
remains BLOCKED / NOT ACCEPTED, Gate B remains NOT RUN, and binary distribution
remains unauthorized.

### Verification runtime ownership and lifecycle

The Rust desktop executable is verification-only and requires exactly the
`--verify-instance <canonical lowercase UUID v4> --profile-root <path>`
arguments. The supplied profile root must already exist on a local disk, be a
trusted disposable location, and remain controlled by the verification owner
for the full run. The executable checks that it is absolute, normalized, local,
and free of reparse points, but these checks cannot prevent a trusted parent
from being replaced concurrently. The executable does not inspect account
settings or create the supplied root. It creates and
owns only `Local\ProcOrbit.RustFixture.Verify.<UUID>.Instance`; it never opens
the Python production mutex or its show event. A duplicate verification token
fails before the fixture monitor or Tauri runtime starts. The guard stays on the main thread for the full Tauri event loop; after
`App::run_return` returns, the desktop calls `MonitoringCoordinator::shutdown_and_wait`
to block new refreshes and wait for any single in-flight scan before releasing
the instance guard. `MonitoringCoordinator<S>` in `procorbit-core` enforces at
most one scan in flight (rejecting overlapping refreshes immediately with
`RefreshInProgress`), keeps `latest_snapshot()` reads independent of slow
collection via an `RwLock<Option<Arc<ProcessSnapshot>>>`, preserves the latest
accepted snapshot on failure, and rejects refreshes once shutdown begins.
`refresh_process_snapshot` is an async Tauri command that calls
`MonitoringCoordinator::try_begin_refresh` to admit at most one refresh before
scheduling synchronous collection on `tauri::async_runtime::spawn_blocking`.
Overlapping and post-shutdown requests are rejected immediately without queue
accumulation; dropping `RefreshPermit` on scheduling failure or task panic
releases admission and unblocks `shutdown_and_wait`. `get_process_snapshot` and
`get_process_resource_aggregate` continue reading `latest_snapshot()` without
waiting on collection. Off-thread dispatch does not establish native UI
responsiveness, mid-scan cancellation, or bounded shutdown latency without
native runtime evidence. Because `ProcessSource::scan` is synchronous and
non-cancellable, shutdown does not cancel an active scan or guarantee bounded
shutdown latency beyond the source's scan completion.

The configured `main` window is not auto-created. Startup validates the
supplied profile root, rejects relative, traversing, remote, or reparse-point
paths, and creates a previously unused `verification/<UUID>` directory under
that root. Existing per-run paths and setup errors fail closed.
The explicit WebView data directory is assigned before the window is built;
the directory is retained after normal shutdown or startup failure and is not
cleaned by the application. Tauri owns the window/WebView lifecycle; the Rust
fixture starts no background collector thread and does not terminate child or
unrelated processes.

Top-level navigation is allowed only to the Tauri asset origin
`http://tauri.localhost` without credentials or a port. New-window requests
are denied. The existing restrictive CSP and read-only command allowlist remain
in force. Deterministic tests cover argument validation, distinct private
namespaces, fresh profile creation and reuse rejection, unsafe paths, and URL
allow/deny decisions. These checks do not prove that native WebView2 honors the
assigned directory, that the mutex is observed across processes, or that
native UI and shutdown behavior are correct; those remain runtime qualification
requirements.

## Native runtime qualification plan

Run this only after separate authority and availability of a safe disposable
Windows session. Record the OS, application build, and WebView2 runtime versions.
For fixed cold-start and warmed-idle intervals, measure startup time, CPU, and
both working set and private bytes across the full application process group,
including WebView subprocesses. Repeat the controlled run and report the raw
observations and spread. Agree resource budgets before treating any measurement
as a pass or fail; no thresholds are set by this fixture slice.

Exercise the desktop with keyboard-only navigation and a Windows screen reader.
Check focus order and visibility, accessible names and values, and announcements
for unknown metrics, stale samples, reload progress, and reload failure. Record
accessibility findings separately from resource measurements. This plan does
not authorize native launch or host process enumeration, and neither
qualification has been run.
