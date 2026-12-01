from __future__ import annotations

import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch


ROOT = Path(__file__).resolve().parents[1]
APP = ROOT / "app"
# Importing app.config creates its app-data directories. Keep those, and any
# UI geometry writes from this test, inside a disposable profile.
_TEST_PROFILE = tempfile.TemporaryDirectory(prefix="procorbit-monitor-restart-")
os.environ["LOCALAPPDATA"] = str(Path(_TEST_PROFILE.name) / "LocalAppData")
os.environ["APPDATA"] = str(Path(_TEST_PROFILE.name) / "RoamingAppData")
os.environ["QT_QPA_PLATFORM"] = "offscreen"
sys.path.insert(0, str(APP))

from PySide6.QtCore import QEvent, QObject, QThread, Signal  # noqa: E402
from PySide6.QtGui import QIcon  # noqa: E402
from PySide6.QtWidgets import QApplication  # noqa: E402

from config import DEFAULT_CONFIG  # noqa: E402
from process_classifier import PYTHON  # noqa: E402
from process_identity import ProcessIdentity  # noqa: E402
from process_inventory import ProcessSample, ProcessSnapshot  # noqa: E402
from ui import MonitorWindow  # noqa: E402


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


class _QueuedWorkerEvents(QThread):
    def __init__(self, worker, snapshot, system, history_page, error, alert):
        super().__init__()
        self.worker = worker
        self.snapshot = snapshot
        self.system = system
        self.history_page = history_page
        self.error = error
        self.alert = alert

    def run(self):
        self.worker.process_snapshot_ready.emit(self.snapshot)
        self.worker.snapshot.emit([], self.system)
        self.worker.history_page_ready.emit(self.history_page)
        self.worker.monitor_error.emit(self.error)
        self.worker.alert.emit(*self.alert)


def _sample(pid: int, *, cpu: float) -> ProcessSample:
    return ProcessSample(
        identity=ProcessIdentity(pid, float(pid)),
        name=f"python-{pid}.exe",
        category=PYTHON,
        category_reason="test fixture",
        cpu_pct=cpu,
        memory_mb=10.0,
        uptime_sec=1.0,
        parent_pid=None,
        parent_name=None,
        executable=None,
    )


def _snapshot(sequence: int, items=(), *, complete=True) -> ProcessSnapshot:
    return ProcessSnapshot(
        items=tuple(items),
        sampled_at=float(sequence),
        sequence=sequence,
        complete=complete,
    )


def _home_samples(model):
    samples = {}
    for category_row in range(model.rowCount()):
        category = model.index(category_row, 0)
        for process_row in range(model.rowCount(category)):
            index = model.index(process_row, 0, category)
            sample = model.sample_at(index)
            if sample is not None:
                samples[sample.identity] = sample
    return samples


def _table_samples(model):
    return {
        model.sample_at(row).identity: model.sample_at(row)
        for row in range(model.rowCount())
    }


class MonitorRestartTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.app = QApplication.instance() or QApplication([])

    def setUp(self):
        # Also protect this test if another test imported config.py before the
        # isolated profile above took effect.
        self.save_config_patch = patch("ui.save_config")
        self.save_config_patch.start()
        self.addCleanup(self.save_config_patch.stop)

    def test_worker_replacement_restarts_sequence_without_accepting_stale_events(self):
        old_worker = FakeWorker()
        window = MonitorWindow(old_worker, QIcon(), dict(DEFAULT_CONFIG))
        alert_events = []
        window.alert_received.connect(
            lambda severity, message: alert_events.append((severity, message))
        )
        try:
            first = _snapshot(8, [_sample(10, cpu=1.0)])
            old_worker.process_snapshot_ready.emit(first)
            old_worker.snapshot.emit([{"pid": 10}], {"python_count": 1})
            self.app.processEvents()

            window.show_all_processes()
            self.app.processEvents()
            self.assertEqual(len(_home_samples(window.home_view.source_model)), 1)
            self.assertEqual(window._process_window.source_model.rowCount(), 1)
            self.assertIs(window.latest_process_snapshot, first)
            window.show_history()
            old_history_generation = window.history_generation
            self.assertTrue(window.history_loading)

            # Emit from a separate thread and do not run the GUI event loop
            # until after attachment, leaving this delivery queued in Qt.
            stale_queued = _snapshot(500, [_sample(20, cpu=99.0)])
            emitter = _QueuedWorkerEvents(
                old_worker,
                stale_queued,
                {"python_count": 99},
                {
                    "generation": old_history_generation,
                    "cursor": None,
                    "rows": [{"pid": 99}],
                    "has_more": False,
                    "next_cursor": None,
                },
                "stale worker error",
                ("critical", "stale worker alert"),
            )
            emitter.start()
            self.assertTrue(emitter.wait(2000))

            replacement = FakeWorker()
            window.attach_worker(replacement)
            cache_cleared_on_attach = window.latest_process_snapshot is None
            self.assertTrue(window.history_loading)
            self.assertEqual(len(replacement.requests), 1)
            self.assertGreater(replacement.requests[0][0][0], old_history_generation)

            accepted_seq_one = _snapshot(
                1,
                [_sample(20, cpu=2.0)],
                complete=False,
            )
            replacement.process_snapshot_ready.emit(accepted_seq_one)
            self.app.processEvents()

            self.assertIs(window.latest_process_snapshot, accepted_seq_one)
            self.assertEqual(len(_home_samples(window.home_view.source_model)), 2)
            self.assertEqual(window._process_window.source_model.rowCount(), 2)
            self.assertEqual(
                _home_samples(window.home_view.source_model)[ProcessIdentity(10, 10.0)].cpu_pct,
                1.0,
            )
            self.assertEqual(
                _home_samples(window.home_view.source_model)[ProcessIdentity(20, 20.0)].cpu_pct,
                2.0,
            )
            table_samples = _table_samples(window._process_window.source_model)
            self.assertEqual(
                table_samples[ProcessIdentity(10, 10.0)].cpu_pct,
                1.0,
            )
            self.assertEqual(
                table_samples[ProcessIdentity(20, 20.0)].cpu_pct,
                2.0,
            )
            self.assertIsNone(window.monitor_error)
            self.assertNotEqual(window.latest_system.get("python_count"), 99)
            self.assertEqual(window.history_rows, [])
            self.assertTrue(window.history_loading)
            self.assertEqual(alert_events, [])

            replacement.alert.emit("info", "active worker alert")
            self.app.processEvents()
            self.assertEqual(alert_events, [("info", "active worker alert")])

            # A later queued signal from the detached source is also ignored.
            old_worker.process_snapshot_ready.emit(
                _snapshot(501, [_sample(30, cpu=88.0)])
            )
            duplicate_seq_one = _snapshot(1, [_sample(40, cpu=40.0)])
            replacement.process_snapshot_ready.emit(
                duplicate_seq_one
            )
            self.app.processEvents()
            self.assertIs(window.latest_process_snapshot, accepted_seq_one)
            self.assertEqual(len(_home_samples(window.home_view.source_model)), 2)
            self.assertEqual(window._process_window.source_model.rowCount(), 2)
            self.assertEqual(window.activity_summary.text().split(" processes")[0], "1")

            accepted_seq_two = _snapshot(
                2,
                [_sample(20, cpu=2.5)],
                complete=False,
            )
            out_of_order_seq_one = _snapshot(1, [_sample(50, cpu=50.0)])
            replacement.process_snapshot_ready.emit(accepted_seq_two)
            replacement.process_snapshot_ready.emit(out_of_order_seq_one)
            self.app.processEvents()
            self.assertIs(window.latest_process_snapshot, accepted_seq_two)
            self.assertEqual(
                _home_samples(window.home_view.source_model)[ProcessIdentity(20, 20.0)].cpu_pct,
                2.5,
            )
            table_samples = _table_samples(window._process_window.source_model)
            self.assertEqual(
                table_samples[ProcessIdentity(20, 20.0)].cpu_pct,
                2.5,
            )

            partial = _snapshot(3, [_sample(20, cpu=3.0)], complete=False)
            replacement.process_snapshot_ready.emit(partial)
            self.app.processEvents()
            self.assertIs(window.latest_process_snapshot, partial)
            self.assertEqual(len(_home_samples(window.home_view.source_model)), 2)
            self.assertEqual(window._process_window.source_model.rowCount(), 2)

            empty = _snapshot(4, [], complete=True)
            replacement.process_snapshot_ready.emit(empty)
            self.app.processEvents()
            self.assertIs(window.latest_process_snapshot, empty)
            self.assertEqual(len(_home_samples(window.home_view.source_model)), 0)
            self.assertEqual(window._process_window.source_model.rowCount(), 0)

            replacement.history_page_ready.emit({
                "generation": window.history_generation,
                "cursor": None,
                "rows": [],
                "has_more": False,
                "next_cursor": None,
            })
            self.app.processEvents()
            self.assertFalse(window.history_loading)

            second_replacement = FakeWorker()
            window.attach_worker(second_replacement)
            restarted_again = _snapshot(1, [_sample(60, cpu=6.0)])
            second_replacement.process_snapshot_ready.emit(restarted_again)
            self.app.processEvents()
            self.assertIs(window.latest_process_snapshot, restarted_again)
            self.assertEqual(len(_home_samples(window.home_view.source_model)), 1)
            self.assertEqual(window._process_window.source_model.rowCount(), 1)
            self.assertTrue(cache_cleared_on_attach)
        finally:
            window.close()
            self.app.processEvents()
            window.deleteLater()
            self.app.sendPostedEvents(None, QEvent.DeferredDelete)
            self.app.processEvents()


if __name__ == "__main__":
    unittest.main()
