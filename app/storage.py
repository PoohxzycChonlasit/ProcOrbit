from __future__ import annotations

import json
import sqlite3
import time
from contextlib import contextmanager
from pathlib import Path
from typing import Any, Iterator


SCHEMA = """
PRAGMA journal_mode=WAL;
PRAGMA synchronous=NORMAL;
PRAGMA foreign_keys=ON;

CREATE TABLE IF NOT EXISTS sessions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    pid INTEGER NOT NULL,
    ppid INTEGER,
    process_name TEXT,
    exe TEXT,
    cmdline TEXT,
    cwd TEXT,
    script_label TEXT,
    created_at REAL,
    first_seen_at REAL NOT NULL,
    last_seen_at REAL NOT NULL,
    ended_at REAL,
    duration_s REAL,
    end_reason TEXT,
    max_cpu_pct REAL DEFAULT 0,
    avg_cpu_pct REAL DEFAULT 0,
    max_rss_mb REAL DEFAULT 0,
    avg_rss_mb REAL DEFAULT 0,
    peak_mem_pct REAL DEFAULT 0,
    health_worst TEXT DEFAULT 'HEALTHY',
    sample_count INTEGER DEFAULT 0,
    progress_pct REAL,
    progress_phase TEXT,
    progress_message TEXT,
    script_path TEXT,
    module_name TEXT,
    project_path TEXT,
    observation_state TEXT NOT NULL DEFAULT 'open',
    observation_ended_at REAL,
    tree_members_json TEXT,
    tree_end_state TEXT,
    tree_end_detail TEXT,
    health_score_json TEXT
);

CREATE INDEX IF NOT EXISTS idx_sessions_ended_at ON sessions(ended_at);
CREATE INDEX IF NOT EXISTS idx_sessions_pid ON sessions(pid);

CREATE TABLE IF NOT EXISTS samples (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id INTEGER NOT NULL,
    ts REAL NOT NULL,
    cpu_pct REAL,
    rss_mb REAL,
    mem_pct REAL,
    threads INTEGER,
    read_mb_s REAL,
    write_mb_s REAL,
    host_cpu_pct REAL,
    host_ram_pct REAL,
    tree_unknown_count INTEGER,
    tree_cpu_unknown_count INTEGER,
    tree_ram_unknown_count INTEGER,
    child_count INTEGER,
    FOREIGN KEY(session_id) REFERENCES sessions(id)
);
CREATE INDEX IF NOT EXISTS idx_samples_session_ts ON samples(session_id, ts);

CREATE TABLE IF NOT EXISTS alerts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id INTEGER NOT NULL,
    ts REAL NOT NULL,
    severity TEXT NOT NULL,
    metric TEXT,
    value REAL,
    message TEXT,
    FOREIGN KEY(session_id) REFERENCES sessions(id)
);
CREATE INDEX IF NOT EXISTS idx_alerts_session_ts ON alerts(session_id, ts);
"""


