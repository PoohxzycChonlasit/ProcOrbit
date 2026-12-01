from __future__ import annotations

import json
import ntpath
import time
from dataclasses import dataclass
from typing import Any

from process_classifier import CATEGORIES, DEVELOPMENT, JAVASCRIPT, PYTHON, UNKNOWN
from process_identity import ProcessIdentity
from process_origin import redact_arguments


_TRACKED_CATEGORIES = frozenset(CATEGORIES) - {PYTHON}
_RUNTIME_KIND_BY_CATEGORY = {
    JAVASCRIPT: "javascript",
    DEVELOPMENT: "development",
    "Browsers": "browser",
    "Games and launchers": "game",
    "Desktop applications": "desktop",
    "System processes": "system",
    UNKNOWN: "unknown",
}


@dataclass
class _Session:
    identity: ProcessIdentity
    runtime_kind: str
    category: str
    session_id: int
    first_seen_at: float
    last_seen_at: float
    last_write_at: float
    sample_count: int = 0
    cpu_sample_count: int = 0
    rss_sample_count: int = 0
    cpu_sum: float = 0.0
    rss_sum: float = 0.0
    max_cpu_pct: float = 0.0
    max_rss_mb: float = 0.0
    last_cpu_pct: float | None = None
    last_rss_mb: float | None = None
    last_cpu_sampled_at: float | None = None
    last_memory_sampled_at: float | None = None
    origin_signature: tuple[Any, ...] | None = None
    session_status: str = "running"


