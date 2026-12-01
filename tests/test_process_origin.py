from __future__ import annotations

import os
import shutil
import statistics
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path
from unittest.mock import patch


ROOT = Path(__file__).resolve().parents[1]
APP = ROOT / "app"
os.environ.setdefault("QT_QPA_PLATFORM", "offscreen")
sys.path.insert(0, str(APP))

import psutil  # noqa: E402
from PySide6.QtCore import Qt  # noqa: E402
from PySide6.QtWidgets import QApplication  # noqa: E402

from process_identity import ProcessIdentity  # noqa: E402
from process_inventory import (  # noqa: E402
    ProcessInventory,
    ProcessMeasurements,
    ProcessRecord,
)
from process_model import ProcessFilterProxyModel  # noqa: E402
from process_origin import (  # noqa: E402
    ProcessOriginInspector,
    _path_argument_evidence,
    redact_arguments,
)
from process_origin_dialog import ProcessOriginDialog  # noqa: E402
from process_window import ProcessWindow  # noqa: E402


class FakeOriginProcess:
    def __init__(
        self,
        *,
        executable: str,
        cwd: str | None,
        argv: list[str] | None,
        cwd_error=None,
        cmdline_error=None,
    ):
        self.executable = executable
        self.directory = cwd
        self.arguments = argv
        self.cwd_error = cwd_error
        self.cmdline_error = cmdline_error
        self.environ_reads = 0

    def exe(self):
        return self.executable

    def cwd(self):
        if self.cwd_error:
            raise self.cwd_error
        return self.directory

    def cmdline(self):
        if self.cmdline_error:
            raise self.cmdline_error
        return self.arguments

    def environ(self):
        self.environ_reads += 1
        raise AssertionError("environment must never be read")

    def cpu_times(self):
        return type("Cpu", (), {"user": 0.0, "system": 0.0})()

    def memory_info(self):
        return type("Memory", (), {"rss": 1024})()


def _record(
    pid: int,
    name: str,
    *,
    created: float,
    proc,
    ppid: int | None = None,
) -> ProcessRecord:
    return ProcessRecord(
        proc=proc,
        pid=pid,
        ppid=ppid,
        name=name,
        created_at=created,
        measurements=ProcessMeasurements(
            cpu_total_sec=0.0,
            memory_rss_bytes=1024,
        ),
        sample_metrics=False,
    )


def _project(parent: Path, name: str, marker: str) -> Path:
    directory = parent / name
    directory.mkdir(parents=True)
    (directory / marker).write_text("{}", encoding="utf-8")
    return directory


def _fake_process(executable: str, cwd: Path | None, argv: list[str] | None):
    return FakeOriginProcess(
        executable=executable,
        cwd=str(cwd) if cwd is not None else None,
        argv=argv,
    )


