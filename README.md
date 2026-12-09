# ProcOrbit

**Current checkpoint:** Python/Qt is the frozen behavioral reference. The Rust/Tauri preview is fixture-based; application identity work is source-level evidence, not acceptance of live process collection, native attribution, or a product release.


## Intelligent Process Monitor & Control

ProcOrbit is an intelligent process monitor and control application. Its goal
is to make local processes easier to understand, with clear resource history,
safe user-controlled actions, quick access from a global widget, and useful
security visibility without requiring an AI service.

## Development direction

ProcOrbit is being developed Windows-first. macOS support may follow after the
process, startup, widget, and packaging boundaries are designed and validated
for that platform.

## Current implementation status

The source currently includes Windows-first process enumeration, PID plus
creation-time identity, conservative process categories, an incremental Qt
process table, search, sorting, and category filtering. Universal process
snapshots stay in memory. The existing Python workload monitor and its local
history remain part of the source; private Python metadata persistence is
opt-in.

Focused tests cover process-source translation, worker replacement, and
controlled snapshots reaching both Home and All Processes through Qt's event
loop. Fixture-driven Qt checks use the offscreen platform; they do not prove
native Windows rendering or desktop acceptance. The default-collector runtime
integration is opt-in because it enumerates the host process table and starts
a controlled child. Native desktop acceptance and an installer have not been
verified or released.

The Python implementation is now a frozen behavioral reference while a
separate Rust-first foundation is developed. The current Rust candidate has a
core library and a deterministic Tauri fixture application; it reads no live
processes and is not an accepted replacement or release. Its desktop UI uses
Next.js static export with React, TypeScript, and Tailwind CSS inside Tauri 2.
Native resource and accessibility validation remain open.

The following capabilities are **planned** and are not implemented product
features:

- **Universal resource history:** durable history for the universal process
  inventory; current persisted history covers Python workloads only.
- **Global widget:** quick access to process status and controls from a desktop
  widget or global launcher.
- **Safe process management:** explicit confirmation and identity checks before
  stopping a process.
- **Security visibility:** carefully scoped visibility into network activity,
  ports, and other relevant process signals.

## Development and licensing

First-party source and project assets are licensed under the MIT License; see
[LICENSE](LICENSE). That license does not grant rights to third-party
components or artwork. Runtime dependencies are declared in `requirements.txt`
and are not bundled in this repository. Source licensing is separate from
binary distribution; Qt/PySide6 notices and redistribution requirements must
be reviewed before a binary package or installer is created.

## Development checks

Run the tests from an environment that already has the declared dependencies.
This PowerShell example sets an isolated profile before Python imports any
application modules; the generated profile is left under `%TEMP%` for
inspection or cleanup after the command exits.

```powershell
$names = @("LOCALAPPDATA", "APPDATA", "TEMP", "TMP", "USERPROFILE", "HOME", "QT_QPA_PLATFORM")
$previous = @{}
foreach ($name in $names) { $previous[$name] = [Environment]::GetEnvironmentVariable($name, "Process") }
try {
    $profileRoot = Join-Path $env:TEMP ("ProcOrbit-tests-" + [guid]::NewGuid().ToString("N"))
    New-Item -ItemType Directory -Path $profileRoot | Out-Null
    $env:LOCALAPPDATA = Join-Path $profileRoot "LocalAppData"
    $env:APPDATA = Join-Path $profileRoot "RoamingAppData"
    $env:TEMP = Join-Path $profileRoot "Temp"
    $env:TMP = $env:TEMP
    $env:USERPROFILE = Join-Path $profileRoot "UserProfile"
    $env:HOME = Join-Path $profileRoot "Home"
    @($env:LOCALAPPDATA, $env:APPDATA, $env:TEMP, $env:USERPROFILE, $env:HOME) |
        ForEach-Object { New-Item -ItemType Directory -Path $_ | Out-Null }
    $env:QT_QPA_PLATFORM = "offscreen"
    python -B -m unittest discover -s tests -v
    if ($LASTEXITCODE -ne 0) { throw "The test suite exited with code $LASTEXITCODE" }
} finally {
    foreach ($name in $names) {
        [Environment]::SetEnvironmentVariable($name, $previous[$name], "Process")
    }
}
```

Tests that exercise application runtime state must establish a disposable
profile before importing application modules: configuration paths are resolved
and directories are created during import. The command above temporarily
redirects `LOCALAPPDATA`, `APPDATA`, `TEMP`, `TMP`, `USERPROFILE`, and `HOME`
and restores their prior PowerShell values after the test process exits. The opt-in
collector integration remains a separate Windows verification gate. The
interactive application uses the current Windows user's local application
data directory.

### Rust desktop fixture UI

The frontend lives in `apps/desktop/ui`; the Tauri fixture embeds the static
export from `apps/desktop/ui/out`. Build hooks refuse to replace that directory
unless `PROCORBIT_ALLOW_OUT_REGENERATION=1` is explicitly set. For isolated
verification, set `PROCORBIT_NEXT_ISOLATED_DIST_DIR` to a fresh
`.next-procorbit-<unique-run-id>` path and run `npm run build:isolated`; this
keeps `out` untouched and rejects an existing destination. The Tauri build
rejects isolated-export mode before Cargo runs, so it cannot silently package
stale `out` assets. From the UI directory, run `npm ci` once when setting up
the local environment, then use `npm run typecheck`, `npm test`, and the
appropriately authorized build command. The UI passively
reads the last accepted fixture snapshot and offers an explicit refresh that
consumes one deterministic synthetic observation. The Process Inspector also
requests a read-only Rust summary for the selected verified process lifetime
and current snapshot sequence. It keeps CPU sampling windows separate and
labels private-memory totals as coverage-aware known subtotals; it never sums
RSS. All three commands remain disconnected from the Windows source and do
not establish native Windows acceptance or live-process behavior.

See [AGENTS.md](AGENTS.md) and [docs/architecture.md](docs/architecture.md)
for repository guidance and the current runtime/testability boundaries.
