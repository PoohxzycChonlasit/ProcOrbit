from __future__ import annotations

import os
from dataclasses import dataclass
from typing import Any, Callable, Mapping, Protocol, Sequence

import psutil

from process_inventory import ProcessMeasurements


@dataclass(frozen=True, slots=True)
class ProcessScan:
    records: dict[int, ProcessRecord]
    complete: bool
    permission_denied: int


class ProcessAccess(Protocol):
    pid: int

    def name(self) -> str: ...
    def create_time(self) -> float: ...
    def exe(self) -> str: ...
    def cmdline(self) -> list[str]: ...
    def cwd(self) -> str: ...
    def cpu_percent(self, interval=None) -> float: ...
    def memory_info(self) -> Any: ...
    def num_threads(self) -> int: ...
    def io_counters(self) -> Any: ...
    def cpu_times(self) -> Any: ...


@dataclass
class ProcessRecord:
    proc: ProcessAccess
    pid: int
    ppid: int | None
    name: str
    created_at: float | None
    readings: ProcessMeasurements | None = None
    sample_metrics: bool = True


class ProcessSource(Protocol):
    def scan(
        self,
        *,
        include_internal: bool,
        sample_metrics: bool,
        self_pid: int,
        launcher_identities: Mapping[int, float],
    ) -> ProcessScan: ...

    def launcher_identities(
        self,
        self_pid: int,
        self_script_path: str | None,
        watch_python_names: Sequence[str],
        script_info: Callable[..., tuple[Any, str | None, Any, Any]],
    ) -> Mapping[int, float]: ...

    def lookup(self, pid: int) -> ProcessAccess: ...


def _safe_call(fn, default=None):
    try:
        return fn()
    except (psutil.Error, OSError, ProcessLookupError):
        return default


class PsutilProcessSource:
    def scan(
        self,
        *,
        include_internal: bool,
        sample_metrics: bool,
        self_pid: int,
        launcher_identities: Mapping[int, float],
    ) -> ProcessScan:
        records: dict[int, ProcessRecord] = {}
        complete = True
        permission_denied = 0
        denied_value = object()
        attributes = ["pid", "ppid", "name", "create_time"]
        if include_internal and sample_metrics:
            attributes.extend(["cpu_times", "memory_info"])
        try:
            processes = psutil.process_iter(attrs=attributes, ad_value=denied_value)
            for proc in processes:
                try:
                    info = proc.info
                except psutil.AccessDenied:
                    complete = False
                    permission_denied += 1
                    continue
                except (psutil.NoSuchProcess, psutil.ZombieProcess):
                    complete = False
                    continue
                except (psutil.Error, OSError, AttributeError, TypeError):
                    complete = False
                    continue
                try:
                    denied_fields = {
                        key for key in attributes
                        if info.get(key) is denied_value
                    }
                    permission_denied += len(denied_fields)
                    info = {
                        key: (None if value is denied_value else value)
                        for key, value in info.items()
                    }
                    pid = int(info.get("pid") or proc.pid)
                    if not include_internal and pid == self_pid:
                        continue
                    raw_name = info.get("name")
                    if raw_name is None and "name" not in denied_fields:
                        raw_name = _safe_call(proc.name, None)
                    name = str(raw_name) if raw_name else "Unknown process"
                    ppid = info.get("ppid")
                    try:
                        ppid = int(ppid) if ppid is not None else None
                    except (TypeError, ValueError):
                        ppid = None
                    created = info.get("create_time")
                    try:
                        created = float(created) if created is not None else None
                    except (TypeError, ValueError):
                        created = None
                    if created is None and "create_time" not in denied_fields:
                        value = _safe_call(proc.create_time, None)
                        try:
                            created = float(value) if value is not None else None
                        except (TypeError, ValueError):
                            created = None
                    readings = None
                    if include_internal and sample_metrics:
                        cpu_times = info.get("cpu_times")
                        cpu_status = None
                        cpu_total = None
                        if "cpu_times" in denied_fields:
                            cpu_status = "Access denied"
                        elif cpu_times is not None:
                            try:
                                cpu_total = float(cpu_times.user) + float(cpu_times.system)
                            except (AttributeError, TypeError, ValueError):
                                cpu_status = "Unavailable"
                        else:
                            cpu_status = "Unavailable"

                        memory = info.get("memory_info")
                        memory_status = None
                        memory_rss = None
                        if "memory_info" in denied_fields:
                            memory_status = "Access denied"
                        elif memory is not None:
                            try:
                                memory_rss = int(memory.rss)
                            except (AttributeError, TypeError, ValueError):
                                memory_status = "Unavailable"
                        else:
                            memory_status = "Unavailable"
                        readings = ProcessMeasurements(
                            cpu_total_sec=cpu_total,
                            cpu_status=cpu_status,
                            memory_rss_bytes=memory_rss,
                            memory_status=memory_status,
                        )
                    launcher_created = launcher_identities.get(pid)
                    if (
                        not include_internal
                        and launcher_created is not None
                        and created is not None
                        and abs(launcher_created - created) <= 0.01
                    ):
                        continue
                    records[pid] = ProcessRecord(
                        proc, pid, ppid, name, created, readings, sample_metrics
                    )
                except (psutil.NoSuchProcess, psutil.ZombieProcess, OSError):
                    complete = False
                    continue
                except (TypeError, ValueError, AttributeError):
                    complete = False
                    continue
                except Exception:
                    complete = False
                    continue
        except psutil.AccessDenied:
            complete = False
            permission_denied += 1
        except (psutil.Error, OSError, TypeError):
            complete = False
        return ProcessScan(records, complete, permission_denied)

    def launcher_identities(
        self,
        self_pid: int,
        self_script_path: str | None,
        watch_python_names: Sequence[str],
        script_info: Callable[..., tuple[Any, str | None, Any, Any]],
    ) -> Mapping[int, float]:
        if not self_script_path:
            return {}
        expected = os.path.normcase(self_script_path)
        watched_names = {str(name).lower() for name in watch_python_names}
        launchers: dict[int, float] = {}
        visited = {self_pid}
        current = _safe_call(lambda: psutil.Process(self_pid), None)
        while current is not None:
            parent = _safe_call(current.parent, None)
            if parent is None or parent.pid in visited:
                break
            visited.add(parent.pid)
            name = _safe_call(parent.name, None)
            normalized_name = (name or "").lower()
            if normalized_name not in watched_names and not normalized_name.startswith("python"):
                break
            created_at = _safe_call(parent.create_time, None)
            argv = _safe_call(parent.cmdline, None)
            cwd = _safe_call(parent.cwd, None)
            _label, script_path, _module, _project = script_info(
                argv, name or "python", cwd
            )
            if (
                created_at is None
                or not script_path
                or os.path.normcase(script_path) != expected
            ):
                break
            launchers[parent.pid] = float(created_at)
            current = parent
        return launchers

    def lookup(self, pid: int) -> ProcessAccess:
        return psutil.Process(int(pid))