class Storage:
    def __init__(self, db_path: Path):
        db_path.parent.mkdir(parents=True, exist_ok=True)
        self.conn = sqlite3.connect(db_path, timeout=10, isolation_level=None)
        self.conn.row_factory = sqlite3.Row
        self.conn.executescript(SCHEMA)
        self._migrate()

    def _migrate(self) -> None:
        self.conn.execute("BEGIN IMMEDIATE")
        try:
            self._migrate_schema()
            self.conn.execute("PRAGMA user_version=5")
            self.conn.commit()
        except Exception:
            self.conn.rollback()
            raise

    def _migrate_schema(self) -> None:
        existing = {
            row["name"]
            for row in self.conn.execute("PRAGMA table_info(sessions)").fetchall()
        }
        category_added = "category" not in existing
        cpu_count_added = "cpu_sample_count" not in existing
        rss_count_added = "rss_sample_count" not in existing
        additions = {
            "script_path": "TEXT",
            "module_name": "TEXT",
            "project_path": "TEXT",
            "observation_state": "TEXT NOT NULL DEFAULT 'open'",
            "observation_ended_at": "REAL",
            "tree_members_json": "TEXT",
            "tree_end_state": "TEXT",
            "tree_end_detail": "TEXT",
            "health_score_json": "TEXT",
            "runtime_kind": "TEXT NOT NULL DEFAULT 'python'",
            "session_status": "TEXT NOT NULL DEFAULT 'running'",
            "parent_created_at": "REAL",
            "attribution_status": "TEXT NOT NULL DEFAULT 'unavailable'",
            "workspace_label": "TEXT",
            "workspace_path": "TEXT",
            "launch_arguments_safe": "TEXT",
            "attribution_evidence_json": "TEXT",
            "interruption_count": "INTEGER NOT NULL DEFAULT 0",
            "interruption_started_at": "REAL",
            "monitoring_gap_s": "REAL NOT NULL DEFAULT 0",
            "duration_basis": "TEXT NOT NULL DEFAULT 'process'",
            "observed_exit_at": "REAL",
            "category": "TEXT NOT NULL DEFAULT 'Python'",
            "cpu_sample_count": "INTEGER NOT NULL DEFAULT 0",
            "rss_sample_count": "INTEGER NOT NULL DEFAULT 0",
        }
        for column, declaration in additions.items():
            if column not in existing:
                self.conn.execute(
                    f"ALTER TABLE sessions ADD COLUMN {column} {declaration}"
                )
        if category_added:
            self.conn.execute(
                """
                UPDATE sessions SET category=CASE runtime_kind
                    WHEN 'python' THEN 'Python'
                    WHEN 'javascript' THEN 'Node.js / JavaScript runtimes'
                    WHEN 'development' THEN 'Other development runtimes'
                    WHEN 'browser' THEN 'Browsers'
                    WHEN 'game' THEN 'Games and launchers'
                    WHEN 'desktop' THEN 'Desktop applications'
                    WHEN 'system' THEN 'System processes'
                    ELSE 'Unknown'
                END
                """
            )
        if cpu_count_added or rss_count_added:
            # Earlier universal rows stored one aggregate sample_count. Use it
            # as a documented approximate denominator until new samples accrue.
            if cpu_count_added:
                self.conn.execute(
                    "UPDATE sessions SET cpu_sample_count=sample_count "
                    "WHERE runtime_kind<>'python' AND sample_count>0"
                )
            if rss_count_added:
                self.conn.execute(
                    "UPDATE sessions SET rss_sample_count=sample_count "
                    "WHERE runtime_kind<>'python' AND sample_count>0"
                )
        sample_columns = {
            row["name"]
            for row in self.conn.execute("PRAGMA table_info(samples)").fetchall()
        }
        for column, declaration in {
            "host_cpu_pct": "REAL",
            "host_ram_pct": "REAL",
            "tree_unknown_count": "INTEGER",
            "tree_cpu_unknown_count": "INTEGER",
            "tree_ram_unknown_count": "INTEGER",
            "child_count": "INTEGER",
        }.items():
            if column not in sample_columns:
                self.conn.execute(
                    f"ALTER TABLE samples ADD COLUMN {column} {declaration}"
                )
        # Older releases used ended_at as both the process end and observation end.
        self.conn.execute(
            """
            UPDATE sessions
            SET observation_state='closed',
                observation_ended_at=COALESCE(observation_ended_at, ended_at)
            WHERE ended_at IS NOT NULL AND observation_state='open'
            """
        )
        self.conn.execute(
            "CREATE INDEX IF NOT EXISTS idx_sessions_observation "
            "ON sessions(observation_state, observation_ended_at)"
        )
        self.conn.execute(
            "CREATE INDEX IF NOT EXISTS idx_sessions_history_page "
            "ON sessions(observation_state, "
            "COALESCE(observation_ended_at, ended_at, 0) DESC, id DESC)"
        )
        self.conn.execute(
            "UPDATE sessions SET session_status=CASE "
            "WHEN end_reason='ended_while_monitor_off' THEN 'monitoring_interrupted' "
            "WHEN ended_at IS NOT NULL THEN 'observed_exit' "
            "ELSE 'unavailable' END "
            "WHERE observation_state='closed' AND session_status='running'"
        )
        self.conn.execute(
            "UPDATE sessions SET observed_exit_at=ended_at "
            "WHERE ended_at IS NOT NULL AND observed_exit_at IS NULL"
        )
        self.conn.execute(
            "CREATE INDEX IF NOT EXISTS idx_sessions_workload_page "
            "ON sessions(runtime_kind, observation_state, last_seen_at DESC, id DESC)"
        )
        self.conn.execute(
            "CREATE INDEX IF NOT EXISTS idx_sessions_history_category "
            "ON sessions(category, observation_state, last_seen_at DESC, id DESC)"
        )
        # Older versions could create two open rows for one process identity
        # if its category changed. Keep the latest observation open and mark
        # older duplicates uncertain; never manufacture an exit event.
        self.conn.execute(
            """
            UPDATE sessions AS newer
            SET first_seen_at=(
                    SELECT MIN(peer.first_seen_at) FROM sessions AS peer
                    WHERE peer.runtime_kind<>'python'
                      AND peer.observation_state='open'
                      AND peer.pid=newer.pid AND peer.created_at=newer.created_at
                )
            WHERE newer.runtime_kind<>'python'
              AND newer.observation_state='open'
              AND newer.created_at IS NOT NULL
              AND EXISTS (
                SELECT 1 FROM sessions AS older
                WHERE older.runtime_kind<>'python'
                  AND older.observation_state='open'
                  AND older.pid=newer.pid AND older.created_at=newer.created_at
                  AND (older.last_seen_at<newer.last_seen_at
                       OR (older.last_seen_at=newer.last_seen_at AND older.id<newer.id))
              )
            """
        )
        self.conn.execute(
            """
            UPDATE sessions AS older
            SET
                observation_state='closed',
                observation_ended_at=last_seen_at,
                ended_at=NULL,
                observed_exit_at=NULL,
                duration_s=NULL,
                session_status='unavailable',
                end_reason='duplicate_identity_reconciled'
            WHERE older.runtime_kind<>'python'
              AND older.observation_state='open'
              AND older.created_at IS NOT NULL
              AND EXISTS (
                SELECT 1 FROM sessions AS newer
                WHERE newer.runtime_kind<>'python'
                  AND newer.observation_state='open'
                  AND newer.pid=older.pid AND newer.created_at=older.created_at
                  AND (newer.last_seen_at>older.last_seen_at
                       OR (newer.last_seen_at=older.last_seen_at AND newer.id>older.id))
              )
            """
        )
        # A process incarnation can have separate closed history segments
        # after opt-out. Only an open row is unique for a verified identity.
        self.conn.execute("DROP INDEX IF EXISTS idx_sessions_workload_identity")
        self.conn.execute(
            "CREATE UNIQUE INDEX IF NOT EXISTS idx_sessions_workload_identity "
            "ON sessions(pid, created_at) "
            "WHERE runtime_kind <> 'python' AND created_at IS NOT NULL "
            "AND observation_state='open'"
        )

    def close(self) -> None:
        self.conn.close()

    @contextmanager
    def batch(self):
        """Group one monitor snapshot's writes into a single SQLite commit."""
        if self.conn.in_transaction:
            yield
            return
        self.conn.execute("BEGIN IMMEDIATE")
        try:
            yield
            self.conn.commit()
        except Exception:
            self.conn.rollback()
            raise

    def open_sessions(self, runtime_kind: str = "python") -> list[dict[str, Any]]:
        rows = self.conn.execute(
            "SELECT * FROM sessions WHERE observation_state='open' AND runtime_kind=?",
            (str(runtime_kind),),
        ).fetchall()
        return [dict(row) for row in rows]

    def open_workload_sessions(self) -> list[dict[str, Any]]:
        rows = self.conn.execute(
            "SELECT * FROM sessions WHERE observation_state='open' "
            "AND runtime_kind<>'python'"
        ).fetchall()
        return [dict(row) for row in rows]

    def create_session(self, meta: dict[str, Any]) -> int:
        cur = self.conn.execute(
            """
            INSERT INTO sessions (
                pid, ppid, process_name, exe, cmdline, cwd, script_label,
                created_at, first_seen_at, last_seen_at, script_path,
                module_name, project_path, observation_state, runtime_kind,
                session_status, parent_created_at, attribution_status,
                workspace_label, workspace_path, launch_arguments_safe,
                attribution_evidence_json, duration_basis, category
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, 'running', ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                meta.get("pid"),
                meta.get("ppid"),
                meta.get("process_name"),
                meta.get("exe"),
                meta.get("cmdline"),
                meta.get("cwd"),
                meta.get("script_label"),
                meta.get("created_at"),
                meta.get("first_seen_at"),
                meta.get("last_seen_at"),
                meta.get("script_path"),
                meta.get("module_name"),
                meta.get("project_path"),
                meta.get("runtime_kind", "python"),
                meta.get("parent_created_at"),
                meta.get("attribution_status", "unavailable"),
                meta.get("workspace_label"),
                meta.get("workspace_path"),
                meta.get("launch_arguments_safe"),
                meta.get("attribution_evidence_json"),
                meta.get("duration_basis", "process"),
                meta.get("category", "Python"),
            ),
        )
        return int(cur.lastrowid)

    def ensure_workload_session(self, meta: dict[str, Any]) -> dict[str, Any]:
        """Create or return the open row for a verified non-Python identity."""
        inserted = self.conn.execute(
            """
            INSERT OR IGNORE INTO sessions (
                pid, ppid, process_name, exe, created_at, first_seen_at,
                last_seen_at, observation_state, runtime_kind, session_status,
                parent_created_at, attribution_status, workspace_label,
                workspace_path, launch_arguments_safe, attribution_evidence_json,
                duration_basis, category
            ) VALUES (?, ?, ?, ?, ?, ?, ?, 'open', ?, 'running', ?, ?, ?, ?, ?, ?, 'observed', ?)
            """,
            (
                int(meta["pid"]),
                meta.get("ppid"),
                meta.get("process_name"),
                meta.get("exe"),
                float(meta["created_at"]),
                float(meta["first_seen_at"]),
                float(meta["last_seen_at"]),
                str(meta["runtime_kind"]),
                meta.get("parent_created_at"),
                str(meta.get("attribution_status") or "unavailable"),
                meta.get("workspace_label"),
                meta.get("workspace_path"),
                meta.get("launch_arguments_safe"),
                meta.get("attribution_evidence_json"),
                str(meta.get("category") or "Unknown"),
            ),
        ).rowcount > 0
        if not inserted:
            self.conn.execute(
                """
                UPDATE sessions SET runtime_kind=?, category=?, process_name=?, ppid=?
                WHERE pid=? AND created_at=? AND runtime_kind<>'python'
                  AND observation_state='open'
                """,
                (
                    str(meta["runtime_kind"]),
                    str(meta.get("category") or "Unknown"),
                    meta.get("process_name"),
                    meta.get("ppid"),
                    int(meta["pid"]),
                    float(meta["created_at"]),
                ),
            )
        row = self.conn.execute(
            "SELECT * FROM sessions WHERE pid=? AND created_at=? "
            "AND runtime_kind<>'python' AND observation_state='open' "
            "ORDER BY id DESC LIMIT 1",
            (
                int(meta["pid"]),
                float(meta["created_at"]),
            ),
        ).fetchone()
        return dict(row) if row else {}

    def update_workload_classification(
        self,
        session_id: int,
        *,
        runtime_kind: str,
        category: str,
        process_name: str,
        ppid: int | None,
    ) -> bool:
        cur = self.conn.execute(
            """
            UPDATE sessions SET runtime_kind=?, category=?, process_name=?, ppid=?
            WHERE id=? AND runtime_kind<>'python' AND observation_state='open'
              AND (runtime_kind<>? OR category<>? OR process_name<>? OR ppid IS NOT ?)
            """,
            (
                str(runtime_kind), str(category), str(process_name), ppid,
                int(session_id), str(runtime_kind), str(category),
                str(process_name), ppid,
            ),
        )
        return cur.rowcount > 0

    def update_workload_origin(
        self,
        session_id: int,
        *,
        attribution_status: str,
        workspace_label: str | None,
        workspace_path: str | None,
        launch_arguments_safe: str | None,
        attribution_evidence_json: str | None,
        exe: str | None = None,
        parent_created_at: float | None = None,
    ) -> None:
        self.conn.execute(
            """
            UPDATE sessions SET attribution_status=?, workspace_label=?,
                workspace_path=?, launch_arguments_safe=?, attribution_evidence_json=?,
                exe=COALESCE(?, exe), parent_created_at=COALESCE(?, parent_created_at)
            WHERE id=? AND runtime_kind<>'python' AND observation_state='open'
            """,
            (
                attribution_status,
                workspace_label,
                workspace_path,
                launch_arguments_safe,
                attribution_evidence_json,
                exe,
                parent_created_at,
                int(session_id),
            ),
        )

    def update_python_origin(
        self,
        pid: int,
        created_at: float,
        *,
        attribution_status: str,
        workspace_label: str | None,
        workspace_path: str | None,
        launch_arguments_safe: str | None,
        attribution_evidence_json: str | None,
        exe: str | None = None,
        parent_created_at: float | None = None,
    ) -> bool:
        cur = self.conn.execute(
            """
            UPDATE sessions SET attribution_status=?, workspace_label=?,
                workspace_path=?, launch_arguments_safe=?, attribution_evidence_json=?,
                exe=COALESCE(?, exe), parent_created_at=COALESCE(?, parent_created_at)
            WHERE runtime_kind='python' AND pid=? AND created_at=?
              AND observation_state='open'
            """,
            (
                attribution_status,
                workspace_label,
                workspace_path,
                launch_arguments_safe,
                attribution_evidence_json,
                exe,
                parent_created_at,
                int(pid),
                float(created_at),
            ),
        )
        return cur.rowcount > 0

    def touch_workload_session(
        self,
        session_id: int,
        *,
        last_seen_at: float,
        max_cpu_pct: float | None,
        avg_cpu_pct: float,
        max_rss_mb: float | None,
        avg_rss_mb: float,
        sample_count: int,
        cpu_sample_count: int,
        rss_sample_count: int,
    ) -> None:
        self.conn.execute(
            """
            UPDATE sessions SET last_seen_at=?, session_status='running',
                max_cpu_pct=?, avg_cpu_pct=?, max_rss_mb=?, avg_rss_mb=?,
                sample_count=?, cpu_sample_count=?, rss_sample_count=?
            WHERE id=? AND runtime_kind<>'python' AND observation_state='open'
            """,
            (
                float(last_seen_at),
                max_cpu_pct,
                avg_cpu_pct,
                max_rss_mb,
                avg_rss_mb,
                int(sample_count),
                int(cpu_sample_count),
                int(rss_sample_count),
                int(session_id),
            ),
        )

    def mark_workload_uncertain(self, session_id: int) -> bool:
        cur = self.conn.execute(
            "UPDATE sessions SET session_status='unavailable' "
            "WHERE id=? AND observation_state='open' AND session_status<>'unavailable'",
            (int(session_id),),
        )
        return cur.rowcount > 0

    def mark_workload_running(self, session_id: int) -> bool:
        cur = self.conn.execute(
            "UPDATE sessions SET session_status='running' "
            "WHERE id=? AND observation_state='open' AND session_status<>'running'",
            (int(session_id),),
        )
        return cur.rowcount > 0

    def resume_workload_session(self, session_id: int, resumed_at: float) -> None:
        self.conn.execute(
            """
            UPDATE sessions SET
                last_seen_at=MAX(last_seen_at, ?),
                monitoring_gap_s=monitoring_gap_s + CASE
                    WHEN interruption_started_at IS NOT NULL
                    THEN MAX(0, ? - interruption_started_at) ELSE 0 END,
                session_status='running', interruption_started_at=NULL
            WHERE id=? AND observation_state='open'
            """,
            (float(resumed_at), float(resumed_at), int(session_id)),
        )

    def finish_workload_session(
        self,
        session_id: int,
        *,
        observed_at: float,
        session_status: str,
        end_reason: str,
        duration_s: float | None,
    ) -> None:
        observed_exit = session_status == "observed_exit"
        self.conn.execute(
            """
            UPDATE sessions SET observation_state='closed', session_status=?,
                observation_ended_at=?, ended_at=?, observed_exit_at=?, duration_s=?,
                end_reason=?,
                monitoring_gap_s=monitoring_gap_s + CASE
                    WHEN interruption_started_at IS NOT NULL
                    THEN MAX(0, ? - interruption_started_at) ELSE 0 END,
                interruption_started_at=NULL
            WHERE id=? AND observation_state='open'
            """,
            (
                str(session_status),
                float(observed_at),
                float(observed_at) if observed_exit else None,
                float(observed_at) if observed_exit else None,
                float(duration_s) if observed_exit and duration_s is not None else None,
                str(end_reason),
                float(observed_at),
                int(session_id),
            ),
        )

    def interrupt_workload_sessions(self, interrupted_at: float) -> int:
        cur = self.conn.execute(
            """
            UPDATE sessions SET session_status='monitoring_interrupted',
                interruption_count=interruption_count + CASE
                    WHEN session_status='monitoring_interrupted' THEN 0 ELSE 1 END,
                interruption_started_at=COALESCE(interruption_started_at, last_seen_at, ?)
            WHERE runtime_kind<>'python' AND observation_state='open'
            """,
            (float(interrupted_at),),
        )
        return max(0, int(cur.rowcount))

    def touch_session(
        self,
        session_id: int,
        *,
        last_seen_at: float,
        max_cpu_pct: float,
        avg_cpu_pct: float,
        max_rss_mb: float,
        avg_rss_mb: float,
        peak_mem_pct: float,
        health_worst: str,
        sample_count: int,
        progress_pct: float | None,
        progress_phase: str | None,
        progress_message: str | None,
        tree_members_json: str,
    ) -> None:
        self.conn.execute(
            """
            UPDATE sessions
            SET last_seen_at=?, max_cpu_pct=?, avg_cpu_pct=?,
                max_rss_mb=?, avg_rss_mb=?, peak_mem_pct=?,
                health_worst=?, sample_count=?,
                progress_pct=?, progress_phase=?, progress_message=?,
                tree_members_json=?
            WHERE id=? AND observation_state='open'
            """,
            (
                last_seen_at,
                max_cpu_pct,
                avg_cpu_pct,
                max_rss_mb,
                avg_rss_mb,
                peak_mem_pct,
                health_worst,
                sample_count,
                progress_pct,
                progress_phase,
                progress_message,
                tree_members_json,
                session_id,
            ),
        )

    def add_sample(
        self,
        session_id: int,
        ts: float,
        cpu_pct: float | None,
        rss_mb: float | None,
        mem_pct: float | None,
        threads: int | None,
        read_mb_s: float | None,
        write_mb_s: float | None,
        host_cpu_pct: float | None,
        host_ram_pct: float | None,
        tree_cpu_unknown_count: int,
        tree_ram_unknown_count: int,
        child_count: int,
    ) -> None:
        self.conn.execute(
            """
            INSERT INTO samples (
                session_id, ts, cpu_pct, rss_mb, mem_pct, threads, read_mb_s,
                write_mb_s, host_cpu_pct, host_ram_pct, tree_unknown_count,
                tree_cpu_unknown_count, tree_ram_unknown_count, child_count
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                session_id, ts, cpu_pct, rss_mb, mem_pct, threads, read_mb_s,
                write_mb_s, host_cpu_pct, host_ram_pct,
                int(tree_cpu_unknown_count + tree_ram_unknown_count),
                tree_cpu_unknown_count, tree_ram_unknown_count, child_count,
            ),
        )

    def add_alert(
        self,
        session_id: int,
        ts: float,
        severity: str,
        metric: str,
        value: float,
        message: str,
    ) -> None:
        self.conn.execute(
            """
            INSERT INTO alerts (session_id, ts, severity, metric, value, message)
            VALUES (?, ?, ?, ?, ?, ?)
            """,
            (session_id, ts, severity, metric, value, message),
        )

    def end_session(
        self,
        session_id: int,
        *,
        ended_at: float,
        started_at: float,
        end_reason: str,
        max_cpu_pct: float,
        avg_cpu_pct: float,
        max_rss_mb: float,
        avg_rss_mb: float,
        peak_mem_pct: float,
        health_worst: str,
        sample_count: int,
        health_score_json: str,
        tree_end_state: str,
        tree_end_detail: str,
    ) -> None:
        self.conn.execute(
            """
            UPDATE sessions
            SET ended_at=?, observation_ended_at=?, observation_state='closed',
                duration_s=?, end_reason=?, max_cpu_pct=?, avg_cpu_pct=?,
                max_rss_mb=?, avg_rss_mb=?, peak_mem_pct=?, health_worst=?,
                sample_count=?, health_score_json=?, tree_end_state=?,
                tree_end_detail=?,
                session_status=CASE WHEN ?='process_ended' THEN 'observed_exit' ELSE 'unavailable' END,
                observed_exit_at=CASE WHEN ?='process_ended' THEN ? ELSE NULL END
            WHERE id=?
            """,
            (
                ended_at,
                ended_at,
                max(0.0, ended_at - started_at),
                end_reason,
                max_cpu_pct,
                avg_cpu_pct,
                max_rss_mb,
                avg_rss_mb,
                peak_mem_pct,
                health_worst,
                sample_count,
                health_score_json,
                tree_end_state,
                tree_end_detail,
                end_reason,
                end_reason,
                ended_at,
                session_id,
            ),
        )

    def end_while_offline(self, session_id: int, observed_at: float) -> None:
        # The process exit time is unknowable; preserve the last observation only.
        self.conn.execute(
            """
            UPDATE sessions
            SET observation_state='closed', observation_ended_at=?,
                ended_at=NULL, duration_s=NULL, end_reason='ended_while_monitor_off',
                session_status='monitoring_interrupted',
                tree_end_state='unknown',
                tree_end_detail='The monitor was offline when the process ended.'
            WHERE id=? AND observation_state='open'
            """,
            (observed_at, session_id),
        )

    def end_observation(
        self, session_id: int, observed_at: float, reason: str
    ) -> None:
        # Stop tracking without claiming the observed process exited.
        self.conn.execute(
            """
            UPDATE sessions
            SET observation_state='closed', observation_ended_at=?,
                ended_at=NULL, duration_s=NULL, end_reason=?,
                session_status='unavailable',
                tree_end_state='unknown',
                tree_end_detail='The workload observation ended before root-process termination was confirmed.'
            WHERE id=? AND observation_state='open'
            """,
            (observed_at, reason, session_id),
        )

    def history(self, limit: int = 200) -> list[dict[str, Any]]:
        target = max(1, min(1000, int(limit)))
        page = self.history_page(limit=min(100, target))
        rows = list(page["rows"])
        while page["has_more"] and len(rows) < target:
            page = self.history_page(
                cursor=page["next_cursor"],
                limit=min(100, target - len(rows)),
            )
            rows.extend(page["rows"])
        return rows[:target]

    def history_page(
        self,
        *,
        cursor: tuple[float, int] | None = None,
        limit: int = 50,
        category: str | None = None,
        application: str | None = None,
        since: float | None = None,
    ) -> dict[str, Any]:
        page_size = max(1, min(100, int(limit)))
        sort_key = "COALESCE(observation_ended_at, ended_at, last_seen_at, first_seen_at, 0)"
        conditions = [
            "(observation_state='closed' OR "
            "(runtime_kind<>'python' AND observation_state='open'))"
        ]
        params: list[Any] = []
        if category:
            conditions.append("category=?")
            params.append(str(category))
        if application:
            escaped = (
                str(application).strip().lower()
                .replace("^", "^^").replace("%", "^%").replace("_", "^_")
            )
            if escaped:
                conditions.append(
                    "(LOWER(COALESCE(process_name,'')) LIKE ? ESCAPE '^' "
                    "OR LOWER(COALESCE(workspace_label,'')) LIKE ? ESCAPE '^')"
                )
                needle = f"%{escaped}%"
                params.extend((needle, needle))
        if since is not None:
            conditions.append(
                "COALESCE(first_seen_at,last_seen_at,observation_ended_at,ended_at,0)>=?"
            )
            params.append(float(since))
        where = " AND ".join(conditions)
        if cursor is None:
            rows = self.conn.execute(
                f"""
                SELECT *, {sort_key} AS history_sort_ts
                FROM sessions
                WHERE {where}
                ORDER BY history_sort_ts DESC, id DESC
                LIMIT ?
                """,
                (*params, page_size + 1),
            ).fetchall()
        else:
            rows = self.conn.execute(
                f"""
                SELECT *, {sort_key} AS history_sort_ts
                FROM sessions
                WHERE {where}
                  AND ({sort_key} < ? OR ({sort_key} = ? AND id < ?))
                ORDER BY history_sort_ts DESC, id DESC
                LIMIT ?
                """,
                (*params, float(cursor[0]), float(cursor[0]), int(cursor[1]), page_size + 1),
            ).fetchall()
        has_more = len(rows) > page_size
        items = [dict(row) for row in rows[:page_size]]
        for item in items:
            try:
                item["run_health"] = json.loads(item.get("health_score_json") or "null")
            except (json.JSONDecodeError, TypeError):
                item["run_health"] = None
        next_cursor = None
        if items:
            last = items[-1]
            next_cursor = (
                float(last.get("history_sort_ts") or 0.0),
                int(last["id"]),
            )
        return {"rows": items, "has_more": has_more, "next_cursor": next_cursor}

    def session_for_scoring(self, session_id: int) -> dict[str, Any] | None:
        row = self.conn.execute(
            "SELECT * FROM sessions WHERE id=?", (int(session_id),)
        ).fetchone()
        return dict(row) if row else None

    def samples_for_session(
        self, session_id: int, *, batch_size: int = 512
    ) -> Iterator[dict[str, Any]]:
        cursor = self.conn.execute(
            "SELECT * FROM samples WHERE session_id=? ORDER BY ts, id",
            (int(session_id),),
        )
        bounded_batch_size = max(1, min(2048, int(batch_size)))

        def iterate() -> Iterator[dict[str, Any]]:
            try:
                while True:
                    rows = cursor.fetchmany(bounded_batch_size)
                    if not rows:
                        return
                    for row in rows:
                        yield dict(row)
            finally:
                cursor.close()

        return iterate()

    def cleanup_samples(self, retention_days: int) -> None:
        cutoff = time.time() - max(1, retention_days) * 86400
        self.conn.execute("DELETE FROM samples WHERE ts < ?", (cutoff,))

    def cleanup_history(
        self,
        retention_days: int,
        *,
        max_closed_sessions: int = 10000,
        now: float | None = None,
    ) -> int:
        """Bound closed universal rows by age and count; preserve Python history."""
        reference = time.time() if now is None else float(now)
        cutoff = reference - max(1, int(retention_days)) * 86400
        max_rows = max(1, int(max_closed_sessions))
        base = "runtime_kind<>'python' AND observation_state='closed'"
        sort_key = "COALESCE(observation_ended_at, ended_at, last_seen_at, first_seen_at, 0)"
        aged = f"{sort_key} < ?"
        expired = (
            f"{base} AND ({aged} OR id NOT IN ("
            f"SELECT id FROM sessions WHERE {base} AND {sort_key}>=? "
            f"ORDER BY {sort_key} DESC, id DESC LIMIT ?))"
        )
        with self.batch():
            self.conn.execute(
                f"DELETE FROM samples WHERE session_id IN (SELECT id FROM sessions WHERE {expired})",
                (cutoff, cutoff, max_rows),
            )
            self.conn.execute(
                f"DELETE FROM alerts WHERE session_id IN (SELECT id FROM sessions WHERE {expired})",
                (cutoff, cutoff, max_rows),
            )
            result = self.conn.execute(
                f"DELETE FROM sessions WHERE {expired}",
                (cutoff, cutoff, max_rows),
            )
        return max(0, int(result.rowcount))