class ProcessOriginUnitTests(unittest.TestCase):
    def test_same_python_and_node_runtime_names_map_to_distinct_roots(self):
        with tempfile.TemporaryDirectory(prefix=".test-runtime-origin-", dir=ROOT) as temporary:
            base = Path(temporary)
            node_a = _project(base, "node-a", "package.json")
            node_b = _project(base, "node-b", "package.json")
            python_a = _project(base, "python-a", "pyproject.toml")
            python_b = _project(base, "python-b", "pyproject.toml")
            records = {
                101: _record(
                    101, "node.exe", created=10,
                    proc=_fake_process(r"C:\Program Files\nodejs\node.exe", node_a, ["node.exe", "-e", "setInterval(()=>{},1000)"]),
                ),
                102: _record(
                    102, "node.exe", created=11,
                    proc=_fake_process(r"C:\Program Files\nodejs\node.exe", node_b, ["node.exe", "-e", "setInterval(()=>{},1000)"]),
                ),
                103: _record(
                    103, "python.exe", created=12,
                    proc=_fake_process(r"C:\Python312\python.exe", python_a, ["python.exe", "-c", "pass"]),
                ),
                104: _record(
                    104, "python.exe", created=13,
                    proc=_fake_process(r"C:\Python312\python.exe", python_b, ["python.exe", "-c", "pass"]),
                ),
            }

            snapshot = ProcessInventory().collect(
                records, sampled_at=100, monotonic_at=1
            )
            by_pid = {item.identity.pid: item for item in snapshot.items}
            self.assertEqual(by_pid[101].origin.workspace.path, str(node_a))
            self.assertEqual(by_pid[102].origin.workspace.path, str(node_b))
            self.assertEqual(by_pid[103].origin.workspace.path, str(python_a))
            self.assertEqual(by_pid[104].origin.workspace.path, str(python_b))
            self.assertEqual(snapshot.origin_inspections, 4)

    def test_workspace_conflict_is_ambiguous_and_exposes_its_evidence(self):
        with tempfile.TemporaryDirectory(prefix=".test-runtime-origin-", dir=ROOT) as temporary:
            base = Path(temporary)
            cwd = _project(base, "cwd-project", "package.json")
            arg = _project(base, "argument-project", "pyproject.toml")
            script = arg / "main.py"
            script.write_text("pass\n", encoding="utf-8")
            record = _record(
                201,
                "python.exe",
                created=20,
                proc=_fake_process(
                    r"C:\Python312\python.exe",
                    cwd,
                    ["python.exe", str(script)],
                ),
            )
            result = ProcessInventory().collect(
                {201: record}, sampled_at=100, monotonic_at=1
            ).items[0].origin.workspace
            self.assertEqual(result.state, "ambiguous")
            self.assertIsNone(result.path)
            self.assertEqual(len(result.evidence), 2)

    def test_one_unresolved_direct_path_prevents_a_single_root_claim(self):
        with tempfile.TemporaryDirectory(prefix=".test-runtime-origin-", dir=ROOT) as temporary:
            base = Path(temporary)
            cwd = _project(base, "known-project", "package.json")
            unresolved = base / "unresolved"
            unresolved.mkdir()
            script = unresolved / "task.py"
            script.write_text("pass\n", encoding="utf-8")
            record = _record(
                207,
                "python.exe",
                created=20,
                proc=_fake_process(
                    "python.exe", cwd, ["python.exe", str(script)]
                ),
            )
            with patch.object(ProcessOriginInspector, "MAX_ANCESTORS", 1):
                result = ProcessInventory().collect(
                    {207: record}, sampled_at=100, monotonic_at=1
                ).items[0].origin.workspace
            self.assertEqual(result.state, "ambiguous")
            self.assertIsNone(result.path)
            self.assertIn("could not be resolved", result.reason)

    def test_dotnet_workspace_uses_project_file_marker(self):
        with tempfile.TemporaryDirectory(prefix=".test-runtime-origin-", dir=ROOT) as temporary:
            project = _project(Path(temporary), "dotnet-app", "example.csproj")
            child = project / "src"
            child.mkdir()
            result = ProcessInventory().collect(
                {
                    208: _record(
                        208,
                        "dotnet.exe",
                        created=20,
                        proc=_fake_process(
                            r"C:\Program Files\dotnet\dotnet.exe",
                            child,
                            ["dotnet.exe", "example.dll"],
                        ),
                    )
                },
                sampled_at=100,
                monotonic_at=1,
            ).items[0].origin.workspace
            self.assertEqual(result.state, "inferred")
            self.assertEqual(result.path, str(project))
            self.assertIn("example.csproj", result.markers)

    def test_explicit_monorepo_marker_wins_over_nested_package_marker(self):
        with tempfile.TemporaryDirectory(prefix=".test-runtime-origin-", dir=ROOT) as temporary:
            root = Path(temporary)
            (root / "pnpm-workspace.yaml").write_text(
                "packages:\n  - packages/*\n", encoding="utf-8"
            )
            package = _project(root / "packages", "web-app", "package.json")
            source = package / "src"
            source.mkdir()
            result = ProcessInventory().collect(
                {
                    209: _record(
                        209,
                        "node.exe",
                        created=20,
                        proc=_fake_process("node.exe", source, ["node.exe", "-e", "pass"]),
                    )
                },
                sampled_at=100,
                monotonic_at=1,
            ).items[0].origin.workspace
            self.assertEqual(result.state, "inferred")
            self.assertEqual(result.path, str(root))
            self.assertIn("pnpm-workspace.yaml", result.markers)

    def test_markerless_directory_is_ambiguous_not_fabricated_as_root(self):
        with tempfile.TemporaryDirectory(prefix=".test-runtime-origin-", dir=ROOT) as temporary:
            directory = Path(temporary) / "plain"
            directory.mkdir()
            with patch.object(ProcessOriginInspector, "MAX_ANCESTORS", 1):
                sample = ProcessInventory().collect(
                    {
                        202: _record(
                            202,
                            "node.exe",
                            created=20,
                            proc=_fake_process(
                                "node.exe", directory, ["node.exe", "-e", "pass"]
                            ),
                        )
                    },
                    sampled_at=100,
                    monotonic_at=1,
                ).items[0]
            self.assertEqual(sample.origin.workspace.state, "ambiguous")
            self.assertIsNone(sample.origin.workspace.path)

    def test_runtime_installation_path_is_never_used_as_workspace(self):
        with tempfile.TemporaryDirectory(prefix=".test-runtime-origin-", dir=ROOT) as temporary:
            runtime = _project(Path(temporary), "runtime", "package.json")
            proc = _fake_process(
                str(runtime / "node.exe"),
                None,
                ["node.exe"],
            )
            origin = ProcessInventory().collect(
                {203: _record(203, "node.exe", created=20, proc=proc)},
                sampled_at=100,
                monotonic_at=1,
            ).items[0].origin
            self.assertEqual(origin.workspace.state, "unavailable")
            self.assertIsNone(origin.workspace.path)

    def test_permission_and_missing_metadata_are_reported_without_losing_process(self):
        denied = FakeOriginProcess(
            executable="node.exe",
            cwd=None,
            argv=None,
            cwd_error=psutil.AccessDenied(204),
            cmdline_error=psutil.AccessDenied(204),
        )
        missing = FakeOriginProcess(
            executable="python.exe",
            cwd=None,
            argv=None,
        )
        snapshot = ProcessInventory().collect(
            {
                204: _record(204, "node.exe", created=20, proc=denied),
                205: _record(205, "python.exe", created=21, proc=missing),
            },
            sampled_at=100,
            monotonic_at=1,
        )
        by_pid = {item.identity.pid: item for item in snapshot.items}
        self.assertEqual(by_pid[204].origin.working_directory_status, "Access denied")
        self.assertEqual(by_pid[204].origin.launch_arguments_status, "Access denied")
        self.assertEqual(by_pid[204].origin.workspace.state, "unavailable")
        self.assertEqual(by_pid[205].origin.workspace.state, "unavailable")
        self.assertEqual(snapshot.origin_permission_denied, 2)
        self.assertEqual(denied.environ_reads, 0)
        self.assertEqual(missing.environ_reads, 0)

    def test_origin_cache_is_bound_to_pid_and_creation_time(self):
        with tempfile.TemporaryDirectory(prefix=".test-runtime-origin-", dir=ROOT) as temporary:
            base = Path(temporary)
            first_root = _project(base, "first", "package.json")
            second_root = _project(base, "second", "package.json")
            inventory = ProcessInventory()
            first = _record(
                206, "node.exe", created=10,
                proc=_fake_process("node.exe", first_root, ["node.exe", "-e", "pass"]),
            )
            first_result = inventory.collect(
                {206: first}, sampled_at=20, monotonic_at=1
            )
            reused = _record(
                206, "node.exe", created=30,
                proc=_fake_process("node.exe", second_root, ["node.exe", "-e", "pass"]),
            )
            second_result = inventory.collect(
                {206: reused}, sampled_at=31, monotonic_at=2
            )
            self.assertEqual(first_result.items[0].origin.workspace.path, str(first_root))
            self.assertEqual(second_result.items[0].identity, ProcessIdentity(206, 30))
            self.assertEqual(second_result.items[0].origin.workspace.path, str(second_root))
            self.assertEqual(second_result.origin_inspections, 1)

    def test_metadata_lookups_are_bounded_and_round_robin(self):
        with tempfile.TemporaryDirectory(prefix=".test-runtime-origin-", dir=ROOT) as temporary:
            root = Path(temporary)
            records = {
                pid: _record(
                    pid, "node.exe", created=float(pid),
                    proc=_fake_process("node.exe", None, ["node.exe", "-e", "pass"]),
                )
                for pid in range(301, 311)
            }
            inventory = ProcessInventory(origin_lookups_per_snapshot=3)
            counts = []
            for tick in range(4):
                snapshot = inventory.collect(
                    records,
                    sampled_at=100 + tick,
                    monotonic_at=1 + tick,
                )
                counts.append(snapshot.origin_inspections)
            self.assertEqual(counts, [3, 3, 3, 1])

    def test_parent_identity_requires_verified_creation_order(self):
        parent = _record(
            401, "python.exe", created=10,
            proc=_fake_process("python.exe", None, ["python.exe"]),
        )
        child = _record(
            402, "node.exe", created=20, ppid=401,
            proc=_fake_process("node.exe", None, ["node.exe"]),
        )
        result = ProcessInventory().collect(
            {401: parent, 402: child}, sampled_at=100, monotonic_at=1
        )
        child_origin = next(item for item in result.items if item.identity.pid == 402).origin
        self.assertEqual(child_origin.parent_identity, ProcessIdentity(401, 10))

        reused_parent = _record(
            401, "python.exe", created=30,
            proc=_fake_process("python.exe", None, ["python.exe"]),
        )
        rejected = ProcessInventory().collect(
            {401: reused_parent, 402: child}, sampled_at=100, monotonic_at=1
        )
        rejected_child = next(
            item for item in rejected.items if item.identity.pid == 402
        ).origin
        self.assertIsNone(rejected_child.parent_identity)
        self.assertIn("newer", rejected_child.parent_status)

        after_exit = ProcessInventory().collect(
            {402: child}, sampled_at=100, monotonic_at=1
        ).items[0].origin
        self.assertIsNone(after_exit.parent_identity)
        self.assertIn("not present", after_exit.parent_status)

    def test_missing_creation_time_never_caches_origin_or_verifies_parent(self):
        parent = _record(
            403, "python.exe", created=10,
            proc=_fake_process("python.exe", None, ["python.exe"]),
        )
        child = _record(
            404, "node.exe", created=None, ppid=403,
            proc=_fake_process("node.exe", None, ["node.exe"]),
        )
        inventory = ProcessInventory()
        first = inventory.collect(
            {403: parent, 404: child}, sampled_at=100, monotonic_at=1
        )
        child_origin = next(
            item for item in first.items if item.identity.pid == 404
        ).origin
        self.assertIsNone(child_origin.parent_identity)
        self.assertIn("unverified", child_origin.parent_status)
        second = inventory.collect(
            {403: parent, 404: child}, sampled_at=101, monotonic_at=2
        )
        self.assertEqual(second.origin_inspections, 1)

    def test_inline_code_and_module_arguments_are_not_mistaken_for_paths(self):
        self.assertEqual(
            _path_argument_evidence(
                "node.exe", ["node.exe", "-e", "run('C:/private/secret.js')", "next.js"]
            ),
            (),
        )
        self.assertEqual(
            _path_argument_evidence(
                "python.exe", ["python.exe", "-m", "module", "private_script.py"]
            ),
            (),
        )
        self.assertEqual(
            _path_argument_evidence(
                "node.exe",
                ["node.exe", "--token", r"C:\private\workspace\secret.js"],
            ),
            (),
        )
        self.assertEqual(
            _path_argument_evidence(
                "node.exe", ["node.exe", "--config", "https://user:secret@example.test"]
            ),
            (),
        )
        safe, redacted = redact_arguments(
            ["-c", "password='secret'", "--api-key=sentinel"]
        )
        self.assertTrue(redacted)
        self.assertEqual(safe, ("-c", "<inline code omitted>", "--api-key=<redacted>"))
        self.assertNotIn("secret", repr(safe))
        safe_inline, _ = redact_arguments(["--eval=console.log('SENTINEL')"])
        self.assertEqual(safe_inline, ("--eval=<inline code omitted>",))
        self.assertNotIn("SENTINEL", repr(safe_inline))

    def test_sensitive_values_are_redacted_without_hiding_ordinary_key_words(self):
        safe, redacted = redact_arguments(
            [
                "--token",
                "TOKEN_SENTINEL",
                "https://user:PASS_SENTINEL@example.test/?access_key=QUERY_SENTINEL",
                "monkey=value",
                "Bearer BEARER_SENTINEL",
            ]
        )
        self.assertTrue(redacted)
        for sentinel in (
            "TOKEN_SENTINEL",
            "PASS_SENTINEL",
            "QUERY_SENTINEL",
            "BEARER_SENTINEL",
        ):
            self.assertNotIn(sentinel, repr(safe))
        self.assertIn("monkey=value", safe)


