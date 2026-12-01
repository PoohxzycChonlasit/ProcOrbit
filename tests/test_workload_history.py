from __future__ import annotations

import json
import os
import shutil
import sqlite3
import subprocess
import sys
import tempfile
import time
import tracemalloc
import unittest
from pathlib import Path


ROOT = Path(__file__).resolve().parents[1]
APP = ROOT / "app"
sys.path.insert(0, str(APP))

import psutil  # noqa: E402
from process_classifier import (  # noqa: E402
    BROWSERS,
    CATEGORIES,
    DESKTOP,
    DEVELOPMENT,
    GAMES,
    JAVASCRIPT,
    PYTHON,
    SYSTEM,
    UNKNOWN,
)
from process_identity import ProcessIdentity  # noqa: E402
from process_inventory import ProcessInventory, ProcessMeasurements, ProcessRecord, ProcessSample, ProcessSnapshot  # noqa: E402
from process_origin import ProcessOrigin, WorkspaceAttribution  # noqa: E402
from storage import SCHEMA, Storage  # noqa: E402
from workload_history import WorkloadHistoryTracker  # noqa: E402


def _origin(path: str | None, *, arguments=None, status=None, executable=None) -> ProcessOrigin:
    status = status or ("inferred" if path else "unavailable")
    workspace = WorkspaceAttribution(
        state=status,
        path=path if status == "inferred" else None,
        sources=("working directory",) if path else (),
        markers=("package.json",) if path else (),
        reason="test fixture attribution",
    )
    return ProcessOrigin(
        executable=executable or r"C:\Program Files\nodejs\node.exe",
        executable_status=None,
        working_directory=path,
        working_directory_status=None if path else "Access denied",
        launch_arguments=tuple(arguments) if arguments is not None else None,
        launch_arguments_status=None if arguments is not None else "Unavailable",
        parent_identity=ProcessIdentity(10, 9.0),
        parent_status="Parent identity verified",
        workspace=workspace,
        sampled_at=100.0,
    )


def _sample(
    pid: int,
    created_at: float | None,
    *,
    name="node.exe",
    category=JAVASCRIPT,
    path=r"C:\work\project",
    arguments=("node.exe", "server.js"),
    cpu=1.25,
    memory=24.0,
    metric_time=100.0,
) -> ProcessSample:
    return ProcessSample(
        identity=ProcessIdentity(pid, created_at),
        name=name,
        category=category,
        category_reason="test classification",
        cpu_pct=cpu,
        memory_mb=memory,
        uptime_sec=10.0 if created_at is not None else None,
        parent_pid=10,
        parent_name="powershell.exe",
        executable=r"C:\Program Files\nodejs\node.exe",
        cpu_sampled_at=metric_time,
        memory_sampled_at=metric_time,
        cpu_status=None,
        memory_status=None,
        executable_status=None,
        origin=(
            _origin(
                path,
                arguments=arguments,
                executable=(
                    r"C:\Python312\python.exe"
                    if category == PYTHON
                    else r"C:\Program Files\nodejs\node.exe"
                ),
            )
            if category in {PYTHON, JAVASCRIPT, DEVELOPMENT}
            else None
        ),
    )


def _snapshot(sequence: int, at: float, items=(), *, complete=True) -> ProcessSnapshot:
    return ProcessSnapshot(
        items=tuple(items),
        sampled_at=float(at),
        sequence=int(sequence),
        complete=bool(complete),
    )


def _db_bytes(path: Path) -> int:
    return sum(
        candidate.stat().st_size
        for candidate in (path, Path(str(path) + "-wal"), Path(str(path) + "-shm"))
        if candidate.exists()
    )