class WorkloadHistoryTracker:
    """Persist opt-in non-Python process sessions on the monitor thread.

    Python sessions remain owned by the established Python workload tracker;
    this class adds origin fields to those rows when universal history is on.
    """

    def __init__(self, *, write_interval_sec: float = 10.0):
        self.write_interval_sec = max(1.0, float(write_interval_sec))
        self._sessions: dict[ProcessIdentity, _Session] = {}
        self._pending: dict[ProcessIdentity, dict[str, Any]] = {}
        self._python_origin_signatures: dict[ProcessIdentity, tuple[Any, ...]] = {}
        self._last_sequence = 0
        self._first_complete_snapshot = True
        self._enabled = False
        self.write_operations = 0

    @staticmethod
    def _runtime_kind(sample) -> str:
        return _RUNTIME_KIND_BY_CATEGORY.get(sample.category, "unknown")

    @staticmethod
    def _key(identity: ProcessIdentity) -> ProcessIdentity | None:
        return identity if identity.verified else None

    @staticmethod
    def _workspace_label(path: str | None) -> str | None:
        if not path:
            return None
        label = ntpath.basename(str(path).rstrip("\\/"))
        label = "".join(char if char.isprintable() else "�" for char in label)
        label = label.strip()
        return label[:120] or None

    @classmethod
    def _origin_fields(cls, sample, *, include_details: bool) -> dict[str, Any]:
        origin = sample.origin
        workspace = getattr(origin, "workspace", None)
        status = str(getattr(workspace, "state", None) or "unavailable")
        workspace_path = getattr(workspace, "path", None)
        if status != "inferred":
            workspace_path = None
        label = cls._workspace_label(workspace_path)

        safe_arguments = None
        exe = None
        if origin is not None:
            exe = origin.executable
            if include_details and origin.launch_arguments is not None:
                safe, _redacted = redact_arguments(list(origin.launch_arguments))
                if safe is not None:
                    safe_arguments = json.dumps(
                        list(safe), ensure_ascii=False, separators=(",", ":")
                    )

        evidence_json = None
        if workspace is not None:
            evidence_json = json.dumps(
                {
                    "sources": list(getattr(workspace, "sources", ()) or ()),
                    "markers": list(getattr(workspace, "markers", ()) or ()),
                },
                ensure_ascii=False,
                separators=(",", ":"),
            )
        parent_identity = getattr(origin, "parent_identity", None)
        parent_created_at = (
            parent_identity.created_at if parent_identity is not None else None
        )
        return {
            "attribution_status": status,
            "workspace_label": label,
            "workspace_path": workspace_path if include_details else None,
            "launch_arguments_safe": safe_arguments,
            "attribution_evidence_json": evidence_json,
            "exe": exe if include_details else None,
            "parent_created_at": parent_created_at,
        }

    @classmethod
    def _origin_signature(cls, fields: dict[str, Any]) -> tuple[Any, ...]:
        return tuple(fields.get(key) for key in (
            "attribution_status",
            "workspace_label",
            "workspace_path",
            "launch_arguments_safe",
            "attribution_evidence_json",
            "exe",
            "parent_created_at",
        ))

    @staticmethod
    def _new_state(
        row: dict[str, Any], runtime_kind: str, category: str, now: float
    ) -> _Session:
        count = max(0, int(row.get("sample_count") or 0))
        cpu_count = max(0, int(row.get("cpu_sample_count") or 0))
        rss_count = max(0, int(row.get("rss_sample_count") or 0))
        if count and not cpu_count and not rss_count:
            # Compatibility with in-memory test doubles and pre-v5 rows.
            cpu_count = rss_count = count
        avg_cpu = float(row.get("avg_cpu_pct") or 0.0)
        avg_rss = float(row.get("avg_rss_mb") or 0.0)
        try:
            created_at = float(row["created_at"])
        except (KeyError, TypeError, ValueError):
            raise ValueError("A persisted workload session must have a creation time")
        return _Session(
            identity=ProcessIdentity(int(row["pid"]), created_at),
            runtime_kind=runtime_kind,
            category=category,
            session_id=int(row["id"]),
            first_seen_at=float(row.get("first_seen_at") or now),
            last_seen_at=float(row.get("last_seen_at") or now),
            last_write_at=now,
            sample_count=count,
            cpu_sample_count=cpu_count,
            rss_sample_count=rss_count,
            cpu_sum=avg_cpu * cpu_count,
            rss_sum=avg_rss * rss_count,
            max_cpu_pct=float(row.get("max_cpu_pct") or 0.0),
            max_rss_mb=float(row.get("max_rss_mb") or 0.0),
            session_status=str(row.get("session_status") or "running"),
        )

    def restore(self, storage) -> None:
        """Load open universal rows for exact process-identity reconciliation."""
        self._pending.clear()
        rows = storage.open_workload_sessions()
        if rows:
            if storage.interrupt_workload_sessions(time.time()):
                self.write_operations += 1
            rows = storage.open_workload_sessions()
        for row in rows:
            try:
                identity = ProcessIdentity(row["pid"], row.get("created_at"))
            except (KeyError, TypeError, ValueError):
                continue
            key = self._key(identity)
            if key is not None:
                self._pending[key] = row
        self._first_complete_snapshot = True

    @staticmethod
    def _metric_is_new(value: float | None, sampled_at: float | None, previous: float | None) -> bool:
        return value is not None and sampled_at is not None and (
            previous is None or float(sampled_at) > previous
        )

    def _record_metrics(self, state: _Session, sample) -> bool:
        changed = False
        cpu_at = sample.cpu_sampled_at
        if self._metric_is_new(sample.cpu_pct, cpu_at, state.last_cpu_sampled_at):
            state.last_cpu_pct = float(sample.cpu_pct)
            state.last_cpu_sampled_at = float(cpu_at)
            state.cpu_sum += state.last_cpu_pct
            state.cpu_sample_count += 1
            state.max_cpu_pct = max(state.max_cpu_pct, state.last_cpu_pct)
            changed = True
        memory_at = sample.memory_sampled_at
        if self._metric_is_new(sample.memory_mb, memory_at, state.last_memory_sampled_at):
            state.last_rss_mb = float(sample.memory_mb)
            state.last_memory_sampled_at = float(memory_at)
            state.rss_sum += state.last_rss_mb
            state.rss_sample_count += 1
            state.max_rss_mb = max(state.max_rss_mb, state.last_rss_mb)
            changed = True
        if changed:
            state.sample_count += 1
        return changed

    def _flush(self, storage, state: _Session) -> None:
        storage.touch_workload_session(
            state.session_id,
            last_seen_at=state.last_seen_at,
            max_cpu_pct=state.max_cpu_pct if state.cpu_sample_count else None,
            avg_cpu_pct=(
                state.cpu_sum / state.cpu_sample_count
                if state.cpu_sample_count else None
            ),
            max_rss_mb=state.max_rss_mb if state.rss_sample_count else None,
            avg_rss_mb=(
                state.rss_sum / state.rss_sample_count
                if state.rss_sample_count else None
            ),
            sample_count=state.sample_count,
            cpu_sample_count=state.cpu_sample_count,
            rss_sample_count=state.rss_sample_count,
        )
        self.write_operations += 1
        state.last_write_at = state.last_seen_at

    def _finish(
        self,
        storage,
        state: _Session,
        *,
        observed_at: float,
        status: str,
        reason: str,
    ) -> None:
        self._flush(storage, state)
        duration = max(0.0, state.last_seen_at - state.first_seen_at)
        storage.finish_workload_session(
            state.session_id,
            observed_at=observed_at,
            session_status=status,
            end_reason=reason,
            duration_s=duration if status == "observed_exit" else None,
        )
        self.write_operations += 1

    def _disable(self, storage, now: float) -> None:
        if not self._enabled and not self._pending and not self._sessions:
            return
        with storage.batch():
            for state in list(self._sessions.values()):
                self._flush(storage, state)
                storage.finish_workload_session(
                    state.session_id,
                    observed_at=now,
                    session_status="monitoring_interrupted",
                    end_reason="history_recording_disabled",
                    duration_s=None,
                )
                self.write_operations += 1
            for row in self._pending.values():
                storage.finish_workload_session(
                    int(row["id"]),
                    observed_at=now,
                    session_status="monitoring_interrupted",
                    end_reason="history_recording_disabled",
                    duration_s=None,
                )
                self.write_operations += 1
        self._sessions.clear()
        self._pending.clear()
        self._enabled = False

    def update(
        self,
        storage,
        snapshot,
        *,
        enabled: bool,
        include_details: bool = False,
        now: float | None = None,
    ) -> bool:
        """Apply one ordered inventory snapshot; return false for stale input."""
        sampled_at = float(snapshot.sampled_at if now is None else now)
        if not enabled:
            self._disable(storage, sampled_at)
            self._last_sequence = max(self._last_sequence, int(snapshot.sequence))
            return True
        self._enabled = True
        sequence = int(snapshot.sequence)
        if sequence <= self._last_sequence:
            return False
        self._last_sequence = sequence

        items = tuple(snapshot.items)
        all_live = {
            item.identity for item in items if item.identity.verified
        }
        candidates: dict[ProcessIdentity, Any] = {}
        python_identities: set[ProcessIdentity] = set()
        python_items = []
        for item in items:
            if not item.identity.verified:
                continue
            category = item.category if item.category in CATEGORIES else UNKNOWN
            if category == PYTHON:
                python_items.append(item)
                python_identities.add(item.identity)
            if category not in _TRACKED_CATEGORIES:
                continue
            key = self._key(item.identity)
            if key is not None:
                candidates[key] = item

        with storage.batch():
            for item_key, item in candidates.items():
                category = item.category if item.category in CATEGORIES else UNKNOWN
                runtime_kind = self._runtime_kind(item)
                origin_fields = self._origin_fields(
                    item, include_details=include_details
                )
                meta = {
                    "pid": item.identity.pid,
                    "ppid": item.parent_pid,
                    "process_name": item.name or "Unknown process",
                    "created_at": item.identity.created_at,
                    "first_seen_at": sampled_at,
                    "last_seen_at": sampled_at,
                    "runtime_kind": runtime_kind,
                    "category": category,
                    **origin_fields,
                }
                state = self._sessions.get(item_key)
                if state is None and item_key in self._pending:
                    pending_row = self._pending.pop(item_key)
                    row = storage.ensure_workload_session(meta)
                    if not row or row.get("observation_state") != "open":
                        self._pending[item_key] = pending_row
                        continue
                    storage.resume_workload_session(int(row["id"]), sampled_at)
                    self.write_operations += 1
                    state = self._new_state(
                        row, runtime_kind, category, sampled_at
                    )
                    state.session_status = "running"
                    state.origin_signature = self._row_origin_signature(row)
                    self._sessions[item_key] = state
                if state is None:
                    row = storage.ensure_workload_session(meta)
                    self.write_operations += 1
                    if not row or row.get("observation_state") != "open":
                        continue
                    state = self._new_state(
                        row, runtime_kind, category, sampled_at
                    )
                    state.origin_signature = self._row_origin_signature(row)
                    self._sessions[item_key] = state

                if (
                    state.runtime_kind != runtime_kind
                    or state.category != category
                ):
                    if storage.update_workload_classification(
                        state.session_id,
                        runtime_kind=runtime_kind,
                        category=category,
                        process_name=item.name or "Unknown process",
                        ppid=item.parent_pid,
                    ):
                        self.write_operations += 1
                    state.runtime_kind = runtime_kind
                    state.category = category
                if state.session_status != "running":
                    if storage.mark_workload_running(state.session_id):
                        self.write_operations += 1
                    state.session_status = "running"
                state.last_seen_at = max(state.last_seen_at, sampled_at)
                state.origin_signature = self._refresh_origin(
                    storage,
                    state,
                    item,
                    include_details=include_details,
                )
                self._record_metrics(state, item)
                if sampled_at - state.last_write_at >= self.write_interval_sec:
                    self._flush(storage, state)

            for item in python_items:
                fields = self._origin_fields(item, include_details=include_details)
                signature = self._origin_signature(fields)
                previous = self._python_origin_signatures.get(item.identity)
                if signature == previous:
                    continue
                updated = storage.update_python_origin(
                    item.identity.pid,
                    float(item.identity.created_at),
                    **{key: fields[key] for key in (
                        "attribution_status",
                        "workspace_label",
                        "workspace_path",
                        "launch_arguments_safe",
                        "attribution_evidence_json",
                        "exe",
                        "parent_created_at",
                    )},
                )
                if updated:
                    self.write_operations += 1
                    self._python_origin_signatures[item.identity] = signature
            self._python_origin_signatures = {
                identity: signature
                for identity, signature in self._python_origin_signatures.items()
                if identity in python_identities
            }

            for key, state in list(self._sessions.items()):
                if key in candidates:
                    continue
                identity = state.identity
                if identity in all_live:
                    if identity in python_identities:
                        storage.finish_workload_session(
                            state.session_id,
                            observed_at=sampled_at,
                            session_status="unavailable",
                            end_reason="classification_changed_to_python",
                            duration_s=None,
                        )
                        self.write_operations += 1
                        self._sessions.pop(key, None)
                    elif storage.mark_workload_uncertain(state.session_id):
                        self.write_operations += 1
                        state.session_status = "unavailable"
                    continue
                if snapshot.complete:
                    self._finish(
                        storage,
                        state,
                        observed_at=sampled_at,
                        status="observed_exit",
                        reason="process_exit_observed_result_unknown",
                    )
                    self._sessions.pop(key, None)
                else:
                    if storage.mark_workload_uncertain(state.session_id):
                        self.write_operations += 1
                        state.session_status = "unavailable"

            if snapshot.complete and self._first_complete_snapshot:
                for key, row in list(self._pending.items()):
                    identity = key
                    if identity in all_live:
                        storage.finish_workload_session(
                            int(row["id"]),
                            observed_at=sampled_at,
                            session_status="unavailable",
                            end_reason="process_no_longer_classified_for_history",
                            duration_s=None,
                        )
                    else:
                        storage.finish_workload_session(
                            int(row["id"]),
                            observed_at=sampled_at,
                            session_status="monitoring_interrupted",
                            end_reason="ended_while_monitor_off",
                            duration_s=None,
                        )
                    self.write_operations += 1
                    self._pending.pop(key, None)
                self._first_complete_snapshot = False

        return True

    def _refresh_origin(
        self,
        storage,
        state: _Session,
        sample,
        *,
        include_details: bool,
    ) -> tuple[Any, ...]:
        fields = self._origin_fields(sample, include_details=include_details)
        signature = self._origin_signature(fields)
        if signature != state.origin_signature:
            storage.update_workload_origin(
                state.session_id,
                **{key: fields[key] for key in (
                    "attribution_status",
                    "workspace_label",
                    "workspace_path",
                    "launch_arguments_safe",
                    "attribution_evidence_json",
                    "exe",
                    "parent_created_at",
                )},
            )
            self.write_operations += 1
            state.origin_signature = signature
        return signature

    @staticmethod
    def _row_origin_signature(row: dict[str, Any]) -> tuple[Any, ...]:
        return tuple(row.get(key) for key in (
            "attribution_status",
            "workspace_label",
            "workspace_path",
            "launch_arguments_safe",
            "attribution_evidence_json",
            "exe",
            "parent_created_at",
        ))

    def shutdown(self, storage, *, now: float | None = None) -> None:
        """Flush metrics and mark open observations interrupted, never exited."""
        interrupted_at = time.time() if now is None else float(now)
        with storage.batch():
            for state in self._sessions.values():
                self._flush(storage, state)
            if storage.interrupt_workload_sessions(interrupted_at):
                self.write_operations += 1
        self._sessions.clear()