class ProcessOriginQtTests(unittest.TestCase):
    def test_origin_column_search_and_inspection_action(self):
        app = QApplication.instance() or QApplication([])
        with tempfile.TemporaryDirectory(prefix=".test-runtime-origin-", dir=ROOT) as temporary:
            project = _project(Path(temporary), "ui-project", "package.json")
            record = _record(
                501, "node.exe", created=50,
                proc=_fake_process("node.exe", project, ["node.exe", "-e", "pass"]),
            )
            unrelated = _record(
                502,
                "notepad.exe",
                created=51,
                proc=_fake_process("notepad.exe", None, ["notepad.exe"]),
            )
            snapshot = ProcessInventory().collect(
                {501: record, 502: unrelated}, sampled_at=100, monotonic_at=1
            )
            window = ProcessWindow()
            try:
                window.apply_snapshot(snapshot)
                origin_column = window.source_model.columnCount() - 1
                self.assertEqual(
                    window.source_model.index(0, origin_column).data(),
                    str(project),
                )
                window.table.sortByColumn(
                    origin_column, Qt.SortOrder.AscendingOrder
                )
                app.processEvents()
                self.assertEqual(window.proxy_model.rowCount(), 2)
                window.search.setText("ui-project")
                self.assertEqual(window.proxy_model.rowCount(), 1)
                current = window.proxy_model.index(0, 0)
                window.table.setCurrentIndex(current)
                self.assertTrue(window.inspect_origin_button.isEnabled())
                with patch.object(ProcessOriginDialog, "exec", return_value=0) as show_dialog:
                    window.inspect_origin_button.click()
                    show_dialog.assert_called_once()
                window.search.clear()
                window.search.setText("not-a-workspace")
                self.assertEqual(window.proxy_model.rowCount(), 0)
            finally:
                window.close()
                app.processEvents()

    def test_incremental_origin_refresh_updates_active_workspace_search(self):
        app = QApplication.instance() or QApplication([])
        with tempfile.TemporaryDirectory(prefix=".test-runtime-origin-", dir=ROOT) as temporary:
            base = Path(temporary)
            records = {}
            projects = {}
            for offset in range(4):
                pid = 601 + offset
                project = _project(base, f"workspace-{offset + 1}", "package.json")
                projects[pid] = project
                records[pid] = _record(
                    pid,
                    "node.exe",
                    created=60 + offset,
                    proc=_fake_process("node.exe", project, ["node.exe", "-e", "pass"]),
                )

            inventory = ProcessInventory(origin_lookups_per_snapshot=2)
            window = ProcessWindow()
            try:
                first = inventory.collect(
                    records, sampled_at=100, monotonic_at=1
                )
                window.apply_snapshot(first)
                window.search.setText("workspace-4")
                self.assertEqual(window.proxy_model.rowCount(), 0)

                second = inventory.collect(
                    records, sampled_at=101, monotonic_at=2
                )
                self.assertEqual(second.origin_inspections, 2)
                window.apply_snapshot(second)
                self.assertEqual(window.proxy_model.rowCount(), 1)
                self.assertEqual(
                    window.proxy_model.index(0, 1).data(),
                    "604",
                )
                updated = next(
                    window.source_model.sample_at(row)
                    for row in range(window.source_model.rowCount())
                    if window.source_model.sample_at(row).identity.pid == 604
                )
                self.assertEqual(updated.origin.workspace.path, str(projects[604]))
            finally:
                window.close()
                app.processEvents()


