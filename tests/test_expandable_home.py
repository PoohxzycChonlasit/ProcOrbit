from __future__ import annotations

import os
import math
import shutil
import subprocess
import sys
import tempfile
import time
import unittest
from dataclasses import replace
from pathlib import Path


ROOT = Path(__file__).resolve().parents[1]
APP = ROOT / "app"
os.environ.setdefault("QT_QPA_PLATFORM", "offscreen")
sys.path.insert(0, str(APP))

import psutil  # noqa: E402
from PySide6.QtCore import QEventLoop, QTimer, Qt  # noqa: E402
from PySide6.QtGui import QIcon  # noqa: E402
from PySide6.QtWidgets import QApplication  # noqa: E402

from activity_categories import ACTIVITY_CATEGORIES, map_activity_category  # noqa: E402
from application_identity import (  # noqa: E402
    ApplicationIdentity,
    ApplicationIdentityResolver,
    _is_local_file_path,
    resolve_application_identity,
)
from expandable_home import (  # noqa: E402
    ExpandableProcessHome,
    ProcessCategoryFilterProxy,
    ProcessCategoryModel,
    _started_at,
)
from process_classifier import BROWSERS, DESKTOP, GAMES, JAVASCRIPT, PYTHON, SYSTEM, UNKNOWN  # noqa: E402
from process_identity import ProcessIdentity  # noqa: E402
from process_inventory import (  # noqa: E402
    ProcessInventory,
    ProcessMeasurements,
    ProcessRecord,
    ProcessSample,
    ProcessSnapshot,
)
from process_origin import ProcessOrigin, WorkspaceAttribution  # noqa: E402


def _sample(
    pid: int,
    name: str,
    category: str,
    *,
    created: float | None = 100.0,
    parent: str | None = None,
    workspace: str | None = None,
    executable: str | None = None,
    uptime: float | None = 5.0,
    cpu: float | None = 1.0,
    memory: float | None = 12.0,
    sampled_at: float = 100.0,
) -> ProcessSample:
    origin = None
    if workspace is not None:
        attribution = WorkspaceAttribution(
            state="inferred",
            path=workspace,
            sources=("working directory",),
            markers=("package.json",),
            reason="Workspace inferred from observed working directory and project marker.",
            evidence=(f"Working directory resolves under {workspace}.",),
        )
        origin = ProcessOrigin(
            executable=executable,
            executable_status=None,
            working_directory=workspace,
            working_directory_status=None,
            launch_arguments=("node.exe", "server.js"),
            launch_arguments_status=None,
            parent_identity=None,
            parent_status="Parent was not present in this snapshot",
            workspace=attribution,
            sampled_at=sampled_at,
        )
    return ProcessSample(
        identity=ProcessIdentity(pid, created),
        name=name,
        category=category,
        category_reason=f"Matched test category {category}.",
        cpu_pct=cpu,
        memory_mb=memory,
        uptime_sec=uptime,
        parent_pid=10 if parent else None,
        parent_name=parent,
        executable=executable,
        cpu_sampled_at=sampled_at if cpu is not None else None,
        memory_sampled_at=sampled_at if memory is not None else None,
        cpu_status="Access denied" if cpu is None else None,
        memory_status="Unavailable" if memory is None else None,
        executable_status=None,
        origin=origin,
    )


def _snapshot(sequence: int, at: float, items, *, complete=True) -> ProcessSnapshot:
    return ProcessSnapshot(tuple(items), at, sequence, complete)


def _visible_process_count(proxy) -> int:
    return sum(
        proxy.rowCount(proxy.index(row, 0))
        for row in range(proxy.rowCount())
    )


