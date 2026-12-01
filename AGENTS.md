# ProcOrbit Repository Guide

Use English for repository work. Keep changes within an authorized product or
verification scope; preserve the current working tree, untracked owner files,
and temporary runtime directories.

## Context and ownership

- [README.md](README.md) is the product status, licensing, and developer entry
  point.
- [docs/architecture.md](docs/architecture.md) maps the application seams,
  invariants, writable paths, and verification limits.
- The floating-widget prototype is design research using synthetic data. Its
  README is not a production design-system specification.

## Runtime and verification boundaries

- `app/main.py` acquires the production single-instance guard before importing
  Qt. Production launches use the stable mutex and show-event names.
- `MonitorWorker` receives its `ProcessSource` at construction. The production
  adapter owns per-process psutil reads; controlled tests inject a fixture
  source. Do not add direct per-process psutil calls outside that adapter.
- Set `LOCALAPPDATA`, `APPDATA`, `TEMP`, `TMP`, `USERPROFILE`, and `HOME` to a
  disposable profile before importing application modules in a verification
  process. `app/config.py` creates directories during import. Startup-shortcut
  writes use the `APPDATA` profile and are not part of ordinary tests.
- `QT_QPA_PLATFORM=offscreen` verifies Qt state and event delivery, not native
  Windows rendering or desktop acceptance.
- `tests/test_runtime_integration.py` is opt-in because it enumerates the host
  process table and launches a controlled child. Keep it disabled in routine
  suite runs unless a separately isolated Windows verification authorizes it.
- Native acceptance requires a safe disposable Windows session, isolated
  application data, the verification-only private instance namespace, proof
  of the primary instance, and observable UI state. A mutex preflight or exit
  code alone is not proof.

## Verification

Use the repository's declared dependencies without installing or upgrading
them. Run focused regressions during changes and the full applicable suite
before review. Record skipped and gated tests explicitly. Do not equate
offscreen checks or a successful test command with native acceptance.