class RealProcessOriginIntegrationTests(unittest.TestCase):
    def test_controlled_node_and_python_processes_have_distinct_origins(self):
        if os.name == "nt":
            import ctypes

            kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
            kernel32.OpenMutexW.argtypes = (
                ctypes.c_uint32, ctypes.c_int, ctypes.c_wchar_p
            )
            kernel32.OpenMutexW.restype = ctypes.c_void_p
            handle = kernel32.OpenMutexW(
                0x00100000, False, "Local\\ProcOrbit.Instance"
            )
            if handle:
                kernel32.CloseHandle(handle)
                self.skipTest(
                    "a ProcOrbit instance is active; refusing to create observed children"
                )
            mutex_error = ctypes.get_last_error()
            if mutex_error != 2:
                self.skipTest(
                    f"mutex preflight was inconclusive (Windows error {mutex_error})"
                )

        node = shutil.which("node.exe") or shutil.which("node")
        if not node:
            self.skipTest("Node.js is not installed in this development environment")

        children: list[subprocess.Popen] = []
        with tempfile.TemporaryDirectory(prefix=".test-runtime-origin-", dir=ROOT) as temporary:
            base = Path(temporary)
            node_a = _project(base, "node-a", "package.json")
            node_b = _project(base, "node-b", "package.json")
            python_a = _project(base, "python-a", "pyproject.toml")
            python_b = _project(base, "python-b", "pyproject.toml")

            def spawn(command, cwd):
                child = subprocess.Popen(
                    command,
                    cwd=cwd,
                    stdin=subprocess.DEVNULL,
                    stdout=subprocess.DEVNULL,
                    stderr=subprocess.DEVNULL,
                    creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
                )
                children.append(child)
                return child

            try:
                node_children = [
                    spawn([node, "-e", "setInterval(() => {}, 1000)"], node_a),
                    spawn([node, "-e", "setInterval(() => {}, 1000)"], node_b),
                ]
                python_children = [
                    spawn([sys.executable, "-c", "import time; time.sleep(60)"], python_a),
                    spawn([sys.executable, "-c", "import time; time.sleep(60)"], python_b),
                ]

                parent_proc = psutil.Process(os.getpid())
                parent_record = _record(
                    parent_proc.pid,
                    parent_proc.name(),
                    created=parent_proc.create_time(),
                    proc=parent_proc,
                )
                records = {parent_record.pid: parent_record}
                for child in node_children + python_children:
                    process = psutil.Process(child.pid)
                    deadline = time.monotonic() + 5
                    while time.monotonic() < deadline:
                        try:
                            if process.is_running() and process.status() != psutil.STATUS_ZOMBIE:
                                process.name()
                                break
                        except psutil.Error:
                            time.sleep(0.02)
                    process_name = process.name()
                    record = _record(
                        process.pid,
                        process_name,
                        created=process.create_time(),
                        ppid=process.ppid(),
                        proc=process,
                    )
                    records[record.pid] = record

                inventory = ProcessInventory()
                start = time.perf_counter()
                first = inventory.collect(
                    records,
                    sampled_at=time.time(),
                    monotonic_at=time.monotonic(),
                )
                first_total_ms = (time.perf_counter() - start) * 1000
                by_pid = {item.identity.pid: item for item in first.items}
                expected = {
                    node_children[0].pid: node_a,
                    node_children[1].pid: node_b,
                    python_children[0].pid: python_a,
                    python_children[1].pid: python_b,
                }
                for pid, project in expected.items():
                    self.assertEqual(by_pid[pid].origin.workspace.state, "inferred")
                    self.assertEqual(by_pid[pid].origin.workspace.path, str(project))
                    self.assertTrue(by_pid[pid].identity.verified)
                    self.assertEqual(
                        by_pid[pid].origin.parent_identity,
                        ProcessIdentity(os.getpid(), parent_record.created_at),
                    )

                start = time.perf_counter()
                second = inventory.collect(
                    records,
                    sampled_at=time.time() + 1,
                    monotonic_at=time.monotonic() + 1,
                )
                second_total_ms = (time.perf_counter() - start) * 1000
                self.assertEqual(first.origin_inspections, 5)
                self.assertEqual(second.origin_inspections, 0)
                enabled_ms = []
                disabled_ms = []
                origin_scan_ms = []
                for iteration in range(9):
                    modes = (True, False) if iteration % 2 else (False, True)
                    pair = {}
                    for enabled in modes:
                        sample_inventory = ProcessInventory(
                            origin_lookups_per_snapshot=8 if enabled else 0
                        )
                        started = time.perf_counter()
                        sample_snapshot = sample_inventory.collect(
                            records,
                            sampled_at=time.time(),
                            monotonic_at=time.monotonic(),
                        )
                        elapsed_ms = (time.perf_counter() - started) * 1000
                        pair[enabled] = elapsed_ms
                        if enabled:
                            origin_scan_ms.append(
                                sample_snapshot.origin_inspection_ms
                            )
                    enabled_ms.append(pair[True])
                    disabled_ms.append(pair[False])
                deltas = [
                    enabled_value - disabled_value
                    for enabled_value, disabled_value in zip(enabled_ms, disabled_ms)
                ]
                print(
                    "REAL_ORIGIN_METRICS "
                    f"controlled_processes=4 first_inspection_count={first.origin_inspections} "
                    f"first_origin_ms={first.origin_inspection_ms:.3f} "
                    f"first_total_ms={first_total_ms:.3f} "
                    f"cached_total_ms={second_total_ms:.3f} "
                    f"enabled_vs_disabled_median_ms={statistics.median(deltas):.3f} "
                    f"enabled_vs_disabled_max_ms={max(deltas):.3f} "
                    f"origin_scan_median_ms={statistics.median(origin_scan_ms):.3f}"
                )
            finally:
                for child in reversed(children):
                    if child.poll() is None:
                        try:
                            child.terminate()
                            child.wait(timeout=5)
                        except (OSError, subprocess.TimeoutExpired):
                            # This fallback targets only the exact child Popen
                            # object created by this test.
                            if child.poll() is None:
                                child.kill()
                                child.wait(timeout=5)


if __name__ == "__main__":
    unittest.main()
