from __future__ import annotations

import atexit
import os
import sys
import tempfile
import threading
import time
import unittest
from collections import namedtuple
from pathlib import Path
from unittest.mock import patch


ROOT = Path(__file__).resolve().parents[1]
APP = ROOT / "app"
_PROFILE = tempfile.TemporaryDirectory(prefix="procorbit-process-source-")
_PROFILE_ROOT = Path(_PROFILE.name)
for _name in ("LOCALAPPDATA", "APPDATA", "TEMP", "TMP", "USERPROFILE", "HOME"):
    _path = _PROFILE_ROOT / _name
    _path.mkdir(parents=True, exist_ok=True)
    os.environ[_name] = str(_path)
os.environ["QT_QPA_PLATFORM"] = "offscreen"
sys.path.insert(0, str(APP))
atexit.register(_PROFILE.cleanup)

import psutil  # noqa: E402
from PySide6.QtCore import QEvent, Qt  # noqa: E402
from PySide6.QtGui import QIcon  # noqa: E402
from PySide6.QtWidgets import QApplication  # noqa: E402

from config import DEFAULT_CONFIG  # noqa: E402
from monitor import MonitorWorker  # noqa: E402
from process_inventory import ProcessMeasurements  # noqa: E402
from process_source import ProcessRecord, ProcessScan  # noqa: E402
from ui import MonitorWindow  # noqa: E402


CpuTimes = namedtuple("CpuTimes", "user system")
MemoryInfo = namedtuple("MemoryInfo", "rss")
IoCounters = namedtuple("IoCounters", "read_count write_count")


class FixtureProcess:
    def __init__(self, pid: int, created_at: float):
        self.pid = pid
        self.created_at = created_at
        self.accessed: list[str] = []

    def create_time(self):
        self.accessed.append("create_time")
        return self.created_at

    def name(self):
        self.accessed.append("name")
        return "python.exe"

    def exe(self):
        self.accessed.append("exe")
        return r"C:\Python312\python.exe"

    def cmdline(self):
        self.accessed.append("cmdline")
        return ["python.exe", "-c", "pass"]

    def cwd(self):
        self.accessed.append("cwd")
        return str(ROOT)

    def cpu_percent(self, interval=None):
        self.accessed.append("cpu_percent")
        return 1.0

    def memory_info(self):
        self.accessed.append("memory_info")
        return MemoryInfo(32 * 1024 * 1024)

    def num_threads(self):
        self.accessed.append("num_threads")
        return 2

    def io_counters(self):
        self.accessed.append("io_counters")
        return IoCounters(10, 12)

    def cpu_times(self):
        self.accessed.append("cpu_times")
        return CpuTimes(1.0, 0.0)


class FixtureProcessSource:
    def __init__(self, records: dict[int, ProcessRecord]):
        self.records = records
        self.complete = True
        self.permission_denied = 0
        self.scan_count = 0
        self.lookup_pids: list[int] = []

    def __bool__(self):
        return False

    def launcher_identities(
        self, self_pid, self_script_path, watch_python_names, script_info
    ):
        return {}

    def scan(self, *, include_internal, sample_metrics, self_pid, launcher_identities):
        self.scan_count += 1
        return ProcessScan(
            records=dict(self.records),
            complete=self.complete,
            permission_denied=self.permission_denied,
        )

    def lookup(self, pid: int):
        self.lookup_pids.append(pid)
        record = self.records.get(pid)
        if record is None:
            raise psutil.NoSuchProcess(pid)
        return record.proc