class ActivityCategoryTests(unittest.TestCase):
    def test_observed_and_explicit_process_names_map_to_proposed_groups(self):
        cases = (
            (_sample(1, "node.exe", JAVASCRIPT), "Development & Runtimes"),
            (_sample(2, "msedge.exe", BROWSERS), "Browsers & Web"),
            (_sample(3, "ChatGPT.exe", DESKTOP), "AI & Local Models"),
            (_sample(4, "steamwebhelper.exe", UNKNOWN), "Games & Launchers"),
            (_sample(5, "obs64.exe", DESKTOP), "Creative & Media"),
            (_sample(6, "Discord.exe", DESKTOP), "Communication"),
            (_sample(7, "notepad.exe", DESKTOP), "Desktop & Utilities"),
            (_sample(8, "postgres.exe", UNKNOWN, parent="services.exe"), "Background Services"),
            (_sample(9, "svchost.exe", SYSTEM), "Windows & System"),
            (_sample(10, "unknown-vendor.exe", UNKNOWN), "Other / Unidentified"),
        )
        for sample, expected in cases:
            with self.subTest(process=sample.name):
                self.assertEqual(map_activity_category(sample), expected)
        self.assertEqual(len(ACTIVITY_CATEGORIES), 10)
        self.assertEqual(
            map_activity_category(
                _sample(11, "vendor-helper.exe", UNKNOWN),
                application_description="ChatGPT Desktop",
            ),
            "AI & Local Models",
        )

    def test_unknown_and_inaccessible_processes_do_not_fabricate_identity(self):
        sample = _sample(
            101,
            "vendor-helper.exe",
            UNKNOWN,
            created=None,
            uptime=None,
            cpu=None,
            memory=None,
        )
        identity = resolve_application_identity(None, sample.name)
        self.assertEqual(identity.display_name, sample.name)
        self.assertEqual(identity.publisher_status, "Unavailable")
        self.assertEqual(identity.signature_status, "Not checked")
        self.assertFalse(sample.identity.verified)


class ExpandableProcessModelTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.app = QApplication.instance() or QApplication([])

    def setUp(self):
        self.resolver = ApplicationIdentityResolver()
        self.model = ProcessCategoryModel(self.resolver)
        self.proxy = ProcessCategoryFilterProxy()
        self.proxy.setSourceModel(self.model)

    def test_incremental_tree_search_category_filter_pid_reuse_and_origin(self):
        items = [
            _sample(201, "node.exe", JAVASCRIPT, created=201.0, workspace="C:/work/api"),
            _sample(202, "node.exe", JAVASCRIPT, created=202.0, workspace="C:/work/web"),
            _sample(203, "msedge.exe", BROWSERS),
            _sample(204, "Discord.exe", DESKTOP),
            _sample(205, "unknown.exe", UNKNOWN, created=None, uptime=None),
        ]
        self.assertTrue(self.model.apply_snapshot(_snapshot(1, 100.0, items)))
        self.assertEqual(self.model.rowCount(), 10)
        self.assertEqual(len(self.model._nodes), 5)
        self.assertFalse(self.model.apply_snapshot(_snapshot(1, 99.0, items)))

        self.proxy.set_search_text("202")
        self.assertEqual(_visible_process_count(self.proxy), 1)
        self.proxy.set_search_text("C:/work/api")
        self.assertEqual(_visible_process_count(self.proxy), 1)
        self.proxy.set_search_text("")
        self.proxy.set_category_filter("Browsers & Web")
        self.assertEqual(self.proxy.rowCount(), 1)
        self.assertEqual(_visible_process_count(self.proxy), 1)

        replacement = _sample(201, "node.exe", JAVASCRIPT, created=999.0, workspace="C:/work/new")
        self.proxy.set_category_filter("All categories")
        self.assertTrue(self.model.apply_snapshot(_snapshot(2, 102.0, [replacement], complete=False)))
        self.assertEqual(len(self.model._nodes), 5)
        self.assertIn(ProcessIdentity(201, 999.0), self.model._nodes)
        self.assertNotIn(ProcessIdentity(201, 201.0), self.model._nodes)

        self.assertTrue(self.model.apply_snapshot(_snapshot(3, 103.0, [], complete=True)))
        self.assertEqual(len(self.model._nodes), 0)
        self.assertEqual(self.model.rowCount(), 10)

    def test_application_metadata_is_distinct_from_process_identity(self):
        executable = r"C:\Program Files\nodejs\node.exe"
        sample = _sample(301, "node.exe", JAVASCRIPT, created=77.0, executable=executable)
        identity = ApplicationIdentity(
            display_name="Node.js Runtime",
            executable_name="node.exe",
            file_description="Node.js Runtime",
            publisher="OpenJS Foundation",
            publisher_status="Version resource text; not verified",
            signature_status="Not checked",
            application_association="Node.js Runtime",
            association_status="Inferred from executable version-resource description",
            metadata_source="Local executable version resource",
        )
        key = self.resolver.key_for_path(executable)
        self.resolver._cache[key] = (identity, QIcon())
        self.model.apply_snapshot(_snapshot(1, 100.0, [sample]))
        process_index = self.model.index(0, 0, self.model.index(0, 0))
        self.assertEqual(self.model.data(process_index), "Node.js Runtime")
        self.assertEqual(self.model.sample_at(process_index).identity, ProcessIdentity(301, 77.0))
        self.assertNotEqual(identity.display_name, str(sample.identity.pid))

    def test_cached_file_description_can_refine_an_unknown_process_category(self):
        executable = r"C:\Apps\vendor-helper.exe"
        sample = _sample(302, "vendor-helper.exe", UNKNOWN, executable=executable)
        identity = ApplicationIdentity(
            display_name="ChatGPT Desktop",
            executable_name="vendor-helper.exe",
            file_description="ChatGPT Desktop",
            publisher="Example Publisher",
            publisher_status="Version resource text; not verified",
            signature_status="Not checked",
            application_association="ChatGPT Desktop",
            association_status="Inferred from executable version-resource description",
            metadata_source="Local executable version resource",
        )
        self.resolver._cache[self.resolver.key_for_path(executable)] = (identity, QIcon())
        self.model.apply_snapshot(_snapshot(1, 100.0, [sample]))
        category = next(item for item in self.model.categories if item.name == "AI & Local Models")
        self.assertEqual(len(category.children), 1)
        self.assertEqual(category.children[0].sample.identity, sample.identity)

    def test_async_metadata_refines_category_without_replacing_process_identity(self):
        executable = r"C:\Apps\vendor-helper.exe"
        sample = _sample(306, "vendor-helper.exe", UNKNOWN, executable=executable)
        self.resolver._pending = {
            f"blocked-{index}" for index in range(self.resolver.MAX_PENDING_LOOKUPS)
        }
        self.model.apply_snapshot(_snapshot(1, 100.0, [sample]))
        self.resolver._pending.clear()
        identity = ApplicationIdentity(
            display_name="ChatGPT Desktop",
            executable_name="vendor-helper.exe",
            file_description="ChatGPT Desktop",
            publisher=None,
            publisher_status="Unavailable",
            signature_status="Not checked",
            application_association="ChatGPT Desktop",
            association_status="Inferred from executable version-resource description",
            metadata_source="Local executable version resource",
        )
        key = self.resolver.key_for_path(executable)
        self.model._assets_resolved(key, identity, QIcon())
        node = self.model._nodes[sample.identity]
        self.assertEqual(node.category, "AI & Local Models")
        self.assertEqual(node.identity.display_name, "ChatGPT Desktop")
        self.assertEqual(node.sample.identity, sample.identity)

    def test_empty_snapshot_keeps_all_categories_and_shows_empty_count(self):
        view = ExpandableProcessHome()
        view.apply_snapshot(_snapshot(1, 100.0, []))
        self.assertEqual(view.source_model.rowCount(), 10)
        self.assertEqual(len(view.source_model._nodes), 0)
        self.assertEqual(
            view.source_model.data(view.source_model.index(0, 0)),
            "Development & Runtimes  ·  0",
        )
        self.assertIn("0 observed processes", view.status.text())
        view.close()

    def test_observation_quality_explains_missing_identity_and_resources(self):
        sample = _sample(
            307,
            "restricted-helper.exe",
            UNKNOWN,
            created=None,
            executable=None,
            uptime=None,
            cpu=None,
            memory=None,
        )
        self.model.apply_snapshot(_snapshot(1, 100.0, [sample]))
        node = self.model._nodes[sample.identity]
        quality = self.model._observation_quality(node)
        self.assertIn("PID-only identity", quality)
        self.assertIn("executable path unavailable", quality)
        self.assertIn("CPU: Access denied", quality)
        self.assertIn("memory: Unavailable", quality)

    def test_partial_inventory_marks_retained_rows_and_full_start_time(self):
        first = _sample(303, "python.exe", PYTHON, created=1_700_000_000.0)
        self.model.apply_snapshot(_snapshot(1, 100.0, [first]))
        partial = _sample(304, "node.exe", JAVASCRIPT, created=1_700_000_001.0)
        self.model.apply_snapshot(_snapshot(2, 102.0, [partial], complete=False))
        old_node = self.model._nodes[first.identity]
        self.assertEqual(old_node.observation_status, "Retained · partial scan")
        self.assertIn("PID + creation-time identity", self.model._observation_quality(old_node))
        self.model.apply_snapshot(_snapshot(3, 104.0, [first, partial], complete=True))
        self.assertEqual(old_node.observation_status, "Observed · complete scan")
        self.assertTrue(_started_at(first.identity.created_at).startswith("2023-"))
        self.assertEqual(len(self.model._category_icons), 10)
        self.assertTrue(all(not icon.isNull() for icon in self.model._category_icons.values()))

    def test_metadata_lookup_retries_after_pending_limit_was_reached(self):
        executable = r"C:\Apps\retry-later.exe"
        sample = _sample(305, "retry-later.exe", UNKNOWN, executable=executable)
        self.resolver._pending = {
            f"blocked-{index}" for index in range(self.resolver.MAX_PENDING_LOOKUPS)
        }
        self.model.apply_snapshot(_snapshot(1, 100.0, [sample]))
        key = self.resolver.key_for_path(executable)
        self.assertNotIn(key, self.resolver._pending)

        self.resolver._pending.clear()
        self.model.apply_snapshot(_snapshot(2, 102.0, [sample]))
        self.assertIn(key, self.resolver._pending)

    def test_expand_collapse_state_survives_process_updates_and_motion_is_disabled(self):
        view = ExpandableProcessHome()
        sample = _sample(401, "python.exe", PYTHON)
        view.apply_snapshot(_snapshot(1, 100.0, [sample]))
        first_category = view.proxy_model.index(0, 0)
        view.toggle_expansion()
        self.assertTrue(view.tree.isExpanded(first_category))
        self.assertFalse(view.tree.isAnimated())
        view.apply_snapshot(_snapshot(2, 102.0, [sample]))
        first_category_after = view.proxy_model.index(0, 0)
        self.assertTrue(view.tree.isExpanded(first_category_after))
        view.toggle_expansion()
        self.assertFalse(view.tree.isExpanded(first_category_after))
        view.close()

    def test_local_icon_and_version_metadata_lookup_is_asynchronous_and_bounded(self):
        app = QApplication.instance()
        resolver = ApplicationIdentityResolver()
        resolved = []
        resolver.resolved.connect(lambda key, identity, icon: resolved.append((identity, icon)))
        lookup_started = time.perf_counter()
        identity = resolver.request(sys.executable, "python.exe")
        self.assertEqual(identity.executable_name.casefold(), Path(sys.executable).name.casefold())
        self.assertEqual(identity.signature_status, "Not checked")
        loop = QEventLoop()
        timer = QTimer()
        timer.setInterval(10)
        timer.timeout.connect(lambda: loop.quit() if resolved else None)
        timer.start()
        QTimer.singleShot(3000, loop.quit)
        loop.exec()
        timer.stop()
        lookup_ms = (time.perf_counter() - lookup_started) * 1000.0
        self.assertTrue(resolved, "local metadata/icon lookup did not return")
        loaded_identity, icon = resolved[0]
        self.assertEqual(loaded_identity.executable_name.casefold(), Path(sys.executable).name.casefold())
        self.assertEqual(loaded_identity.signature_status, "Not checked")
        self.assertLessEqual(len(resolver._cache), resolver.MAX_CACHE_ENTRIES)
        self.assertIsInstance(icon, QIcon)
        if os.name == "nt" and _is_local_file_path(sys.executable):
            self.assertFalse(icon.isNull(), "local executable icon was accessible but not resolved")
        self.assertFalse(_is_local_file_path(r"\\server\share\private.exe"))
        print(
            "APPLICATION_IDENTITY_METRICS "
            f"lookup_ms={lookup_ms:.2f} icon_available={not icon.isNull()} "
            f"metadata_available={bool(loaded_identity.file_description or loaded_identity.publisher)}"
        )

    def test_1000_process_home_updates_search_and_expansion_are_bounded(self):
        process = psutil.Process(os.getpid())
        before_rss = process.memory_info().rss
        cpu_started = time.process_time()
        view_started = time.perf_counter()
        view = ExpandableProcessHome()
        view_init_ms = (time.perf_counter() - view_started) * 1000.0
        items = []
        names = (
            ("node.exe", JAVASCRIPT),
            ("msedge.exe", BROWSERS),
            ("python.exe", PYTHON),
            ("ChatGPT.exe", DESKTOP),
            ("unknown.exe", UNKNOWN),
        )
        for index in range(1000):
            name, category = names[index % len(names)]
            items.append(_sample(
                10_000 + index,
                name,
                category,
                created=10_000.0 + index,
                executable=None,
                workspace=(f"C:/work/project-{index % 20}" if category == JAVASCRIPT else None),
                sampled_at=100.0,
            ))
        started = time.perf_counter()
        view.apply_snapshot(_snapshot(1, 100.0, items))
        self.app.processEvents()
        update_ms = (time.perf_counter() - started) * 1000.0
        search_started = time.perf_counter()
        view.search.setText("10999")
        self.app.processEvents()
        search_ms = (time.perf_counter() - search_started) * 1000.0
        self.assertEqual(_visible_process_count(view.proxy_model), 1)
        view.search.clear()
        self.app.processEvents()
        repeated_update_ms = []
        for sequence in range(2, 12):
            updated_items = [
                replace(
                    item,
                    cpu_pct=(float(sequence) % 70.0),
                    memory_mb=(item.memory_mb or 0.0) + sequence / 100.0,
                    uptime_sec=(item.uptime_sec or 0.0) + sequence,
                    cpu_sampled_at=100.0 + sequence,
                    memory_sampled_at=100.0 + sequence,
                )
                for item in items
            ]
            update_started = time.perf_counter()
            view.apply_snapshot(_snapshot(sequence, 100.0 + sequence, updated_items))
            self.app.processEvents()
            repeated_update_ms.append((time.perf_counter() - update_started) * 1000.0)
        repeated_sorted = sorted(repeated_update_ms)
        update_p95_ms = repeated_sorted[max(0, math.ceil(0.95 * len(repeated_sorted)) - 1)]
        expand_started = time.perf_counter()
        view.toggle_expansion()
        self.app.processEvents()
        expand_ms = (time.perf_counter() - expand_started) * 1000.0
        collapse_started = time.perf_counter()
        view.toggle_expansion()
        self.app.processEvents()
        collapse_ms = (time.perf_counter() - collapse_started) * 1000.0
        cpu_ms = (time.process_time() - cpu_started) * 1000.0
        rss_delta = max(0, process.memory_info().rss - before_rss)
        self.assertEqual(len(view.source_model._nodes), 1000)
        self.assertEqual(_visible_process_count(view.proxy_model), 1000)
        self.assertFalse(view.tree.isAnimated())
        print(
            "EXPANDABLE_HOME_METRICS "
            f"processes=1000 view_init_ms={view_init_ms:.2f} first_list_ms={update_ms:.2f} "
            f"search_ms={search_ms:.2f} repeated_update_median_ms="
            f"{sorted(repeated_update_ms)[len(repeated_update_ms)//2]:.2f} "
            f"repeated_update_p95_ms={update_p95_ms:.2f} "
            f"expand_ms={expand_ms:.2f} collapse_ms={collapse_ms:.2f} "
            f"cpu_ms={cpu_ms:.2f} rss_delta_mib={rss_delta / (1024 * 1024):.3f}"
        )
        view.close()


