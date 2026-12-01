from __future__ import annotations

import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch


ROOT = Path(__file__).resolve().parents[1]
APP = ROOT / "app"
_TEST_PROFILE = tempfile.TemporaryDirectory(prefix="procorbit-process-source-ui-")
os.environ["LOCALAPPDATA"] = str(Path(_TEST_PROFILE.name) / "LocalAppData")
os.environ["APPDATA"] = str(Path(_TEST_PROFILE.name) / "RoamingAppData")
os.environ["QT_QPA_PLATFORM"] = "offscreen"
sys.path.insert(0, str(APP))

import psutil  # noqa: E402

from ui import enrich_details  # noqa: E402


class FixtureProcess:
    def __init__(self, *, created_at: float, name: str, argv: list[str], cwd: str):
        self.created_at = created_at
        self.name = name
        self.argv = argv
        self.directory = cwd
        self.reads: list[str] = []

    def create_time(self):
        self.reads.append("create_time")
        return self.created_at

    def cmdline(self):
        self.reads.append("cmdline")
        return self.argv

    def exe(self):
        self.reads.append("exe")
        return r"C:\Controlled\python.exe"

    def cwd(self):
        self.reads.append("cwd")
        return self.directory


class FixtureProcessSource:
    def __init__(self, processes):
        self.processes = processes
        self.lookups: list[int] = []

    def __bool__(self):
        return False

    def lookup(self, pid: int):
        self.lookups.append(pid)
        return self.processes.get(pid)


class ProcessSourceUiTests(unittest.TestCase):
    def test_details_use_the_injected_source_and_reject_unlisted_processes(self):
        parent = FixtureProcess(
            created_at=20.0,
            name="python.exe",
            argv=["python.exe", "parent.py"],
            cwd=r"C:\Controlled\parent",
        )
        child = FixtureProcess(
            created_at=21.0,
            name="python.exe",
            argv=["python.exe", r"C:\Controlled\child\main.py"],
            cwd=r"C:\Controlled\child",
        )
        source = FixtureProcessSource({200: parent, 201: child})
        row = {
            "parent_process": {"pid": 200, "created_at": 20.0},
            "process_tree": [
                {
                    "pid": 201,
                    "created_at": 21.0,
                    "name": "python.exe",
                    "is_python": True,
                },
                {
                    "pid": 999,
                    "created_at": 99.0,
                    "name": "python.exe",
                    "is_python": True,
                },
            ],
        }

        with patch.object(
            psutil,
            "Process",
            side_effect=AssertionError("fixture details must not read a live process"),
        ):
            enriched = enrich_details(row, process_source=source)

        self.assertEqual(source.lookups, [200, 201, 999])
        self.assertEqual(enriched["parent_process"]["exe"], r"C:\Controlled\python.exe")
        self.assertEqual(enriched["parent_process"]["cmdline"], "python.exe parent.py")
        self.assertEqual(enriched["process_tree"][0]["cwd"], r"C:\Controlled\child")
        self.assertEqual(enriched["process_tree"][0]["script_label"], "main.py")
        self.assertEqual(enriched["process_tree"][1]["exe"], "Unavailable")
        self.assertEqual(enriched["process_tree"][1]["cmdline"], "Unavailable")
        self.assertEqual(child.reads, ["create_time", "cmdline", "exe", "cwd"])

    def test_details_do_not_read_metadata_when_pid_creation_time_changed(self):
        child = FixtureProcess(
            created_at=22.0,
            name="python.exe",
            argv=["python.exe", "different.py"],
            cwd=r"C:\Controlled\different",
        )
        source = FixtureProcessSource({201: child})
        row = {
            "process_tree": [
                {
                    "pid": 201,
                    "created_at": 21.0,
                    "name": "python.exe",
                    "is_python": True,
                }
            ]
        }

        with patch.object(
            psutil,
            "Process",
            side_effect=AssertionError("fixture details must not read a live process"),
        ):
            enriched = enrich_details(row, process_source=source)

        self.assertEqual(enriched["process_tree"][0]["exe"], "Process ended or PID was reused")
        self.assertEqual(child.reads, ["create_time"])


if __name__ == "__main__":
    unittest.main()