class MonitorProcessSourceTests(unittest.TestCase):
    def test_worker_uses_controlled_source_for_scan_and_disappearance(self):
        app = QApplication.instance() or QApplication([])
        root_pid = 90101
        child_pid = 90102
        root_process = FixtureProcess(root_pid, 1000.0)
        child_process = FixtureProcess(child_pid, 1001.0)
        source = FixtureProcessSource({
            root_pid: ProcessRecord(
                proc=root_process,
                pid=root_pid,
                ppid=None,
                name="python.exe",
                created_at=1000.0,
                readings=ProcessMeasurements(cpu_total_sec=1.0, memory_rss_bytes=1024),
            ),
            child_pid: ProcessRecord(
                proc=child_process,
                pid=child_pid,
                ppid=root_pid,
                name="python.exe",
                created_at=1001.0,
                readings=ProcessMeasurements(cpu_total_sec=0.5, memory_rss_bytes=1024),
            ),
        })
        worker = MonitorWorker(process_source=source)
        worker.cfg["poll_interval_sec"] = 0.2
        worker.cfg["hidden_poll_interval_sec"] = 0.2
        worker.cfg["workload_history_enabled"] = False
        window = MonitorWindow(worker, QIcon(), dict(DEFAULT_CONFIG))
        self.assertIs(window.process_source, source)
        window.attach_worker(worker)
        self.assertIs(window.process_source, source)
        window.show()
        window.show_all_processes()

        snapshots = []
        errors = []
        snapshots_changed = threading.Event()
        snapshots_lock = threading.Lock()

        def on_snapshot(snapshot):
            with snapshots_lock:
                snapshots.append(snapshot)
            snapshots_changed.set()

        worker.process_snapshot_ready.connect(on_snapshot, Qt.DirectConnection)
        worker.monitor_error.connect(errors.append, Qt.DirectConnection)

        def wait_for(predicate, ui_predicate, timeout=8.0):
            deadline = time.monotonic() + timeout
            while time.monotonic() < deadline:
                app.processEvents()
                with snapshots_lock:
                    observed = list(snapshots)
                if predicate(observed) and ui_predicate():
                    return observed
                snapshots_changed.wait(0.02)
                snapshots_changed.clear()
            self.fail(
                "worker did not publish the expected controlled snapshot; "
                f"errors={errors!r}, running={worker.isRunning()}"
            )

        def contains_both(observed):
            return any(
                {item.identity.pid for item in snapshot.items}
                >= {root_pid, child_pid}
                for snapshot in observed
            )

        def contains_neither_after_first(observed):
            return any(
                snapshot.complete
                and root_pid not in {item.identity.pid for item in snapshot.items}
                and child_pid not in {item.identity.pid for item in snapshot.items}
                for snapshot in observed[1:]
            )

        def home_pids():
            pids = set()
            model = window.home_view.source_model
            for category_row in range(model.rowCount()):
                category = model.index(category_row, 0)
                for process_row in range(model.rowCount(category)):
                    index = model.index(process_row, 0, category)
                    sample = model.sample_at(index)
                    if sample is not None:
                        pids.add(sample.identity.pid)
            return pids

        def all_process_pids():
            model = window._process_window.source_model
            return {
                model.sample_at(row).identity.pid
                for row in range(model.rowCount())
            }

        def forbidden_live_process_access(*args, **kwargs):
            raise AssertionError("fixture mode attempted a raw psutil process access")

        try:
            with (
                patch.object(psutil, "process_iter", side_effect=forbidden_live_process_access),
                patch.object(psutil, "Process", side_effect=forbidden_live_process_access),
            ):
                worker.start()
                first = wait_for(
                    contains_both,
                    lambda: home_pids() == {root_pid, child_pid}
                    and all_process_pids() == {root_pid, child_pid},
                )
                self.assertEqual(home_pids(), {root_pid, child_pid})
                self.assertEqual(all_process_pids(), {root_pid, child_pid})
                source.records.clear()
                snapshots_changed.set()
                after_disappearance = wait_for(
                    contains_neither_after_first,
                    lambda: not home_pids() and not all_process_pids(),
                )
                self.assertEqual(home_pids(), set())
                self.assertEqual(all_process_pids(), set())
                worker.stop()
                self.assertTrue(worker.wait(6000), "monitor worker did not stop")
        finally:
            if worker.isRunning():
                worker.stop()
                self.assertTrue(worker.wait(6000), "monitor worker did not stop")
            window.close()
            app.processEvents()
            window.deleteLater()
            app.sendPostedEvents(None, QEvent.DeferredDelete)
            app.processEvents()

        self.assertGreaterEqual(source.scan_count, 2)
        self.assertTrue(
            any(pid == child_pid for pid in source.lookup_pids),
            "disappearing descendant identity was not resolved through the source",
        )
        self.assertTrue(root_process.accessed)
        self.assertTrue(child_process.accessed)
        self.assertTrue(contains_both(first))
        self.assertTrue(contains_neither_after_first(after_disappearance))


if __name__ == "__main__":
    unittest.main()