class WorkloadHistoryUiTests(unittest.TestCase):
    def test_settings_make_new_history_opt_in_and_disclose_local_collection(self):
        os.environ.setdefault("QT_QPA_PLATFORM", "offscreen")
        from PySide6.QtWidgets import QApplication, QLabel

        from config import DEFAULT_CONFIG
        from ui import HistoryRow, SettingsDialog

        app = QApplication.instance() or QApplication([])
        dialog = SettingsDialog(dict(DEFAULT_CONFIG))
        self.assertFalse(dialog.workload_history.isChecked())
        self.assertFalse(dialog.workload_origin_details.isEnabled())
        self.assertEqual(dialog.history_retention.value(), 90)
        self.assertEqual(dialog.history_session_cap.value(), 10000)
        disclosure = dialog.findChildren(QLabel)
        self.assertTrue(any("Stored only on this device" in label.text() for label in disclosure))

        dialog.workload_history.setChecked(True)
        dialog.workload_origin_details.setChecked(True)
        updated, _startup = dialog.values()
        self.assertTrue(updated["workload_history_enabled"])
        self.assertTrue(updated["persist_workload_origin_details"])

        row = HistoryRow({
            "runtime_kind": "javascript",
            "category": JAVASCRIPT,
            "process_name": "node.exe",
            "pid": 77,
            "observation_state": "closed",
            "session_status": "observed_exit",
            "attribution_status": "inferred",
            "workspace_label": "demo-workspace",
            "first_seen_at": 10.0,
            "last_seen_at": 15.0,
            "duration_s": 5.0,
            "max_rss_mb": 12.0,
        })
        self.assertIn("PID 77", row.title.text())
        self.assertIn("task outcome unknown", row.summary.text())
        dialog.close()
        row.deleteLater()
        app.processEvents()

    def test_history_filters_send_bounded_query_state_through_qt_signals(self):
        os.environ.setdefault("QT_QPA_PLATFORM", "offscreen")
        from PySide6.QtCore import QObject, Signal
        from PySide6.QtGui import QIcon
        from PySide6.QtWidgets import QApplication

        from config import DEFAULT_CONFIG
        from process_classifier import BROWSERS
        from ui import MonitorWindow

        class FakeWorker(QObject):
            snapshot = Signal(object, object)
            process_snapshot_ready = Signal(object)
            history_page_ready = Signal(object)
            alert = Signal(str, str)
            monitor_error = Signal(str)

            def __init__(self):
                super().__init__()
                self.requests = []

            def request_history_page(self, *args, **kwargs):
                self.requests.append((args, kwargs))
                return True

            def set_visible(self, _visible):
                pass

        app = QApplication.instance() or QApplication([])
        worker = FakeWorker()
        window = MonitorWindow(worker, QIcon(), dict(DEFAULT_CONFIG))
        window.show_history()
        window.history_category_filter.setCurrentText(BROWSERS)
        window.history_application_filter.setText("chrome")
        window.history_time_filter.setCurrentIndex(2)

        args, filters = worker.requests[-1]
        self.assertEqual(filters["category"], BROWSERS)
        self.assertEqual(filters["application"], "chrome")
        self.assertAlmostEqual(filters["since"], time.time() - 7 * 86400, delta=2.0)
        self.assertEqual(args[0], window.history_generation)
        self.assertEqual(args[2], window.HISTORY_PAGE_SIZE)

        worker.history_page_ready.emit({
            "generation": window.history_generation,
            "cursor": None,
            "rows": [],
            "has_more": False,
            "next_cursor": None,
        })
        app.processEvents()
        self.assertIn("No sessions match", window.history_status.text())
        rows = [
            {
                "runtime_kind": "javascript",
                "category": JAVASCRIPT,
                "process_name": f"node-{index}.exe",
                "pid": 2000 + index,
                "observation_state": "open",
                "session_status": "running",
                "attribution_status": "unavailable",
                "first_seen_at": 10.0,
                "last_seen_at": 20.0,
                "sample_count": 2,
                "avg_cpu_pct": 1.0,
                "avg_rss_mb": 20.0,
                "max_rss_mb": 25.0,
            }
            for index in range(50)
        ]
        window.show()
        app.processEvents()
        started = time.perf_counter()
        worker.history_page_ready.emit({
            "generation": window.history_generation,
            "cursor": None,
            "rows": rows,
            "has_more": False,
            "next_cursor": None,
        })
        app.processEvents()
        elapsed_ms = (time.perf_counter() - started) * 1000.0
        self.assertEqual(window.history_layout.count(), 50)
        print(
            f"WORKLOAD_HISTORY_UI_METRICS rows=50 page_apply_ms={elapsed_ms:.3f}"
        )
        window.close()
        app.processEvents()


class WorkloadHistoryTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="procorbit-history-")
        self.db_path = Path(self.temp.name) / "history.db"
        self.storage = Storage(self.db_path)
        self.tracker = WorkloadHistoryTracker(write_interval_sec=10.0)
        self.tracker.restore(self.storage)

    def tearDown(self):
        self.storage.close()
        self.temp.cleanup()

    def _rows(self):
        return self.storage.conn.execute(
            "SELECT * FROM sessions ORDER BY id"
        ).fetchall()

    def test_same_name_processes_keep_distinct_identity_and_minimal_origin(self):
        first = _sample(101, 10.0, path=r"C:\work\alpha")
        second = _sample(202, 20.0, path=r"C:\work\beta")
        self.tracker.update(
            self.storage, _snapshot(1, 100.0, [first, second]), enabled=True
        )

        rows = self._rows()
        self.assertEqual(len(rows), 2)
        self.assertEqual({(row["pid"], row["created_at"]) for row in rows}, {
            (101, 10.0), (202, 20.0)
        })
        self.assertEqual({row["workspace_label"] for row in rows}, {"alpha", "beta"})
        for row in rows:
            self.assertEqual(row["runtime_kind"], "javascript")
            self.assertEqual(row["session_status"], "running")
            self.assertIsNone(row["workspace_path"])
            self.assertIsNone(row["launch_arguments_safe"])
            self.assertIsNone(row["exe"])
            self.assertEqual(row["duration_basis"], "observed")
            self.assertEqual(row["category"], JAVASCRIPT)

        write_count = self.tracker.write_operations
        stale = self.tracker.update(
            self.storage, _snapshot(1, 102.0, [first, second]), enabled=True
        )
        self.assertFalse(stale)
        self.assertEqual(self.tracker.write_operations, write_count)
        self.assertEqual(self.storage.history_page(limit=10)["rows"].__len__(), 2)

    def test_all_non_python_categories_are_tracked_without_raw_metadata_or_samples(self):
        categories = tuple(category for category in CATEGORIES if category != PYTHON)
        samples = [
            _sample(
                1100 + index,
                100.0 + index,
                name=f"worker-{index}.exe",
                category=category,
                path=None,
                arguments=None,
            )
            for index, category in enumerate(categories)
        ]
        self.tracker.update(
            self.storage, _snapshot(1, 200.0, samples), enabled=True
        )

        rows = self._rows()
        self.assertEqual(len(rows), len(categories))
        self.assertEqual({row["category"] for row in rows}, set(categories))
        for row in rows:
            self.assertIsNone(row["cmdline"])
            self.assertIsNone(row["cwd"])
            self.assertIsNone(row["workspace_path"])
            self.assertIsNone(row["launch_arguments_safe"])
            self.assertEqual(row["attribution_status"], "unavailable")
        self.assertEqual(
            self.storage.conn.execute(
                "SELECT COUNT(*) FROM samples WHERE session_id IN "
                "(SELECT id FROM sessions WHERE runtime_kind<>'python')"
            ).fetchone()[0],
            0,
        )

    def test_classification_change_keeps_one_pid_creation_identity(self):
        first = _sample(1201, 120.0, category=JAVASCRIPT)
        changed = _sample(1201, 120.0, category=UNKNOWN, metric_time=101.0)
        self.tracker.update(
            self.storage, _snapshot(1, 100.0, [first]), enabled=True
        )
        self.tracker.update(
            self.storage, _snapshot(2, 101.0, [changed]), enabled=True
        )
        rows = self._rows()
        self.assertEqual(len(rows), 1)
        self.assertEqual(rows[0]["category"], UNKNOWN)
        self.assertEqual(rows[0]["runtime_kind"], "unknown")

    def test_opt_out_then_reenable_creates_a_new_observation_segment(self):
        item = _sample(1301, 130.0)
        self.tracker.update(
            self.storage, _snapshot(1, 100.0, [item]), enabled=True
        )
        self.tracker.update(
            self.storage, _snapshot(2, 101.0, [item]), enabled=False
        )
        self.tracker.update(
            self.storage, _snapshot(3, 102.0, [item]), enabled=True
        )
        rows = self._rows()
        self.assertEqual(len(rows), 2)
        self.assertEqual(
            {row["session_status"] for row in rows},
            {"monitoring_interrupted", "running"},
        )
        self.assertEqual(sum(row["observation_state"] == "open" for row in rows), 1)

    def test_history_category_application_and_time_filters_are_paged_server_side(self):
        samples = [
            _sample(1401, 140.0, name="node.exe", category=JAVASCRIPT),
            _sample(1402, 141.0, name="chrome.exe", category=BROWSERS),
            _sample(1403, 142.0, name="node.exe", category=JAVASCRIPT),
        ]
        self.tracker.update(
            self.storage, _snapshot(1, 200.0, samples), enabled=True
        )
        page = self.storage.history_page(
            limit=10,
            category=JAVASCRIPT,
            application="node.exe",
            since=199.0,
        )
        self.assertEqual(len(page["rows"]), 2)
        self.assertTrue(all(row["category"] == JAVASCRIPT for row in page["rows"]))
        self.assertEqual(
            self.storage.history_page(
                limit=10, category=BROWSERS, application="node.exe"
            )["rows"],
            [],
        )

    def test_partial_inventory_is_uncertain_and_complete_absence_is_observed_exit(self):
        item = _sample(301, 30.0)
        self.tracker.update(self.storage, _snapshot(1, 100.0, [item]), enabled=True)
        self.tracker.update(self.storage, _snapshot(2, 110.0, [item]), enabled=True)
        self.tracker.update(
            self.storage, _snapshot(3, 111.0, [], complete=False), enabled=True
        )
        row = self._rows()[0]
        self.assertEqual(row["observation_state"], "open")
        self.assertEqual(row["session_status"], "unavailable")
        self.assertIsNone(row["ended_at"])

        self.tracker.update(self.storage, _snapshot(4, 112.0, []), enabled=True)
        row = self._rows()[0]
        self.assertEqual(row["observation_state"], "closed")
        self.assertEqual(row["session_status"], "observed_exit")
        self.assertEqual(row["end_reason"], "process_exit_observed_result_unknown")
        self.assertEqual(row["observed_exit_at"], 112.0)
        self.assertEqual(row["duration_s"], 10.0)

    def test_pid_reuse_and_out_of_order_snapshot_do_not_merge_sessions(self):
        older = _sample(401, 40.0, path=r"C:\work\old")
        replacement = _sample(401, 41.0, path=r"C:\work\new")
        self.tracker.update(self.storage, _snapshot(1, 100.0, [older]), enabled=True)
        self.tracker.update(self.storage, _snapshot(2, 105.0, [replacement]), enabled=True)

        rows = self._rows()
        self.assertEqual(len(rows), 2)
        by_created = {row["created_at"]: row for row in rows}
        self.assertEqual(by_created[40.0]["session_status"], "observed_exit")
        self.assertEqual(by_created[41.0]["session_status"], "running")
        self.assertEqual(by_created[40.0]["workspace_label"], "old")
        self.assertEqual(by_created[41.0]["workspace_label"], "new")
        self.assertFalse(
            self.tracker.update(self.storage, _snapshot(1, 99.0, [older]), enabled=True)
        )
        self.assertEqual(len(self._rows()), 2)

    def test_restart_reattaches_exact_identity_and_records_monitoring_gap(self):
        item = _sample(501, 50.0)
        self.tracker.update(self.storage, _snapshot(1, 100.0, [item]), enabled=True)
        self.tracker.shutdown(self.storage, now=105.0)
        row = self._rows()[0]
        self.assertEqual(row["session_status"], "monitoring_interrupted")
        self.assertEqual(row["observation_state"], "open")
        self.assertIsNone(row["ended_at"])

        resumed = WorkloadHistoryTracker(write_interval_sec=10.0)
        resumed.restore(self.storage)
        resumed.update(
            self.storage, _snapshot(1, 112.0, [item]), enabled=True, now=112.0
        )
        row = self._rows()[0]
        self.assertEqual(row["session_status"], "running")
        self.assertEqual(row["interruption_count"], 1)
        self.assertEqual(row["monitoring_gap_s"], 12.0)
        self.assertEqual(row["first_seen_at"], 100.0)
        self.assertEqual(row["last_seen_at"], 112.0)

    def test_restart_without_live_identity_closes_as_interrupted_not_exit(self):
        item = _sample(601, 60.0)
        self.tracker.update(self.storage, _snapshot(1, 100.0, [item]), enabled=True)
        self.tracker.shutdown(self.storage, now=105.0)
        resumed = WorkloadHistoryTracker()
        resumed.restore(self.storage)
        resumed.update(self.storage, _snapshot(1, 120.0, []), enabled=True)
        row = self._rows()[0]
        self.assertEqual(row["observation_state"], "closed")
        self.assertEqual(row["session_status"], "monitoring_interrupted")
        self.assertEqual(row["end_reason"], "ended_while_monitor_off")
        self.assertIsNone(row["ended_at"])
        self.assertIsNone(row["duration_s"])
        self.assertGreaterEqual(row["monitoring_gap_s"], 15.0)

    def test_resource_averages_keep_independent_denominators_across_restart(self):
        first = _sample(
            650, 65.0, cpu=2.0, memory=None, metric_time=100.0
        )
        self.tracker.update(
            self.storage, _snapshot(1, 100.0, [first]), enabled=True
        )
        second = _sample(
            650, 65.0, cpu=None, memory=25.0, metric_time=111.0
        )
        self.tracker.update(
            self.storage, _snapshot(2, 111.0, [second]), enabled=True
        )
        row = self._rows()[0]
        self.assertEqual(row["cpu_sample_count"], 1)
        self.assertEqual(row["rss_sample_count"], 1)
        self.assertEqual(row["avg_cpu_pct"], 2.0)
        self.assertEqual(row["avg_rss_mb"], 25.0)

        self.tracker.shutdown(self.storage, now=112.0)
        resumed = WorkloadHistoryTracker()
        resumed.restore(self.storage)
        resumed.update(
            self.storage,
            _snapshot(1, 120.0, [_sample(650, 65.0, cpu=None, memory=None)]),
            enabled=True,
        )
        resumed.shutdown(self.storage, now=121.0)
        row = self._rows()[0]
        self.assertEqual(row["avg_cpu_pct"], 2.0)
        self.assertEqual(row["avg_rss_mb"], 25.0)
        self.assertEqual(row["cpu_sample_count"], 1)
        self.assertEqual(row["rss_sample_count"], 1)

    def test_missing_creation_time_is_not_persisted(self):
        item = _sample(701, None)
        self.tracker.update(self.storage, _snapshot(1, 100.0, [item]), enabled=True)
        self.assertEqual(self._rows(), [])

    def test_origin_paths_and_arguments_require_opt_in_and_arguments_are_redacted(self):
        python = _sample(
            801,
            80.0,
            name="python.exe",
            category=PYTHON,
            path=r"C:\private\secret-project",
            arguments=("python.exe", "app.py", "--token", "super-secret-value"),
        )
        session_id = self.storage.create_session({
            "pid": 801,
            "process_name": "python.exe",
            "created_at": 80.0,
            "first_seen_at": 90.0,
            "last_seen_at": 90.0,
        })
        self.tracker.update(
            self.storage, _snapshot(1, 100.0, [python]), enabled=True
        )
        row = self.storage.session_for_scoring(session_id)
        self.assertEqual(row["workspace_label"], "secret-project")
        self.assertIsNone(row["workspace_path"])
        self.assertIsNone(row["launch_arguments_safe"])

        python_with_new_metrics = _sample(
            801,
            80.0,
            name="python.exe",
            category=PYTHON,
            path=r"C:\private\secret-project",
            arguments=("python.exe", "app.py", "--token", "super-secret-value"),
            metric_time=101.0,
        )
        self.tracker.update(
            self.storage,
            _snapshot(2, 101.0, [python_with_new_metrics]),
            enabled=True,
            include_details=True,
        )
        row = self.storage.session_for_scoring(session_id)
        self.assertEqual(row["workspace_path"], r"C:\private\secret-project")
        safe_args = row["launch_arguments_safe"]
        self.assertIsNotNone(safe_args)
        self.assertNotIn("super-secret-value", safe_args)
        self.assertIn("<redacted>", safe_args)
        self.assertEqual(row["runtime_kind"], "python")

    def test_universal_session_never_persists_raw_paths_or_secret_arguments(self):
        item = _sample(
            850,
            85.0,
            path=r"C:\private\credential-project",
            arguments=("node.exe", "server.js", "--password", "very-secret"),
        )
        self.tracker.update(
            self.storage, _snapshot(1, 100.0, [item]), enabled=True
        )
        row = self._rows()[0]
        self.assertEqual(row["workspace_label"], "credential-project")
        self.assertIsNone(row["workspace_path"])
        self.assertIsNone(row["launch_arguments_safe"])
        self.assertIsNone(row["exe"])
        self.assertNotIn("very-secret", repr(dict(row)))

        self.tracker.update(
            self.storage,
            _snapshot(2, 101.0, [item]),
            enabled=True,
            include_details=True,
        )
        row = self._rows()[0]
        self.assertEqual(row["workspace_path"], r"C:\private\credential-project")
        self.assertNotIn("very-secret", row["launch_arguments_safe"])
        self.assertIn("<redacted>", row["launch_arguments_safe"])

    def test_retention_deletes_expired_closed_sessions_and_keeps_open_sessions(self):
        old = self.storage.ensure_workload_session({
            "pid": 901, "process_name": "node.exe", "created_at": 90.0,
            "first_seen_at": 100.0, "last_seen_at": 100.0,
            "runtime_kind": "javascript", "attribution_status": "unavailable",
        })
        self.storage.finish_workload_session(
            old["id"], observed_at=200.0, session_status="observed_exit",
            end_reason="process_exit_observed_result_unknown", duration_s=0.0,
        )
        self.storage.add_sample(old["id"], 200.0, 0.0, 1.0, None, None, None, None, None, None, 0, 0, 0)
        self.storage.add_alert(old["id"], 200.0, "LOW", "cpu", 0.0, "test")
        active = self.storage.ensure_workload_session({
            "pid": 902, "process_name": "node.exe", "created_at": 91.0,
            "first_seen_at": 100.0, "last_seen_at": 100.0,
            "runtime_kind": "javascript", "attribution_status": "unavailable",
        })
        python = self.storage.create_session({
            "pid": 903, "process_name": "python.exe", "created_at": 92.0,
            "first_seen_at": 100.0, "last_seen_at": 100.0,
        })
        self.storage.conn.execute(
            "UPDATE sessions SET observation_state='closed', ended_at=100.0, "
            "observation_ended_at=100.0 WHERE id=?", (python,)
        )
        deleted = self.storage.cleanup_history(
            1, max_closed_sessions=10000, now=200.0 + 2 * 86400
        )
        self.assertEqual(deleted, 1)
        self.assertIsNone(self.storage.session_for_scoring(old["id"]))
        self.assertIsNotNone(self.storage.session_for_scoring(active["id"]))
        self.assertIsNotNone(self.storage.session_for_scoring(python))
        self.assertEqual(
            self.storage.conn.execute("SELECT COUNT(*) FROM samples WHERE session_id=?", (old["id"],)).fetchone()[0],
            0,
        )
        self.assertEqual(
            self.storage.conn.execute("SELECT COUNT(*) FROM alerts WHERE session_id=?", (old["id"],)).fetchone()[0],
            0,
        )

    def test_v3_python_history_migrates_without_losing_rows(self):
        self.storage.close()
        legacy = sqlite3.connect(self.db_path)
        try:
            legacy.executescript(SCHEMA)
            legacy.execute(
                "INSERT INTO sessions (pid, process_name, created_at, first_seen_at, last_seen_at) "
                "VALUES (1001, 'python.exe', 1.0, 2.0, 3.0)"
            )
            legacy.execute("PRAGMA user_version=3")
            legacy.commit()
        finally:
            legacy.close()
        self.storage = Storage(self.db_path)
        row = self.storage.conn.execute("SELECT * FROM sessions WHERE pid=1001").fetchone()
        self.assertIsNotNone(row)
        self.assertEqual(row["runtime_kind"], "python")
        self.assertEqual(row["session_status"], "running")
        self.assertEqual(row["category"], PYTHON)
        self.assertEqual(self.storage.conn.execute("PRAGMA user_version").fetchone()[0], 5)

    def test_v4_duplicate_open_identity_migration_keeps_one_uncertain_session(self):
        self.storage.close()
        legacy = sqlite3.connect(self.db_path)
        legacy.execute("DROP INDEX idx_sessions_workload_identity")
        legacy.execute(
            "CREATE UNIQUE INDEX idx_sessions_workload_identity "
            "ON sessions(runtime_kind,pid,created_at) "
            "WHERE runtime_kind<>'python' AND created_at IS NOT NULL"
        )
        for runtime_kind, category, first_seen, last_seen in (
            ("javascript", JAVASCRIPT, 10.0, 20.0),
            ("unknown", UNKNOWN, 11.0, 30.0),
        ):
            legacy.execute(
                "INSERT INTO sessions (pid,process_name,created_at,first_seen_at,"
                "last_seen_at,runtime_kind,category,observation_state,session_status) "
                "VALUES (1501,'same.exe',15.0,?,?,?,?, 'open','running')",
                (first_seen, last_seen, runtime_kind, category),
            )
        legacy.execute("PRAGMA user_version=4")
        legacy.commit()
        legacy.close()

        self.storage = Storage(self.db_path)
        rows = self.storage.conn.execute(
            "SELECT * FROM sessions WHERE pid=1501 ORDER BY last_seen_at DESC"
        ).fetchall()
        self.assertEqual(len(rows), 2)
        open_rows = [row for row in rows if row["observation_state"] == "open"]
        closed_rows = [row for row in rows if row["observation_state"] == "closed"]
        self.assertEqual(len(open_rows), 1)
        self.assertEqual(open_rows[0]["first_seen_at"], 10.0)
        self.assertEqual(open_rows[0]["last_seen_at"], 30.0)
        self.assertEqual(closed_rows[0]["session_status"], "unavailable")
        self.assertIsNone(closed_rows[0]["ended_at"])
        self.assertEqual(
            closed_rows[0]["end_reason"], "duplicate_identity_reconciled"
        )

    def test_closed_history_count_cap_keeps_newest_rows_and_open_sessions(self):
        for index in range(4):
            row = self.storage.ensure_workload_session({
                "pid": 1600 + index,
                "process_name": "node.exe",
                "created_at": 160.0 + index,
                "first_seen_at": 100.0 + index,
                "last_seen_at": 100.0 + index,
                "runtime_kind": "javascript",
                "category": JAVASCRIPT,
            })
            self.storage.finish_workload_session(
                row["id"], observed_at=100.0 + index,
                session_status="observed_exit",
                end_reason="process_exit_observed_result_unknown",
                duration_s=0.0,
            )
        active = self.storage.ensure_workload_session({
            "pid": 1699, "process_name": "node.exe", "created_at": 169.0,
            "first_seen_at": 200.0, "last_seen_at": 200.0,
            "runtime_kind": "javascript", "category": JAVASCRIPT,
        })
        deleted = self.storage.cleanup_history(
            365, max_closed_sessions=2, now=300.0
        )
        self.assertEqual(deleted, 2)
        self.assertEqual(
            self.storage.conn.execute(
                "SELECT COUNT(*) FROM sessions WHERE runtime_kind<>'python' "
                "AND observation_state='closed'"
            ).fetchone()[0],
            2,
        )
        self.assertEqual(
            self.storage.session_for_scoring(active["id"])["observation_state"],
            "open",
        )

    def test_synthetic_100_500_1000_runtime_storage_profile(self):
        process = psutil.Process(os.getpid())
        results = []
        for count in (100, 500, 1000):
            with tempfile.TemporaryDirectory(prefix=f"procorbit-bench-{count}-") as directory:
                path = Path(directory) / "bench.db"
                storage = Storage(path)
                tracker = WorkloadHistoryTracker(write_interval_sec=10.0)
                tracker.restore(storage)
                items = [
                    _sample(
                        10_000 + index,
                        1_000.0 + index,
                        path=None,
                        arguments=None,
                        metric_time=1_100.0,
                    )
                    for index in range(count)
                ]
                before_rss = process.memory_info().rss
                tracemalloc.start()
                cpu_started = time.process_time()
                started = time.perf_counter()
                tracker.update(storage, _snapshot(1, 1_100.0, items), enabled=True)
                first_ms = (time.perf_counter() - started) * 1000.0
                writes_after_first = tracker.write_operations
                idle_statements = []
                storage.conn.set_trace_callback(
                    lambda sql: idle_statements.append(sql)
                    if sql.lstrip().upper().startswith(("INSERT", "UPDATE", "DELETE"))
                    else None
                )
                tracker.update(storage, _snapshot(2, 1_101.0, items), enabled=True)
                storage.conn.set_trace_callback(None)
                repeated_dml = len(idle_statements)
                repeated_writes = tracker.write_operations - writes_after_first
                later = [
                    _sample(
                        10_000 + index,
                        1_000.0 + index,
                        path=None,
                        arguments=None,
                        cpu=2.0,
                        memory=25.0,
                        metric_time=1_111.0,
                    )
                    for index in range(count)
                ]
                started = time.perf_counter()
                flush_statements = []
                storage.conn.set_trace_callback(
                    lambda sql: flush_statements.append(sql)
                    if sql.lstrip().upper().startswith(("INSERT", "UPDATE", "DELETE"))
                    else None
                )
                tracker.update(storage, _snapshot(3, 1_111.0, later), enabled=True)
                storage.conn.set_trace_callback(None)
                flush_ms = (time.perf_counter() - started) * 1000.0
                flush_dml = len(flush_statements)
                cpu_ms = (time.process_time() - cpu_started) * 1000.0
                _current, peak_bytes = tracemalloc.get_traced_memory()
                tracemalloc.stop()
                rss_delta = max(0, process.memory_info().rss - before_rss)
                db_size = _db_bytes(path)
                query_started = time.perf_counter()
                page = storage.history_page(
                    limit=50, category=JAVASCRIPT, application="node.exe"
                )
                query_ms = (time.perf_counter() - query_started) * 1000.0
                self.assertEqual(repeated_writes, 0)
                self.assertEqual(repeated_dml, 0)
                self.assertEqual(flush_dml, count)
                self.assertEqual(len(page["rows"]), min(50, count))
                self.assertEqual(
                    storage.conn.execute(
                        "SELECT COUNT(*) FROM samples WHERE session_id IN "
                        "(SELECT id FROM sessions WHERE runtime_kind<>'python')"
                    ).fetchone()[0],
                    0,
                )
                self.assertEqual(
                    storage.conn.execute("SELECT COUNT(*) FROM sessions").fetchone()[0],
                    count,
                )
                results.append((count, first_ms, flush_ms, cpu_ms, peak_bytes, rss_delta, db_size, tracker.write_operations, repeated_dml, flush_dml, query_ms))
                storage.close()

        print("WORKLOAD_HISTORY_PROFILE count first_ms flush_ms cpu_ms traced_peak_bytes rss_delta_bytes db_bytes tracker_write_ops idle_dml flush_dml query_ms")
        for result in results:
            print("WORKLOAD_HISTORY_PROFILE " + " ".join(str(round(value, 3) if isinstance(value, float) else value) for value in result))


