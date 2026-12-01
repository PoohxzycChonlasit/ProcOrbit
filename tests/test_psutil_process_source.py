from __future__ import annotations

import unittest
from collections import namedtuple
import sys
from pathlib import Path
from unittest.mock import patch

import psutil

APP = Path(__file__).resolve().parents[1] / "app"
if str(APP) not in sys.path:
    sys.path.insert(0, str(APP))

from process_source import PsutilProcessSource


CpuTimes = namedtuple("CpuTimes", "user system")
MemoryInfo = namedtuple("MemoryInfo", "rss")


class FakePsutilProcess:
    def __init__(self, pid: int, info=None, error=None):
        self.pid = pid
        self._info = info
        self._error = error

    @property
    def info(self):
        if self._error is not None:
            raise self._error
        return self._info


class PsutilProcessSourceTests(unittest.TestCase):
    def test_scan_preserves_requested_metrics_and_process_identity(self):
        process = FakePsutilProcess(
            200,
            {
                "pid": 200,
                "ppid": 100,
                "name": "python.exe",
                "create_time": 123.5,
                "cpu_times": CpuTimes(2.5, 0.5),
                "memory_info": MemoryInfo(4096),
            },
        )
        source = PsutilProcessSource()

        with patch.object(psutil, "process_iter", return_value=[process]) as scan:
            result = source.scan(
                include_internal=True,
                sample_metrics=True,
                self_pid=999,
                launcher_identities={},
            )

        scan.assert_called_once()
        self.assertEqual(
            scan.call_args.kwargs["attrs"],
            ["pid", "ppid", "name", "create_time", "cpu_times", "memory_info"],
        )
        self.assertTrue(result.complete)
        self.assertEqual(result.permission_denied, 0)
        record = result.records[200]
        self.assertEqual((record.pid, record.ppid, record.created_at), (200, 100, 123.5))
        self.assertEqual(record.name, "python.exe")
        self.assertEqual(record.readings.cpu_total_sec, 3.0)
        self.assertEqual(record.readings.memory_rss_bytes, 4096)
        self.assertEqual(record.readings.cpu_status, None)
        self.assertEqual(record.readings.memory_status, None)

    def test_scan_marks_denied_and_unavailable_fields_without_losing_other_records(self):
        denied = FakePsutilProcess(201, error=psutil.AccessDenied(pid=201))
        source = PsutilProcessSource()

        def process_iter(*, attrs, ad_value):
            return [
                denied,
                FakePsutilProcess(
                    202,
                    {
                        "pid": 202,
                        "ppid": 1,
                        "name": ad_value,
                        "create_time": 200.0,
                        "cpu_times": ad_value,
                        "memory_info": ad_value,
                    },
                ),
            ]

        with patch.object(psutil, "process_iter", side_effect=process_iter):
            result = source.scan(
                include_internal=True,
                sample_metrics=True,
                self_pid=999,
                launcher_identities={},
            )

        self.assertFalse(result.complete)
        self.assertEqual(result.permission_denied, 4)
        self.assertNotIn(201, result.records)
        self.assertEqual(result.records[202].name, "Unknown process")
        self.assertEqual(result.records[202].readings.cpu_status, "Access denied")
        self.assertEqual(result.records[202].readings.memory_status, "Access denied")

    def test_self_launcher_discovery_stays_inside_the_source_adapter(self):
        script = r"C:\Controlled\pythonwatch\app\main.py"

        class Parent:
            pid = 250

            def name(self):
                return "pythonw.exe"

            def create_time(self):
                return 88.0

            def cmdline(self):
                return ["pythonw.exe", script]

            def cwd(self):
                return r"C:\Controlled\pythonwatch"

            def parent(self):
                return None

        class Current:
            def parent(self):
                return Parent()

        source = PsutilProcessSource()
        with patch.object(psutil, "Process", return_value=Current()) as process:
            launchers = source.launcher_identities(
                300,
                script,
                ["python.exe", "pythonw.exe"],
                lambda argv, name, cwd: ("main.py", script, None, cwd),
            )

        process.assert_called_once_with(300)
        self.assertEqual(launchers, {250: 88.0})


if __name__ == "__main__":
    unittest.main()