@unittest.skipUnless(
    os.environ.get("PROCORBIT_RUN_CONTROLLED_HOME_TESTS") == "1",
    "controlled children are owner-gated because a running ProcOrbit instance may observe them",
)
class ControlledHomeIntegrationTests(unittest.TestCase):
    def test_controlled_python_and_node_processes_are_grouped_by_live_inventory(self):
        if os.name != "nt":
            self.skipTest("controlled process integration is Windows-only")
        import ctypes

        kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
        kernel32.OpenMutexW.argtypes = (ctypes.c_uint32, ctypes.c_int, ctypes.c_wchar_p)
        kernel32.OpenMutexW.restype = ctypes.c_void_p
        handle = kernel32.OpenMutexW(0x00100000, False, "Local\\ProcOrbit.Instance")
        if handle:
            kernel32.CloseHandle(handle)
            self.skipTest("ProcOrbit is active; refusing to create observed children")
        error = ctypes.get_last_error()
        if error != 2:
            self.skipTest(f"mutex preflight was inconclusive (Windows error {error})")
        node = shutil.which("node.exe") or shutil.which("node")
        if not node:
            self.skipTest("Node.js is not installed")

        app = QApplication.instance() or QApplication([])
        with tempfile.TemporaryDirectory(prefix="procorbit-home-live-") as directory:
            root = Path(directory)
            python_root = root / "python-project"
            node_root = root / "node-project"
            python_root.mkdir()
            node_root.mkdir()
            (python_root / "pyproject.toml").write_text("[project]\nname='fixture'\n", encoding="utf-8")
            (node_root / "package.json").write_text("{}", encoding="utf-8")
            children = []
            view = ExpandableProcessHome()
            inventory = ProcessInventory(origin_lookups_per_snapshot=64)
            try:
                children.append(subprocess.Popen(
                    [sys.executable, "-c", "import time; time.sleep(60)"],
                    cwd=python_root,
                    stdin=subprocess.DEVNULL,
                    stdout=subprocess.DEVNULL,
                    stderr=subprocess.DEVNULL,
                    creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
                ))
                children.append(subprocess.Popen(
                    [node, "-e", "setInterval(() => {}, 1000)"],
                    cwd=node_root,
                    stdin=subprocess.DEVNULL,
                    stdout=subprocess.DEVNULL,
                    stderr=subprocess.DEVNULL,
                    creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
                ))
                deadline = time.monotonic() + 15.0
                sequence = 0
                found = False
                while time.monotonic() < deadline:
                    records = {}
                    for child in children:
                        try:
                            proc = psutil.Process(child.pid)
                            records[child.pid] = ProcessRecord(
                                proc,
                                child.pid,
                                proc.ppid(),
                                proc.name(),
                                proc.create_time(),
                                ProcessMeasurements(),
                            )
                        except psutil.Error:
                            continue
                    snapshot = inventory.collect(records, enumeration_complete=True)
                    sequence += 1
                    view.apply_snapshot(snapshot)
                    app.processEvents()
                    found = all(
                        any(item.identity.pid == child.pid for item in snapshot.items)
                        for child in children
                    )
                    if found and all(
                        item.origin is not None and item.origin.workspace.state == "inferred"
                        for item in snapshot.items
                    ):
                        break
                    time.sleep(0.1)
                self.assertTrue(found, "controlled processes did not reach the home model")
                found_by_pid = {
                    node.sample.identity.pid: node
                    for node in view.source_model._nodes.values()
                }
                self.assertEqual(
                    found_by_pid[children[0].pid].sample.origin.workspace.path,
                    str(python_root),
                )
                self.assertEqual(
                    found_by_pid[children[1].pid].sample.origin.workspace.path,
                    str(node_root),
                )
                self.assertEqual(len({node.sample.identity for node in found_by_pid.values()}), 2)
            finally:
                for child in children:
                    if child.poll() is None:
                        child.terminate()
                        child.wait(timeout=5)
                view.close()


if __name__ == "__main__":
    unittest.main()