@unittest.skipUnless(
    os.environ.get("PROCORBIT_RUN_CONTROLLED_HISTORY_TESTS") == "1",
    "controlled child test is owner-gated because another ProcOrbit instance may record it",
)
class ControlledProcessHistoryTests(unittest.TestCase):
    def test_controlled_python_and_node_sessions_track_origin_and_exit(self):
        if os.name != "nt":
            self.skipTest("controlled process acceptance is Windows-only")
        import ctypes

        kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
        kernel32.OpenMutexW.argtypes = (ctypes.c_uint32, ctypes.c_int, ctypes.c_wchar_p)
        kernel32.OpenMutexW.restype = ctypes.c_void_p
        handle = kernel32.OpenMutexW(0x00100000, False, "Local\\ProcOrbit.Instance")
        if handle:
            kernel32.CloseHandle(handle)
            self.skipTest("a ProcOrbit instance is active; refusing to create observable children")
        mutex_error = ctypes.get_last_error()
        if mutex_error != 2:
            self.skipTest(
                f"mutex preflight was inconclusive (Windows error {mutex_error}); refusing to create children"
            )

        node = shutil.which("node.exe") or shutil.which("node")
        if not node:
            self.skipTest("Node.js is not installed")
        with tempfile.TemporaryDirectory(prefix="procorbit-controlled-origin-") as root:
            python_root = Path(root) / "python-workload"
            node_root = Path(root) / "node-workload"
            python_root.mkdir()
            node_root.mkdir()
            (python_root / "pyproject.toml").write_text("[project]\nname='fixture'\n", encoding="utf-8")
            (node_root / "package.json").write_text("{}", encoding="utf-8")
            children = []
            storage = Storage(Path(root) / "history.db")
            try:
                children.append(subprocess.Popen(
                    [sys.executable, "-c", "import time; time.sleep(90)"],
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
                inventory = ProcessInventory(origin_lookups_per_snapshot=64)
                snapshots = []
                while time.monotonic() < deadline:
                    records = {}
                    for child in children:
                        try:
                            process = psutil.Process(child.pid)
                            records[child.pid] = ProcessRecord(
                                process,
                                child.pid,
                                process.ppid(),
                                process.name(),
                                process.create_time(),
                                ProcessMeasurements(),
                            )
                        except psutil.Error:
                            continue
                    snapshot = inventory.collect(records, enumeration_complete=True)
                    snapshots.append(snapshot)
                    found = {item.identity.pid for item in snapshot.items}
                    if all(child.pid in found for child in children) and all(
                        item.origin is not None and item.origin.workspace.state == "inferred"
                        for item in snapshot.items
                    ):
                        break
                    time.sleep(0.1)
                self.assertEqual(len(snapshots[-1].items), 2)
                by_pid = {item.identity.pid: item for item in snapshots[-1].items}
                for child, expected in zip(children, (python_root.name, node_root.name)):
                    sample = by_pid[child.pid]
                    self.assertEqual(sample.origin.workspace.path, str(python_root if expected == python_root.name else node_root))
                    self.assertEqual(WorkloadHistoryTracker._workspace_label(sample.origin.workspace.path), expected)
                python_sample = by_pid[children[0].pid]
                node_sample = by_pid[children[1].pid]
                python_session = storage.create_session({
                    "pid": python_sample.identity.pid,
                    "process_name": python_sample.name,
                    "created_at": python_sample.identity.created_at,
                    "first_seen_at": snapshots[-1].sampled_at,
                    "last_seen_at": snapshots[-1].sampled_at,
                })
                tracker = WorkloadHistoryTracker()
                tracker.restore(storage)
                tracker.update(storage, snapshots[-1], enabled=True)
                rows = storage.conn.execute(
                    "SELECT * FROM sessions ORDER BY pid"
                ).fetchall()
                self.assertEqual(len(rows), 2)
                self.assertEqual({row["workspace_label"] for row in rows}, {python_root.name, node_root.name})
                self.assertTrue(all(row["workspace_path"] is None for row in rows))
                self.assertEqual(storage.session_for_scoring(python_session)["runtime_kind"], "python")
                self.assertEqual(node_sample.category, JAVASCRIPT)
                node_row = next(row for row in rows if row["pid"] == children[1].pid)
                self.assertEqual(node_row["category"], JAVASCRIPT)
                python_row = storage.session_for_scoring(python_session)
                self.assertEqual(python_row["category"], PYTHON)

                children[1].terminate()
                children[1].wait(timeout=5)
                python_process = psutil.Process(children[0].pid)
                remaining = ProcessRecord(
                    python_process,
                    children[0].pid,
                    python_process.ppid(),
                    python_process.name(),
                    python_process.create_time(),
                    ProcessMeasurements(),
                )
                exit_snapshot = inventory.collect(
                    {children[0].pid: remaining}, enumeration_complete=True
                )
                tracker.update(storage, exit_snapshot, enabled=True)
                node_row = storage.session_for_scoring(node_row["id"])
                self.assertEqual(node_row["session_status"], "observed_exit")
                self.assertEqual(node_row["end_reason"], "process_exit_observed_result_unknown")
                self.assertIsNotNone(node_row["observed_exit_at"])
            finally:
                for child in children:
                    if child.poll() is None:
                        child.terminate()
                        child.wait(timeout=5)
                storage.close()


if __name__ == "__main__":
    unittest.main()
