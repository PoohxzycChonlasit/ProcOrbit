from __future__ import annotations

import base64
import os
import subprocess
import sys
import time
from datetime import datetime
from pathlib import Path

import psutil
from PySide6.QtCore import QLocale, QRect, Qt, QTimer, Signal, Slot
from PySide6.QtGui import (
    QAction,
    QColor,
    QGuiApplication,
    QIcon,
    QKeySequence,
    QPainter,
    QPen,
    QPixmap,
    QShortcut,
)
from PySide6.QtWidgets import (
    QApplication,
    QCheckBox,
    QComboBox,
    QDialog,
    QDialogButtonBox,
    QDoubleSpinBox,
    QFormLayout,
    QFrame,
    QHBoxLayout,
    QLabel,
    QLineEdit,
    QMainWindow,
    QMenu,
    QMessageBox,
    QPushButton,
    QScrollArea,
    QSizePolicy,
    QSpinBox,
    QStackedWidget,
    QSystemTrayIcon,
    QTabWidget,
    QVBoxLayout,
    QWidget,
)

from config import APP_NAME, CONFIG_PATH, DB_PATH, load_config, save_config
from monitor import MonitorWorker, PsutilProcessSource, script_info
from expandable_home import ExpandableProcessHome
from process_inventory import ProcessSnapshot
from process_origin_dialog import ProcessOriginDialog
from process_window import ProcessWindow
from process_classifier import CATEGORIES


COLORS = {
    "bg": "#0B0F0C",
    "surface": "#101612",
    "row": "#121A14",
    "hover": "#19231B",
    "border": "#263329",
    "text": "#A9C9AD",
    "secondary": "#79937D",
    "muted": "#586B5B",
    "accent": "#6FA576",
    "bright": "#88B98E",
    "WATCH": "#B89B58",
    "HIGH": "#C27F55",
    "CRITICAL": "#C56C70",
    "HEALTHY": "#6FA576",
}


def fmt_value(value, unit: str = "", digits: int = 1):
    if value is None:
        return "—"
    try:
        return f"{float(value):.{digits}f}{unit}"
    except (TypeError, ValueError):
        return "—"


def fmt_memory(value):
    if value is None:
        return "—"
    value = float(value)
    return f"{value / 1024:.2f} GB" if value >= 1024 else f"{value:.0f} MB"


def fmt_duration(seconds):
    if seconds is None:
        return "—"
    seconds = max(0, int(seconds))
    hours, rem = divmod(seconds, 3600)
    minutes, secs = divmod(rem, 60)
    if hours:
        return f"{hours}h {minutes:02d}m"
    if minutes:
        return f"{minutes}m {secs:02d}s"
    return f"{secs}s"


def fmt_dt(ts):
    if not ts:
        return "Unavailable"
    try:
        return datetime.fromtimestamp(float(ts)).strftime("%Y-%m-%d %H:%M:%S")
    except (ValueError, TypeError, OSError, OverflowError):
        return "Unavailable"


def short_path(value: str | None, limit: int = 38):
    if not value:
        return "Project unavailable"
    value = str(value)
    if value in {"Unavailable", "Access denied"}:
        return value
    if len(value) <= limit:
        return value
    pieces = value.replace("/", "\\").rstrip("\\").split("\\")
    tail = "\\".join(pieces[-2:]) if len(pieces) > 1 else value[-limit:]
    return "…\\" + tail


def app_icon() -> QIcon:
    icon_path = Path(__file__).resolve().parent / "pythonwatch.ico"
    icon = QIcon(str(icon_path))
    if not icon.isNull():
        return icon
    pixmap = QPixmap(32, 32)
    pixmap.fill(QColor(COLORS["bg"]))
    painter = QPainter(pixmap)
    painter.setRenderHint(QPainter.Antialiasing)
    painter.setPen(QPen(QColor(COLORS["accent"]), 2))
    painter.drawRoundedRect(5, 6, 22, 17, 3, 3)
    painter.drawLine(16, 23, 16, 27)
    painter.drawLine(11, 27, 21, 27)
    for (x1, y1), (x2, y2) in zip(
        [(9, 18), (13, 18), (16, 12), (19, 17)],
        [(13, 18), (16, 12), (19, 17), (23, 11)],
    ):
        painter.drawLine(x1, y1, x2, y2)
    painter.end()
    return QIcon(pixmap)


def startup_shortcut_path() -> Path:
    roaming = Path(os.environ.get("APPDATA", Path.home() / "AppData" / "Roaming"))
    return roaming / "Microsoft" / "Windows" / "Start Menu" / "Programs" / "Startup" / "ProcOrbit.lnk"


def current_launch_paths():
    program_files = Path(os.environ.get("ProgramFiles", r"C:\Program Files"))
    installed_root = program_files / APP_NAME
    installed_pythonw = installed_root / ".venv" / "Scripts" / "pythonw.exe"
    installed_main = installed_root / "app" / "main.py"
    if installed_pythonw.is_file() and installed_main.is_file():
        return installed_pythonw, installed_main

    main_py = Path(__file__).resolve().with_name("main.py")
    interpreter = Path(sys.executable)
    pythonw = interpreter.with_name(
        "pythonw.exe" if interpreter.name.lower() == "python.exe" else interpreter.name
    )
    if not pythonw.exists():
        pythonw = interpreter
    return pythonw, main_py


def set_startup_shortcut(enabled: bool) -> None:
    shortcut = startup_shortcut_path()
    if not enabled:
        if shortcut.exists():
            shortcut.unlink()
        return
    pythonw, main_py = current_launch_paths()
    icon_path = Path(__file__).resolve().with_name("pythonwatch.ico")
    args = f'-B "{main_py}"'
    escaped = lambda value: str(value).replace("'", "''")
    script = (
        "$shell = New-Object -ComObject WScript.Shell; "
        f"$link = $shell.CreateShortcut('{escaped(shortcut)}'); "
        f"$link.TargetPath = '{escaped(pythonw)}'; "
        f"$link.Arguments = '{escaped(args)}'; "
        f"$link.WorkingDirectory = '{escaped(main_py.parent.parent)}'; "
        "$link.Description = 'ProcOrbit process monitor'; "
        f"$link.IconLocation = '{escaped(icon_path)}'; "
        "$link.Save()"
    )
    encoded = base64.b64encode(script.encode("utf-16le")).decode("ascii")
    flags = getattr(subprocess, "CREATE_NO_WINDOW", 0)
    subprocess.run(
        [
            "powershell.exe", "-NoProfile", "-NonInteractive",
            "-WindowStyle", "Hidden", "-EncodedCommand", encoded,
        ],
        check=True,
        timeout=12,
        creationflags=flags,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )


def detail_read(proc, method: str):
    try:
        value = getattr(proc, method)()
        if method == "cmdline":
            return subprocess.list2cmdline([str(x) for x in value]) if value else "Unavailable"
        return str(value) if value is not None else "Unavailable"
    except psutil.AccessDenied:
        return "Access denied"
    except (psutil.Error, OSError, ProcessLookupError):
        return "Unavailable"


def virtualenv_for_executable(executable):
    if not executable or executable in {"Unavailable", "Access denied"}:
        return None
    try:
        exe_path = Path(executable)
        if exe_path.parent.name.lower() == "scripts":
            candidate = exe_path.parent.parent
            if (candidate / "pyvenv.cfg").is_file():
                return str(candidate)
    except (OSError, ValueError):
        pass
    return None


def exact_detail_fields(pid, expected_created_at, process_source=None):
    fields = {"exe": "Unavailable", "cmdline": "Unavailable", "cwd": "Unavailable"}
    if expected_created_at is None:
        return {**{key: "Identity unavailable" for key in fields}, "_argv": None}
    source = (
        PsutilProcessSource() if process_source is None else process_source
    )
    try:
        proc = source.lookup(int(pid))
        if proc is None:
            return {**fields, "_argv": None}
        actual = proc.create_time()
        if abs(float(actual) - float(expected_created_at)) > 0.01:
            return {
                **{key: "Process ended or PID was reused" for key in fields},
                "_argv": None,
            }
    except psutil.AccessDenied:
        return {**{key: "Access denied" for key in fields}, "_argv": None}
    except (psutil.Error, OSError, ProcessLookupError, ValueError, TypeError):
        return {**fields, "_argv": None}
    try:
        argv = proc.cmdline()
        fields["cmdline"] = (
            subprocess.list2cmdline([str(x) for x in argv])
            if argv else "Unavailable"
        )
    except psutil.AccessDenied:
        argv = None
        fields["cmdline"] = "Access denied"
    except (psutil.Error, OSError, ProcessLookupError):
        argv = None
    fields["exe"] = detail_read(proc, "exe")
    fields["cwd"] = detail_read(proc, "cwd")
    return {**fields, "_argv": list(argv) if argv else None}


def enrich_details(row: dict, process_source=None):
    parent = dict(row.get("parent_process") or {})
    if parent.get("pid"):
        details = exact_detail_fields(
            parent["pid"], parent.get("created_at"), process_source
        )
        parent["exe"] = details["exe"]
        parent["cmdline"] = details["cmdline"]
    else:
        parent["exe"] = parent["cmdline"] = "Unavailable"

    tree = []
    for source in row.get("process_tree", []):
        node = dict(source)
        details = exact_detail_fields(
            node.get("pid"), node.get("created_at"), process_source
        )
        node.update({key: value for key, value in details.items() if key != "_argv"})
        if node.get("is_python"):
            cwd = node.get("cwd")
            parse_cwd = cwd if cwd not in {"Unavailable", "Access denied"} else None
            label, script_path, module_name, project_path = script_info(
                details.get("_argv"), node.get("name") or "python", parse_cwd
            )
            node["script_label"] = label
            node["script_path"] = script_path
            node["module_name"] = module_name
            node["project_path"] = project_path
            node["virtualenv_path"] = virtualenv_for_executable(node.get("exe"))
        tree.append(node)
    enriched = dict(row)
    enriched["parent_process"] = parent
    enriched["process_tree"] = tree
    return enriched


class ProcessRow(QFrame):
    clicked = Signal()

    def __init__(self, row: dict, parent=None):
        super().__init__(parent)
        self.row = row
        self._name_full = str(row.get("script_label") or row.get("process_name") or "Python")
        self._path_full = str(row.get("project_path") or "Project unavailable")
        self.setObjectName("processRow")
        self.setCursor(Qt.PointingHandCursor)
        self.setMinimumHeight(53)
        self.setMaximumHeight(62)

        outer = QVBoxLayout(self)
        outer.setContentsMargins(7, 5, 7, 5)
        outer.setSpacing(2)
        top = QHBoxLayout()
        top.setSpacing(5)

        dot = QLabel("●")
        dot.setStyleSheet(f"color:{COLORS.get(row.get('health'), COLORS['accent'])};")
        dot.setFixedWidth(12)
        name = QLabel(self._name_full)
        name.setObjectName("processName")
        name.setSizePolicy(QSizePolicy.Expanding, QSizePolicy.Preferred)
        name.setMinimumWidth(0)
        name.setToolTip(self._name_full)
        cpu = QLabel(f"{fmt_value(row.get('tree_cpu_pct'), '%', 0)}")
        ram = QLabel(fmt_memory(row.get("tree_rss_mb")))
        elapsed = QLabel(fmt_duration(row.get("elapsed_s")))
        for label in (cpu, ram, elapsed):
            label.setObjectName("metric")
            label.setAlignment(Qt.AlignRight | Qt.AlignVCenter)
        top.addWidget(dot)
        top.addWidget(name, 1)
        top.addWidget(cpu)
        top.addWidget(ram)
        top.addWidget(elapsed)
        outer.addLayout(top)

        lower = QHBoxLayout()
        lower.setSpacing(4)
        path = QLabel(short_path(self._path_full))
        path.setObjectName("path")
        path.setMinimumWidth(0)
        path.setToolTip(self._path_full)
        self.name_label = name
        self.path_label = path
        lower.addWidget(path, 1)
        if row.get("child_count"):
            children = QLabel(f"{row['child_count']} child processes")
            children.setObjectName("path")
            lower.addWidget(children)
        if row.get("tree_cpu_unknown") or row.get("tree_ram_unknown"):
            partial = QLabel("partial metrics")
            partial.setObjectName("warning")
            lower.addWidget(partial)
        outer.addLayout(lower)

        for label in (dot, name, cpu, ram, elapsed, path):
            label.setAttribute(Qt.WA_TransparentForMouseEvents, True)

    def resizeEvent(self, event):
        super().resizeEvent(event)
        QTimer.singleShot(0, self._update_elided_text)

    def _update_elided_text(self):
        if not self.name_label or not self.path_label:
            return
        name_width = max(0, self.name_label.width() - 4)
        path_width = max(0, self.path_label.width() - 4)
        self.name_label.setText(
            self.name_label.fontMetrics().elidedText(
                self._name_full, Qt.ElideMiddle, name_width
            )
        )
        self.path_label.setText(
            self.path_label.fontMetrics().elidedText(
                short_path(self._path_full), Qt.ElideMiddle, path_width
            )
        )

    def mousePressEvent(self, event):
        if event.button() == Qt.LeftButton:
            self.clicked.emit()
        super().mousePressEvent(event)


class HistoryRow(QFrame):
    clicked = Signal()

    def __init__(self, row: dict, parent=None):
        super().__init__(parent)
        self.row = row
        self.setObjectName("processRow")
        self.setCursor(Qt.PointingHandCursor)
        self.setMinimumHeight(48)
        box = QVBoxLayout(self)
        box.setContentsMargins(6, 4, 6, 4)
        box.setSpacing(2)
        if row.get("runtime_kind", "python") != "python":
            status = str(row.get("session_status") or "unavailable")
            if row.get("observation_state") == "open":
                state_text = (
                    "Running · monitoring active"
                    if status == "running" else
                    "Process present · latest observation uncertain"
                    if status == "unavailable" else
                    "Monitoring interrupted"
                )
                observed_duration = max(
                    0.0,
                    float(row.get("last_seen_at") or 0.0)
                    - float(row.get("first_seen_at") or 0.0),
                )
            elif status == "observed_exit":
                state_text = "Exit observed · task outcome unknown"
                observed_duration = row.get("duration_s")
            elif status == "monitoring_interrupted":
                state_text = "Monitoring interrupted · exit time unknown"
                observed_duration = None
            else:
                state_text = "Observation ended · process state uncertain"
                observed_duration = None
            category = str(row.get("category") or "Unknown")
            name = str(row.get("process_name") or "Development process")
            workspace = row.get("workspace_label") or (
                "Origin " + str(row.get("attribution_status") or "unavailable")
            )
            sample_count = int(row.get("sample_count") or 0)
            resource_summary = (
                "Resources pending first sample"
                if sample_count <= 0 else
                f"CPU avg {fmt_value(row.get('avg_cpu_pct'), '%')} · "
                f"RAM avg {fmt_memory(row.get('avg_rss_mb'))} · "
                f"RAM peak {fmt_memory(row.get('max_rss_mb'))}"
            )
            self.title = QLabel(f"{category} · {name} · PID {row.get('pid')}")
            self.title.setObjectName("processName")
            self.title.setWordWrap(True)
            self.title.setToolTip(name)
            self.summary = QLabel(
                f"{workspace} · {state_text} · Observed {fmt_duration(observed_duration)} · "
                f"{resource_summary}"
            )
            self.summary.setObjectName("path")
            self.summary.setWordWrap(True)
            self.summary.setToolTip(str(row.get("workspace_path") or workspace))
            box.addWidget(self.title)
            box.addWidget(self.summary)
            for label in (self.title, self.summary):
                label.setAttribute(Qt.WA_TransparentForMouseEvents, True)
            return
        health = row.get("run_health") or {}
        score = health.get("score")
        if score is None:
            score_text = "Not enough data"
        else:
            score_text = f"{score}  {health.get('grade') or 'Unrated'}"
        confidence = health.get("confidence") or "LOW"
        name = str(row.get("script_label") or row.get("process_name") or "Python")
        self.title = QLabel(
            f"{score_text} · {name} · {fmt_duration(row.get('duration_s'))}"
        )
        self.title.setObjectName("processName")
        self.title.setWordWrap(True)
        self.title.setToolTip(name)
        metrics = health.get("metrics") or {}
        coverage = (
            " · INCOMPLETE SAMPLE COVERAGE"
            if metrics.get("sample_evidence_complete") is False else ""
        )
        cpu = metrics.get("tree_cpu_avg_pct", row.get("avg_cpu_pct"))
        ram = metrics.get("tree_ram_peak_mb", row.get("max_rss_mb"))
        end_reason = row.get("end_reason") or "End state unavailable"
        if metrics.get("monitor_interrupted") and end_reason == "process_ended":
            end_text = "Monitor restarted; root end later observed"
        elif metrics.get("monitor_interrupted"):
            end_text = "Monitor restarted; end uncertain"
        elif end_reason == "process_ended":
            end_text = "Root end observed"
        elif end_reason == "ended_while_monitor_off":
            end_text = "End not observed"
        else:
            end_text = "Observation ended; process end unknown"
        self.summary = QLabel(
            f"RAM peak {fmt_memory(ram)} · CPU avg {fmt_value(cpu, '%')} of host · "
            f"{confidence} confidence · {end_text}{coverage}"
        )
        self.summary.setObjectName("path")
        self.summary.setWordWrap(True)
        self.summary.setToolTip(short_path(row.get("project_path") or row.get("cwd"), 60))
        box.addWidget(self.title)
        box.addWidget(self.summary)
        for label in (self.title, self.summary):
            label.setAttribute(Qt.WA_TransparentForMouseEvents, True)

    def mousePressEvent(self, event):
        if event.button() == Qt.LeftButton:
            self.clicked.emit()
        super().mousePressEvent(event)


class SettingsDialog(QDialog):
    def __init__(self, config: dict, parent=None):
        super().__init__(parent)
        self.setWindowTitle("ProcOrbit Settings")
        self.setWindowIcon(app_icon())
        self.config = config
        root = QVBoxLayout(self)
        root.setContentsMargins(12, 10, 12, 10)
        root.setSpacing(7)

        self.settings_scroll = QScrollArea()
        self.settings_scroll.setWidgetResizable(True)
        self.settings_scroll.setHorizontalScrollBarPolicy(Qt.ScrollBarAlwaysOff)
        form_widget = QWidget()
        form = QFormLayout(form_widget)
        form.setHorizontalSpacing(12)
        form.setVerticalSpacing(7)
        self.startup = QCheckBox("Start with Windows")
        self.startup.setChecked(startup_shortcut_path().exists())
        self.hidden = QCheckBox("Launch hidden to tray")
        self.hidden.setChecked(bool(config.get("launch_hidden", True)))
        self.notifications = QCheckBox("Health notifications")
        self.notifications.setChecked(bool(config.get("notifications_enabled", True)))
        self.persist_python_metadata = QCheckBox(
            "Save detailed Python process metadata in history"
        )
        self.persist_python_metadata.setChecked(
            bool(config.get("persist_python_metadata", False))
        )
        self.workload_history = QCheckBox(
            "Save universal application and background process history"
        )
        self.workload_history.setChecked(
            bool(config.get("workload_history_enabled", False))
        )
        self.workload_origin_details = QCheckBox(
            "Save full origin paths and redacted launch arguments"
        )
        self.workload_origin_details.setChecked(
            bool(config.get("persist_workload_origin_details", False))
        )
        self.workload_origin_details.setEnabled(self.workload_history.isChecked())
        self.workload_history.toggled.connect(self.workload_origin_details.setEnabled)
        self.visible_poll = self._double(config.get("poll_interval_sec", 2.0), 1.0, 10.0)
        self.hidden_poll = self._double(config.get("hidden_poll_interval_sec", 3.0), 2.0, 30.0)
        self.retention = QSpinBox()
        self.retention.setLocale(QLocale.c())
        self.retention.setRange(1, 90)
        self.retention.setValue(int(config.get("sample_retention_days", 7)))
        self.history_retention = QSpinBox()
        self.history_retention.setLocale(QLocale.c())
        self.history_retention.setRange(1, 365)
        self.history_retention.setValue(int(config.get("history_retention_days", 90)))
        self.history_session_cap = QSpinBox()
        self.history_session_cap.setLocale(QLocale.c())
        self.history_session_cap.setRange(100, 100000)
        self.history_session_cap.setSingleStep(1000)
        self.history_session_cap.setValue(
            int(config.get("history_max_closed_sessions", 10000))
        )
        history_disclosure = QLabel(
            "Stored only on this device. Universal non-Python history is opt-in "
            "and bounded by age and session count; existing Python history keeps "
            "its established retention behavior. Environment variables and raw "
            "command lines are never saved."
        )
        history_disclosure.setObjectName("summary")
        history_disclosure.setWordWrap(True)
        form.addRow(self.startup)
        form.addRow(self.hidden)
        form.addRow(self.notifications)
        form.addRow(self.persist_python_metadata)
        form.addRow(history_disclosure)
        form.addRow(self.workload_history)
        form.addRow(self.workload_origin_details)
        form.addRow("Visible polling (seconds)", self.visible_poll)
        form.addRow("Hidden polling (seconds)", self.hidden_poll)
        form.addRow("Sample retention (days)", self.retention)
        form.addRow("Universal session retention (days)", self.history_retention)
        form.addRow("Maximum closed universal sessions", self.history_session_cap)
        self.settings_scroll.setWidget(form_widget)
        root.addWidget(self.settings_scroll, 1)

        buttons = QDialogButtonBox(QDialogButtonBox.Save | QDialogButtonBox.Cancel)
        buttons.accepted.connect(self.accept)
        buttons.rejected.connect(self.reject)
        root.addWidget(buttons)
        screen = QGuiApplication.primaryScreen()
        available = screen.availableGeometry() if screen else None
        available_width = available.width() if available else 380
        available_height = available.height() if available else 500
        width = min(380, max(1, available_width))
        height = min(360, max(1, available_height - min(48, available_height // 8)))
        self.setFixedWidth(width)
        self.setMinimumHeight(min(220, height))
        self.setMaximumHeight(height)
        self.resize(width, height)

    @staticmethod
    def _double(value, minimum, maximum):
        box = QDoubleSpinBox()
        box.setLocale(QLocale.c())
        box.setRange(minimum, maximum)
        box.setSingleStep(0.5)
        box.setDecimals(1)
        box.setValue(float(value))
        return box

    def values(self):
        updated = dict(self.config)
        updated["launch_hidden"] = self.hidden.isChecked()
        updated["notifications_enabled"] = self.notifications.isChecked()
        updated["persist_python_metadata"] = self.persist_python_metadata.isChecked()
        updated["workload_history_enabled"] = self.workload_history.isChecked()
        updated["persist_workload_origin_details"] = (
            self.workload_history.isChecked()
            and self.workload_origin_details.isChecked()
        )
        updated["poll_interval_sec"] = self.visible_poll.value()
        updated["hidden_poll_interval_sec"] = self.hidden_poll.value()
        updated["sample_retention_days"] = self.retention.value()
        updated["history_retention_days"] = self.history_retention.value()
        updated["history_max_closed_sessions"] = self.history_session_cap.value()
        return updated, self.startup.isChecked()


class MonitorWindow(QMainWindow):
    HISTORY_PAGE_SIZE = 50
    alert_received = Signal(str, str)

    def __init__(self, worker: MonitorWorker, icon: QIcon, config: dict, parent=None):
        super().__init__(parent)
        self.worker = worker
        self.process_source = getattr(worker, "process_source", None)
        if self.process_source is None:
            self.process_source = PsutilProcessSource()
        self.icon = icon
        self.config = config
        self.active_rows: list[dict] = []
        self.history_rows: list[dict] = []
        self.latest_system: dict = {}
        self.paused = False
        self.monitor_error: str | None = None
        self.detail_return_page = None
        self.history_generation = 0
        self.history_cursor: tuple[float, int] | None = None
        self.history_page_cursor: tuple[float, int] | None = None
        self.history_filter_since: float | None = None
        self.history_previous_cursors: list[tuple[float, int] | None] = []
        self.history_has_more = False
        self.history_loading = False
        self.history_request_action = "refresh"
        self.history_request_cursor: tuple[float, int] | None = None
        self.history_retry: tuple[str, tuple[float, int] | None] | None = None
        self._geometry_initialized = False
        self._restoring_geometry = False
        self._process_window: ProcessWindow | None = None
        self.latest_process_snapshot: ProcessSnapshot | None = None

        self.setWindowTitle(APP_NAME)
        self.setWindowIcon(icon)
        self.setMinimumSize(500, 420)
        self.setWindowFlags(
            Qt.Window | Qt.WindowSystemMenuHint | Qt.WindowMinimizeButtonHint
            | Qt.WindowMaximizeButtonHint | Qt.WindowCloseButtonHint
        )
        self.resize(980, 680)

        root = QWidget()
        root.setObjectName("root")
        root.setStyleSheet(f"""
            QWidget#root {{ background:{COLORS['bg']}; border:1px solid {COLORS['border']}; }}
            QLabel {{ color:{COLORS['text']}; font-family:'Segoe UI'; }}
            QLabel#appTitle {{ color:{COLORS['bright']}; font-size:13px; font-weight:700; }}
            QLabel#status {{ color:{COLORS['accent']}; font-size:10px; }}
            QLabel#summary {{ color:{COLORS['secondary']}; font-size:11px; }}
            QLabel#processName {{ color:{COLORS['text']}; font-size:11px; font-weight:600; }}
            QLabel#metric {{ color:{COLORS['bright']}; font-size:10px; }}
            QLabel#path {{ color:{COLORS['secondary']}; font-size:9px; }}
            QLabel#warning {{ color:{COLORS['WATCH']}; font-size:9px; }}
            QPushButton {{ background:transparent; color:{COLORS['secondary']}; border:1px solid transparent; padding:3px 7px; min-height:24px; max-height:28px; font-family:'Segoe UI'; font-size:10px; }}
            QPushButton:hover {{ background:{COLORS['hover']}; color:{COLORS['bright']}; border-color:{COLORS['border']}; }}
            QTabWidget::pane {{ border:1px solid {COLORS['border']}; background:{COLORS['bg']}; }}
            QTabBar::tab {{ background:{COLORS['surface']}; color:{COLORS['secondary']}; padding:5px 10px; border:1px solid {COLORS['border']}; }}
            QTabBar::tab:selected {{ color:{COLORS['bright']}; border-bottom:2px solid {COLORS['accent']}; }}
            QFrame#processRow {{ background:transparent; border-bottom:1px solid {COLORS['border']}; }}
            QFrame#processRow:hover {{ background:{COLORS['hover']}; }}
            QScrollArea {{ border:0; background:transparent; }}
            QScrollBar:vertical {{ width:8px; background:{COLORS['surface']}; }}
            QScrollBar::handle:vertical {{ background:{COLORS['border']}; min-height:22px; }}
            QScrollBar::add-line:vertical, QScrollBar::sub-line:vertical {{ height:0; }}
        """)
        self.setCentralWidget(root)
        outer = QVBoxLayout(root)
        outer.setContentsMargins(9, 7, 9, 8)
        outer.setSpacing(5)

        header = QHBoxLayout()
        header.setSpacing(6)
        title = QLabel("ProcOrbit")
        title.setObjectName("appTitle")
        self.status = QLabel("● LIVE")
        self.status.setObjectName("status")
        header.addWidget(title)
        header.addStretch()
        header.addWidget(self.status)
        outer.addLayout(header)

        rule = QFrame()
        rule.setFrameShape(QFrame.HLine)
        rule.setStyleSheet(f"color:{COLORS['border']};")
        outer.addWidget(rule)

        self.stack = QStackedWidget()
        self.main_page = self._build_main_page()
        self.detail_page = self._build_detail_page()
        self.history_page = self._build_history_page()
        self.stack.addWidget(self.main_page)
        self.stack.addWidget(self.detail_page)
        self.stack.addWidget(self.history_page)
        outer.addWidget(self.stack, 1)

        footer = QHBoxLayout()
        footer.setSpacing(4)
        footer.addStretch()
        self.history_button = QPushButton("History")
        self.history_button.clicked.connect(self.show_history)
        self.processes_button = QPushButton("All processes")
        self.processes_button.clicked.connect(self.show_all_processes)
        self.settings_button = QPushButton("Settings")
        footer.addWidget(self.processes_button)
        footer.addWidget(self.history_button)
        footer.addWidget(self.settings_button)
        outer.addLayout(footer)

        self._connect_worker_signals(self.worker)
        self._geometry_save_timer = QTimer(self)
        self._geometry_save_timer.setSingleShot(True)
        self._geometry_save_timer.setInterval(350)
        self._geometry_save_timer.timeout.connect(self.save_geometry)
        self._restore_geometry()

    def _build_main_page(self):
        page = QWidget()
        layout = QVBoxLayout(page)
        layout.setContentsMargins(0, 0, 0, 0)
        layout.setSpacing(5)
        self.main_tabs = QTabWidget()
        self.main_tabs.setDocumentMode(True)
        self.activity_page = QWidget()
        activity_layout = QVBoxLayout(self.activity_page)
        activity_layout.setContentsMargins(0, 0, 0, 0)
        activity_layout.setSpacing(5)
        self.activity_summary = QLabel("Starting universal process inventory…")
        self.activity_summary.setObjectName("summary")
        activity_layout.addWidget(self.activity_summary)
        self.home_view = ExpandableProcessHome(self.activity_page)
        self.home_view.processActivated.connect(self.show_process_details)
        self.search_shortcut = QShortcut(QKeySequence.Find, self)
        self.search_shortcut.activated.connect(self.home_view.search.setFocus)
        activity_layout.addWidget(self.home_view, 1)
        self.main_tabs.addTab(self.activity_page, "Activity")

        self.python_page = QWidget()
        python_layout = QVBoxLayout(self.python_page)
        python_layout.setContentsMargins(0, 0, 0, 0)
        python_layout.setSpacing(5)
        self.summary = QLabel("Starting monitor…")
        self.summary.setObjectName("summary")
        python_layout.addWidget(self.summary)

        self.list_scroll = QScrollArea()
        self.list_scroll.setWidgetResizable(True)
        self.list_scroll.setHorizontalScrollBarPolicy(Qt.ScrollBarAlwaysOff)
        self.list_scroll.setVerticalScrollBarPolicy(Qt.ScrollBarAsNeeded)
        self.rows_widget = QWidget()
        self.rows_layout = QVBoxLayout(self.rows_widget)
        self.rows_layout.setContentsMargins(0, 0, 0, 0)
        self.rows_layout.setSpacing(1)
        self.rows_layout.setAlignment(Qt.AlignTop)
        self.list_scroll.setWidget(self.rows_widget)
        python_layout.addWidget(self.list_scroll, 1)
        self.main_tabs.addTab(self.python_page, "Python workloads")
        self.main_tabs.currentChanged.connect(self._main_tab_changed)
        layout.addWidget(self.main_tabs, 1)
        return page

    def _build_detail_page(self):
        page = QWidget()
        layout = QVBoxLayout(page)
        layout.setContentsMargins(0, 0, 0, 0)
        layout.setSpacing(5)
        self.back_detail = QPushButton("‹  Back to workloads")
        self.back_detail.clicked.connect(self.back_from_detail)
        layout.addWidget(self.back_detail)
        self.detail_scroll = QScrollArea()
        self.detail_scroll.setWidgetResizable(True)
        self.detail_scroll.setHorizontalScrollBarPolicy(Qt.ScrollBarAsNeeded)
        self.detail_scroll.setVerticalScrollBarPolicy(Qt.ScrollBarAsNeeded)
        self.detail_content = QWidget()
        self.detail_layout = QVBoxLayout(self.detail_content)
        self.detail_layout.setContentsMargins(2, 2, 2, 4)
        self.detail_layout.setSpacing(5)
        self.detail_scroll.setWidget(self.detail_content)
        layout.addWidget(self.detail_scroll, 1)
        return page

    def _build_history_page(self):
        page = QWidget()
        layout = QVBoxLayout(page)
        layout.setContentsMargins(0, 0, 0, 0)
        layout.setSpacing(5)
        self.back_history = QPushButton("‹  Back to workloads")
        self.back_history.clicked.connect(self.show_main)
        layout.addWidget(self.back_history)
        self.history_status = QLabel("History has not been loaded.")
        self.history_status.setObjectName("summary")
        layout.addWidget(self.history_status)
        self.history_disclosure = QLabel(
            "Local history only. Existing Python history continues as before. "
            "Universal application and background process sessions are saved only when enabled in Settings. "
            "Workspace labels may identify project names; full paths and redacted arguments "
            "require separate opt-in. Environment variables are never collected."
        )
        self.history_disclosure.setObjectName("path")
        self.history_disclosure.setWordWrap(True)
        layout.addWidget(self.history_disclosure)
        filters = QHBoxLayout()
        filters.setSpacing(5)
        self.history_category_filter = QComboBox()
        self.history_category_filter.addItem("All categories", "")
        for category in CATEGORIES:
            self.history_category_filter.addItem(category, category)
        self.history_category_filter.setToolTip("Filter history by process category")
        filters.addWidget(self.history_category_filter, 1)
        self.history_application_filter = QLineEdit()
        self.history_application_filter.setPlaceholderText(
            "Filter application or workspace"
        )
        self.history_application_filter.setClearButtonEnabled(True)
        filters.addWidget(self.history_application_filter, 2)
        self.history_time_filter = QComboBox()
        self.history_time_filter.addItem("Any time", 0)
        self.history_time_filter.addItem("Past 24 hours", 86400)
        self.history_time_filter.addItem("Past 7 days", 7 * 86400)
        self.history_time_filter.addItem("Past 30 days", 30 * 86400)
        self.history_time_filter.setToolTip("Filter by first observation time")
        filters.addWidget(self.history_time_filter, 1)
        layout.addLayout(filters)
        self.history_filter_timer = QTimer(self)
        self.history_filter_timer.setSingleShot(True)
        self.history_filter_timer.setInterval(300)
        self.history_filter_timer.timeout.connect(self._history_filters_changed)
        self.history_category_filter.currentIndexChanged.connect(
            self._history_filters_changed
        )
        self.history_time_filter.currentIndexChanged.connect(
            self._history_filters_changed
        )
        self.history_application_filter.textChanged.connect(
            lambda _text: self.history_filter_timer.start()
        )
        self.history_scroll = QScrollArea()
        self.history_scroll.setWidgetResizable(True)
        self.history_scroll.setHorizontalScrollBarPolicy(Qt.ScrollBarAlwaysOff)
        self.history_scroll.setVerticalScrollBarPolicy(Qt.ScrollBarAsNeeded)
        self.history_content = QWidget()
        self.history_layout = QVBoxLayout(self.history_content)
        self.history_layout.setContentsMargins(1, 1, 1, 1)
        self.history_layout.setSpacing(3)
        self.history_layout.setAlignment(Qt.AlignTop)
        self.history_scroll.setWidget(self.history_content)
        layout.addWidget(self.history_scroll, 1)
        self.history_more_button = QPushButton("Load more history")
        self.history_more_button.setVisible(False)
        self.history_more_button.clicked.connect(self.load_more_history)
        self.history_newer_button = QPushButton("Newer runs")
        self.history_newer_button.setVisible(False)
        self.history_newer_button.clicked.connect(self.load_newer_history)
        history_navigation = QHBoxLayout()
        history_navigation.addWidget(self.history_newer_button)
        history_navigation.addStretch(1)
        history_navigation.addWidget(self.history_more_button)
        layout.addLayout(history_navigation)
        return page

    def _worker_signal_slots(self):
        return (
            ("snapshot", self._receive_worker_snapshot),
            ("process_snapshot_ready", self._receive_worker_process_snapshot),
            ("history_page_ready", self._receive_worker_history_page),
            ("monitor_error", self._receive_worker_error),
            ("alert", self._receive_worker_alert),
        )

    def _connect_worker_signals(self, worker):
        for signal_name, slot in self._worker_signal_slots():
            getattr(worker, signal_name).connect(
                slot, Qt.ConnectionType.QueuedConnection
            )

    def _disconnect_worker_signals(self, worker):
        for signal_name, slot in self._worker_signal_slots():
            try:
                getattr(worker, signal_name).disconnect(slot)
            except (RuntimeError, TypeError):
                pass

    @Slot(object, object)
    def _receive_worker_snapshot(self, active, system):
        if self.sender() is self.worker:
            self.on_snapshot(active, system)

    @Slot(object)
    def _receive_worker_process_snapshot(self, snapshot):
        if self.sender() is self.worker:
            self.on_process_snapshot(snapshot)

    @Slot(object)
    def _receive_worker_history_page(self, page):
        if self.sender() is self.worker:
            self.on_history_page(page)

    @Slot(str)
    def _receive_worker_error(self, message):
        if self.sender() is self.worker:
            self.on_error(message)

    @Slot(str, str)
    def _receive_worker_alert(self, severity, message):
        if self.sender() is self.worker:
            self.alert_received.emit(severity, message)

    def attach_worker(self, worker: MonitorWorker):
        in_flight_history = None
        if self.history_loading:
            in_flight_history = (
                self.history_request_action,
                self.history_request_cursor,
            )
            self.history_generation += 1
            self.history_loading = False
            self.history_retry = in_flight_history

        self._disconnect_worker_signals(self.worker)
        self.worker = worker
        self.process_source = getattr(worker, "process_source", None)
        if self.process_source is None:
            self.process_source = PsutilProcessSource()
        self.latest_process_snapshot = None
        self.home_view.source_model.reset_sequence()
        if self._process_window is not None:
            self._process_window.source_model.reset_sequence()
        self._connect_worker_signals(worker)

        if in_flight_history is not None:
            action, cursor = in_flight_history
            self.history_retry = None
            self._request_history_page(cursor, action=action)

    def show_all_processes(self):
        if self._process_window is None:
            self._process_window = ProcessWindow(self)
        if self.latest_process_snapshot is not None:
            self._process_window.apply_snapshot(self.latest_process_snapshot)
        self._process_window.show()
        self._process_window.raise_()
        self._process_window.activateWindow()

    def on_process_snapshot(self, snapshot: ProcessSnapshot):
        if not self.home_view.apply_snapshot(snapshot):
            return
        self.latest_process_snapshot = snapshot
        self.activity_summary.setText(
            f"{len(snapshot.items)} processes observed · "
            f"{sum(bool(group.children) for group in self.home_view.source_model.categories)} categories active"
        )
        if self._process_window is not None:
            self._process_window.apply_snapshot(snapshot)

    def show_process_details(self, sample, application_identity):
        ProcessOriginDialog(
            sample,
            self,
            application_identity=application_identity,
        ).exec()

    def _main_tab_changed(self, index):
        if self.main_tabs.widget(index) == self.python_page:
            self._fill_rows()

    def _clear_layout(self, layout):
        while layout.count():
            item = layout.takeAt(0)
            widget = item.widget()
            if widget is not None:
                widget.deleteLater()

    def on_snapshot(self, active, system):
        self.active_rows = list(active)
        self.latest_system = dict(system)
        self.monitor_error = None
        self.status.setText("● PAUSED" if system.get("paused") else "● LIVE")
        self.status.setStyleSheet(
            f"color:{COLORS['WATCH'] if system.get('paused') else COLORS['accent']};"
        )
        count = int(system.get("python_count") or 0)
        cpu = fmt_value(system.get("python_cpu_pct"), "%", 0)
        ram = fmt_memory(system.get("python_rss_mb"))
        self.summary.setText(f"{count} running  •  Workload CPU {cpu}  •  RAM {ram}")
        self._update_tooltip(count, cpu, ram)
        if (
            self.stack.currentWidget() == self.main_page
            and self.main_tabs.currentWidget() == self.python_page
        ):
            self._fill_rows()

    def _update_tooltip(self, count, cpu, ram):
        if count:
            text = f"ProcOrbit\n{count} Python workloads running\nCPU {cpu} • RAM {ram}"
        else:
            text = "ProcOrbit\nNo Python workloads running"
        if hasattr(self, "tray"):
            self.tray.setToolTip(text)

    def _fill_rows(self):
        scroll_value = self.list_scroll.verticalScrollBar().value()
        self._clear_layout(self.rows_layout)
        if not self.active_rows:
            empty = QLabel(
                "No Python workloads running\nMonitoring is active · "
                + datetime.now().strftime("Last scan %H:%M:%S")
            )
            empty.setObjectName("summary")
            empty.setWordWrap(True)
            empty.setMinimumHeight(50)
            self.rows_layout.addWidget(empty)
        else:
            for row in self.active_rows:
                item = ProcessRow(row)
                item.clicked.connect(lambda checked=False, r=row: self.show_detail(r))
                self.rows_layout.addWidget(item)
        self.rows_layout.addStretch(1)
        QTimer.singleShot(
            0,
            lambda value=scroll_value: self.list_scroll.verticalScrollBar().setValue(value),
        )

    def _request_history_page(self, cursor, *, action="refresh"):
        self.history_loading = True
        self.history_status.setText("Loading history…")
        self.history_more_button.setEnabled(False)
        self.history_newer_button.setEnabled(False)
        self.history_more_button.setText("Loading…")
        if action == "refresh":
            age_seconds = int(self.history_time_filter.currentData() or 0)
            self.history_filter_since = (
                time.time() - age_seconds if age_seconds else None
            )
        accepted = self.worker.request_history_page(
            self.history_generation,
            cursor,
            self.HISTORY_PAGE_SIZE,
            category=self.history_category_filter.currentData() or None,
            application=self.history_application_filter.text().strip() or None,
            since=self.history_filter_since,
        )
        if accepted:
            self.history_request_action = action
            self.history_request_cursor = cursor
            return True

        self.history_loading = False
        self.history_retry = (action, cursor)
        self.history_status.setText("History request queue is busy. Try again.")
        self.history_more_button.setVisible(True)
        self.history_more_button.setEnabled(True)
        self.history_more_button.setText("Retry history")
        self.history_newer_button.setEnabled(bool(self.history_previous_cursors))
        return False

    def on_history_page(self, page):
        if page.get("generation") != self.history_generation:
            return
        self.history_loading = False
        if page.get("error"):
            self.history_retry = (
                self.history_request_action,
                self.history_request_cursor,
            )
            self.history_status.setText("Could not load history. Try again.")
            self.history_more_button.setVisible(True)
            self.history_more_button.setEnabled(True)
            self.history_more_button.setText("Retry history")
            self.history_newer_button.setEnabled(bool(self.history_previous_cursors))
            return

        self.history_retry = None
        action = self.history_request_action
        if action == "older":
            self.history_previous_cursors.append(self.history_page_cursor)
        elif action == "newer" and self.history_previous_cursors:
            self.history_previous_cursors.pop()
        elif action == "refresh":
            self.history_previous_cursors.clear()
        self.history_page_cursor = page.get("cursor")
        rows = list(page.get("rows") or [])
        self.history_rows = rows
        self._clear_layout(self.history_layout)
        for row in rows:
            item = HistoryRow(row)
            item.clicked.connect(lambda checked=False, r=row: self.show_history_detail(r))
            self.history_layout.addWidget(item)
        self.history_cursor = page.get("next_cursor")
        self.history_has_more = bool(page.get("has_more"))
        self.history_newer_button.setVisible(bool(self.history_previous_cursors))
        self.history_newer_button.setEnabled(bool(self.history_previous_cursors))
        self.history_more_button.setVisible(self.history_has_more)
        self.history_more_button.setEnabled(self.history_has_more)
        self.history_more_button.setText("Older runs")
        if not self.history_rows:
            self.history_status.setText(
                "No sessions match these filters. Enable universal history in Settings when needed."
            )
        else:
            status = f"Page {len(self.history_previous_cursors) + 1} · {len(self.history_rows)} sessions shown"
            if self.history_has_more:
                status += " · older runs are available"
            self.history_status.setText(status)
        QTimer.singleShot(
            0, lambda: self.history_scroll.verticalScrollBar().setValue(0)
        )

    def load_more_history(self):
        if self.history_loading:
            return
        if self.history_retry is not None:
            action, cursor = self.history_retry
            self._request_history_page(cursor, action=action)
            return
        if self.history_cursor is None:
            if not self.history_rows:
                self._request_history_page(None, action="refresh")
            return
        self._request_history_page(self.history_cursor, action="older")

    def load_newer_history(self):
        if self.history_loading:
            return
        if self.history_retry is not None:
            action, cursor = self.history_retry
            self._request_history_page(cursor, action=action)
            return
        if not self.history_previous_cursors:
            return
        self._request_history_page(
            self.history_previous_cursors[-1], action="newer"
        )

    def _add_detail_field(self, key, value):
        row = QFrame()
        row.setObjectName("processRow")
        layout = QVBoxLayout(row)
        layout.setContentsMargins(6, 4, 6, 4)
        layout.setSpacing(1)
        label = QLabel(str(key).upper())
        label.setObjectName("path")
        content = QLabel(str(value) if value not in (None, "") else "Unavailable")
        content.setWordWrap(True)
        content.setTextInteractionFlags(Qt.TextSelectableByMouse)
        content.setStyleSheet(f"color:{COLORS['text']}; font-size:10px;")
        layout.addWidget(label)
        layout.addWidget(content)
        self.detail_layout.addWidget(row)

    def show_detail(self, original_row):
        row = enrich_details(original_row, self.process_source)
        self.detail_return_page = self.main_page
        self.back_detail.setText("‹  Back to workloads")
        self._clear_layout(self.detail_layout)
        nested = int(row.get("child_count") or 0)
        workload_type = (
            f"Root workload · {nested} descendants"
            if row.get("root_workload_pid") == row.get("pid")
            else "Nested Python process"
        )
        fields = [
            ("Workload", row.get("script_label")),
            ("Project", row.get("project_path")),
            ("Script path", row.get("script_path")),
            ("Python module (-m)", row.get("module_name") or "Not invoked with -m"),
            ("Identity", f"PID {row.get('pid')} · PPID {row.get('ppid')} · {workload_type}"),
            ("Parent", self._parent_text(row.get("parent_process"))),
            ("Python executable", row.get("exe")),
            ("Virtual environment", row.get("virtualenv_path") or "Not detected"),
            ("Full command", row.get("cmdline")),
            ("Working directory", row.get("cwd")),
            ("Started", fmt_dt(row.get("started_at"))),
            ("Elapsed", fmt_duration(row.get("elapsed_s"))),
            ("Own CPU / RAM", f"{fmt_value(row.get('own_cpu_pct'), '%')} · {fmt_memory(row.get('own_rss_mb'))} ({fmt_value(row.get('own_mem_pct'), '%', 2)})"),
            ("Descendant CPU / RAM", f"{fmt_value(row.get('children_cpu_pct'), '%')} · {fmt_memory(row.get('children_rss_mb'))}"),
            ("Whole tree CPU / RAM", f"{fmt_value(row.get('tree_cpu_pct'), '%')} · {fmt_memory(row.get('tree_rss_mb'))}"),
            ("Threads", row.get("own_threads")),
            ("Own disk I/O", f"Read {fmt_value(row.get('own_read_mb_s'), ' MB/s', 2)} · Write {fmt_value(row.get('own_write_mb_s'), ' MB/s', 2)}"),
            ("Health", f"{row.get('health')} · {'; '.join(row.get('health_reasons') or []) or 'No current warning'}"),
            ("Resource availability", f"CPU unavailable for {row.get('tree_cpu_unknown', 0)} process(es); RAM unavailable for {row.get('tree_ram_unknown', 0)} process(es)"),
            ("Progress", self._progress(row)),
            ("Root confidence", row.get("root_confidence")),
        ]
        for key, value in fields:
            self._add_detail_field(key, value)

        tree_header = QLabel("PROCESS TREE")
        tree_header.setObjectName("processName")
        self.detail_layout.addWidget(tree_header)
        for node in row.get("process_tree", []):
            prefix = "  " * int(node.get("depth") or 0)
            connector = "└─ " if node.get("depth") else ""
            role = " · nested Python" if node.get("is_python") and node.get("depth") else ""
            elapsed = None
            if node.get("created_at") is not None and node.get("snapshot_at") is not None:
                elapsed = max(0.0, node["snapshot_at"] - node["created_at"])
            node_lines = [
                f"{prefix}{connector}{node.get('name')}  PID {node.get('pid')}"
                f" · PPID {node.get('ppid') if node.get('ppid') is not None else '—'}{role}",
                f"Started {fmt_dt(node.get('created_at'))} · Elapsed {fmt_duration(elapsed)}",
                f"Own {fmt_value(node.get('cpu_pct'), '%')} · {fmt_memory(node.get('rss_mb'))}"
                f" · {fmt_value(node.get('mem_pct'), '%', 2)} RAM",
                f"Subtree {fmt_value(node.get('subtree_cpu_pct'), '%')} · "
                f"{fmt_memory(node.get('subtree_rss_mb'))}",
                f"Threads {fmt_value(node.get('threads'), '', 0)} · "
                f"Read {fmt_value(node.get('read_mb_s'), ' MB/s', 2)} · "
                f"Write {fmt_value(node.get('write_mb_s'), ' MB/s', 2)}",
            ]
            if node.get("is_python"):
                node_lines.extend([
                    f"Workload {node.get('script_label') or 'Unavailable'} · "
                    f"Module {node.get('module_name') or '—'}",
                    f"Script {node.get('script_path') or 'Unavailable'}",
                    f"Project {node.get('project_path') or 'Unavailable'}",
                    f"Virtual environment {node.get('virtualenv_path') or 'Not detected'}",
                ])
            node_lines.extend([
                f"EXE {node.get('exe') or 'Unavailable'}",
                f"CMD {node.get('cmdline') or 'Unavailable'}",
                f"CWD {node.get('cwd') or 'Unavailable'}",
            ])
            node_text = "\n".join(node_lines)
            self._add_detail_field("  " * int(node.get("depth") or 0) + "Process", node_text)
        self.detail_layout.addStretch(1)
        self.stack.setCurrentWidget(self.detail_page)
        QTimer.singleShot(0, lambda: self.detail_scroll.verticalScrollBar().setValue(0))

    def show_history_detail(self, row: dict):
        self.detail_return_page = self.history_page
        self.back_detail.setText("‹  Back to history")
        self._clear_layout(self.detail_layout)
        if row.get("runtime_kind", "python") != "python":
            status = str(row.get("session_status") or "unavailable")
            if row.get("observation_state") == "open":
                status_text = (
                    "Running; monitoring is active."
                    if status == "running" else
                    "The process is present, but its latest observation is uncertain."
                    if status == "unavailable" else
                    "Monitoring is interrupted; process exit is unknown."
                )
                duration = max(
                    0.0,
                    float(row.get("last_seen_at") or 0.0)
                    - float(row.get("first_seen_at") or 0.0),
                )
                exit_text = "Not observed"
            elif status == "observed_exit":
                status_text = "A later complete inventory no longer contained this process; task outcome is unknown."
                duration = row.get("duration_s")
                exit_text = fmt_dt(row.get("observed_exit_at"))
            elif status == "monitoring_interrupted":
                status_text = "Monitoring stopped before process exit could be established."
                duration = None
                exit_text = "Unknown"
            else:
                status_text = "The observation ended without a reliable process-exit result."
                duration = None
                exit_text = "Unknown"
            safe_arguments = row.get("launch_arguments_safe") or "Unavailable or not saved"
            sample_count = int(row.get("sample_count") or 0)
            resource_summary = (
                "No resource samples have been recorded yet."
                if sample_count <= 0 else
                f"CPU average {fmt_value(row.get('avg_cpu_pct'), '%')} · "
                f"peak {fmt_value(row.get('max_cpu_pct'), '%')} · "
                f"RAM average {fmt_memory(row.get('avg_rss_mb'))} · "
                f"peak {fmt_memory(row.get('max_rss_mb'))} · "
                f"{sample_count} metric observations"
            )
            fields = [
                ("Runtime", str(row.get("runtime_kind") or "development")),
                ("Category", row.get("category") or "Unknown"),
                ("Process", row.get("process_name") or "Unavailable"),
                ("Identity", f"PID {row.get('pid')} · created {fmt_dt(row.get('created_at'))}"),
                ("Parent identity", f"PID {row.get('ppid') or 'Unavailable'} · created {fmt_dt(row.get('parent_created_at'))}"),
                ("First observed", fmt_dt(row.get("first_seen_at"))),
                ("Last observed", fmt_dt(row.get("last_seen_at"))),
                ("Observed duration", fmt_duration(duration)),
                ("Exit observation", exit_text),
                ("Session status", status_text),
                ("Attribution", row.get("attribution_status") or "unavailable"),
                ("Workspace label", row.get("workspace_label") or "Unavailable or ambiguous"),
                ("Workspace path", row.get("workspace_path") or "Not saved"),
                ("Executable path", row.get("exe") or "Not saved"),
                ("Safe launch arguments", safe_arguments),
                ("Resource summary", resource_summary),
                (
                    "Monitoring gaps",
                    f"{row.get('interruption_count') or 0} interruption(s) · "
                    f"{fmt_duration(row.get('monitoring_gap_s'))} known gap duration",
                ),
                ("Session note", row.get("end_reason") or "No end reason recorded"),
            ]
            for key, value in fields:
                self._add_detail_field(key, value)
            self.detail_layout.addStretch(1)
            self.stack.setCurrentWidget(self.detail_page)
            QTimer.singleShot(0, lambda: self.detail_scroll.verticalScrollBar().setValue(0))
            return
        health = row.get("run_health") or {}
        metrics = health.get("metrics") or {}
        score = health.get("score")
        health_text = (
            "Not enough data"
            if score is None else
            f"{score} / 100 · {health.get('grade') or 'Unrated'}"
        )
        components = health.get("components") or []
        known_weight = health.get("known_weight")
        confidence = health.get("confidence") or "LOW"
        exe = row.get("exe") or "Unavailable"
        virtualenv = virtualenv_for_executable(exe) or "Not detected"
        coverage = (
            "Complete"
            if metrics.get("sample_evidence_complete") is True else
            "Incomplete"
            if metrics.get("sample_evidence_complete") is False else
            "Unavailable"
        )
        sample_window = (
            f"{coverage}; first stored sample {fmt_duration(metrics.get('sample_start_gap_s'))} "
            f"after first observation; last stored sample {fmt_duration(metrics.get('sample_end_gap_s'))} "
            f"before root end; largest gap {fmt_duration(metrics.get('max_sample_gap_s'))}. "
            f"{metrics.get('sample_evidence_detail') or ''}"
        )
        root_end = (
            "Observed"
            if row.get("end_reason") == "process_ended" and row.get("ended_at") is not None
            else "Unknown"
        )
        fields = [
            ("Run health", health_text),
            ("Grade and confidence", f"{health.get('grade') or 'Unavailable'} · {confidence}"),
            (
                "Evidence coverage",
                f"{known_weight if known_weight is not None else 0} / 100 component-weight points available; "
                "the score is normalized across available components.",
            ),
            ("Sample coverage", sample_window),
            ("Started", fmt_dt(row.get("created_at"))),
            ("First observed", fmt_dt(row.get("first_seen_at"))),
            ("End time", fmt_dt(row.get("ended_at")) if row.get("ended_at") is not None else "Unknown; monitoring ended without observing root termination"),
            ("Duration", fmt_duration(row.get("duration_s"))),
            ("Workload", row.get("script_label") or row.get("process_name") or "Unavailable"),
            ("Executable", exe),
            ("Virtual environment", virtualenv),
            ("Command", row.get("cmdline") or "Unavailable"),
            ("Working directory / project", row.get("project_path") or row.get("cwd") or "Unavailable"),
            ("Script path", row.get("script_path") or "Unavailable"),
            ("Python module (-m)", row.get("module_name") or "Not invoked with -m / unavailable"),
            ("Identity", f"PID {row.get('pid')} · PPID {row.get('ppid') or 'Unavailable'}"),
            (
                "CPU",
                f"Tree average {fmt_value(metrics.get('tree_cpu_avg_pct', row.get('avg_cpu_pct')), '%')} · "
                f"peak {fmt_value(metrics.get('tree_cpu_peak_pct', row.get('max_cpu_pct')), '%')} of host capacity; "
                f"host average {fmt_value(metrics.get('host_cpu_avg_pct'), '%')} · "
                f"peak {fmt_value(metrics.get('host_cpu_peak_pct'), '%')}.",
            ),
            (
                "Memory",
                f"Tree average {fmt_memory(metrics.get('tree_ram_avg_mb', row.get('avg_rss_mb')))} · "
                f"peak {fmt_memory(metrics.get('tree_ram_peak_mb', row.get('max_rss_mb')))} "
                f"({fmt_value(metrics.get('tree_ram_peak_host_pct', row.get('peak_mem_pct')), '%', 2)} of host RAM); "
                f"host average {fmt_value(metrics.get('host_ram_avg_pct'), '%')} · "
                f"peak {fmt_value(metrics.get('host_ram_peak_pct'), '%')}.",
            ),
            (
                "Process tree",
                f"Root PID {row.get('pid')} · up to {metrics.get('peak_descendants_observed', 'unknown')} descendants observed.",
            ),
            (
                "End state",
                f"{root_end} root end · {row.get('tree_end_state') or 'unknown'} tree state. "
                f"{row.get('tree_end_detail') or 'Exit code is not collected.'}",
            ),
            (
                "Monitoring continuity",
                "ProcOrbit restarted while this workload was active; score confidence is capped at LOW."
                if metrics.get("monitor_interrupted") else
                "No ProcOrbit restart was recorded during this observation."
                if row.get("end_reason") == "process_ended" else
                "Monitoring ended before the root process end was confirmed.",
            ),
            (
                "Important limitation",
                "This score describes observed machine/resource conditions and process observation. "
                "It is not a speed benchmark or proof that the workload completed successfully.",
            ),
        ]
        for key, value in fields:
            self._add_detail_field(key, value)

        heading = QLabel("WHY THIS SCORE?")
        heading.setObjectName("processName")
        self.detail_layout.addWidget(heading)
        if components:
            for component in components:
                if component.get("available"):
                    score_line = f"{component.get('points')} / {component.get('weight')}"
                else:
                    score_line = f"UNKNOWN / {component.get('weight')}"
                self._add_detail_field(
                    component.get("name") or "Component",
                    f"{score_line}\n{component.get('explanation') or 'No explanation available.'}",
                )
        else:
            self._add_detail_field(
                "Assessment",
                "This legacy history entry has no stored host-pressure evidence or versioned score. "
                "No score has been backfilled from incomplete data.",
            )
        for explanation in health.get("explanations") or []:
            self._add_detail_field("Evidence note", explanation)
        self.detail_layout.addStretch(1)
        self.stack.setCurrentWidget(self.detail_page)
        QTimer.singleShot(0, lambda: self.detail_scroll.verticalScrollBar().setValue(0))

    def back_from_detail(self):
        if self.detail_return_page == self.history_page:
            self.stack.setCurrentWidget(self.history_page)
            return
        self.show_main()

    @staticmethod
    def _parent_text(parent):
        if not parent:
            return "Unavailable"
        return (
            f"{parent.get('name') or 'Unavailable'} · PID {parent.get('pid') or '—'}\n"
            f"EXE {parent.get('exe') or 'Unavailable'}\n"
            f"CMD {parent.get('cmdline') or 'Unavailable'}"
        )

    @staticmethod
    def _progress(row):
        if row.get("progress_pct") is None:
            return "OS cannot infer semantic progress; no heartbeat reported"
        parts = [f"{row['progress_pct']:.0f}%"]
        if row.get("progress_phase"):
            parts.append(str(row["progress_phase"]))
        if row.get("progress_message"):
            parts.append(str(row["progress_message"]))
        return " · ".join(parts)

    def show_history(self):
        self.stack.setCurrentWidget(self.history_page)
        self.history_generation += 1
        self.history_rows.clear()
        self.history_cursor = None
        self.history_page_cursor = None
        self.history_previous_cursors.clear()
        self.history_has_more = False
        self.history_loading = False
        self.history_retry = None
        self._clear_layout(self.history_layout)
        self.history_more_button.setVisible(False)
        self._request_history_page(None, action="refresh")

    def _history_filters_changed(self, *_args):
        if self.stack.currentWidget() == self.history_page:
            self.history_filter_timer.stop()
            self.show_history()

    def show_main(self):
        self.stack.setCurrentWidget(self.main_page)
        if self.main_tabs.currentWidget() == self.python_page:
            self._fill_rows()

    def on_error(self, message):
        self.monitor_error = str(message)
        self.status.setText("● ERROR")
        self.status.setStyleSheet(f"color:{COLORS['CRITICAL']};")
        self.status.setToolTip(str(message))

    def toggle_pause(self):
        self.paused = not self.paused
        self.worker.set_paused(self.paused)
        self.status.setText("● PAUSED" if self.paused else "● LIVE")
        self.status.setStyleSheet(
            f"color:{COLORS['WATCH'] if self.paused else COLORS['accent']};"
        )

    def _restore_geometry(self):
        screens = QGuiApplication.screens()
        screen = QGuiApplication.primaryScreen() or (screens[0] if screens else None)
        saved_rect = None
        saved = self.config.get("window_geometry")
        if isinstance(saved, dict):
            try:
                rect = QRect(
                    int(saved["x"]), int(saved["y"]),
                    int(saved["width"]), int(saved["height"]),
                )
                if rect.width() > 0 and rect.height() > 0:
                    best_screen = None
                    best_area = 0
                    for candidate in screens:
                        intersection = rect.intersected(candidate.availableGeometry())
                        area = max(0, intersection.width()) * max(0, intersection.height())
                        if area > best_area:
                            best_area = area
                            best_screen = candidate
                    if best_screen is not None:
                        screen = best_screen
                        saved_rect = rect
            except (KeyError, TypeError, ValueError):
                saved_rect = None

        if screen is None:
            self._geometry_initialized = True
            return
        area = screen.availableGeometry()
        min_width = min(340, max(1, area.width()))
        min_height = min(230, max(1, area.height()))
        self.setMinimumSize(min_width, min_height)
        if saved_rect is not None:
            width = max(min_width, min(saved_rect.width(), area.width()))
            height = max(min_height, min(saved_rect.height(), area.height()))
            x = max(area.left(), min(saved_rect.x(), area.right() - width + 1))
            y = max(area.top(), min(saved_rect.y(), area.bottom() - height + 1))
        else:
            width = min(max(min_width, 430), area.width())
            height = min(max(min_height, 340), area.height())
            x = max(area.left(), area.right() - width - 16)
            y = max(area.top(), area.bottom() - height - 16)
        self._restoring_geometry = True
        self.setGeometry(QRect(x, y, width, height))
        self._restoring_geometry = False
        self._geometry_initialized = True

    def _schedule_geometry_save(self):
        if (
            self._geometry_initialized
            and not self._restoring_geometry
            and not self.isMaximized()
            and not self.isMinimized()
        ):
            self._geometry_save_timer.start()

    def moveEvent(self, event):
        super().moveEvent(event)
        self._schedule_geometry_save()

    def resizeEvent(self, event):
        super().resizeEvent(event)
        self._schedule_geometry_save()

    def save_geometry(self):
        if not self._geometry_initialized:
            return
        rect = self.normalGeometry() if (self.isMaximized() or self.isMinimized()) else self.geometry()
        if rect.isEmpty():
            return
        self.config["window_geometry"] = {
            "x": rect.x(),
            "y": rect.y(),
            "width": rect.width(),
            "height": rect.height(),
        }
        try:
            save_config(self.config)
        except (OSError, TypeError, ValueError) as exc:
            self.monitor_error = f"Could not save window geometry: {exc}"

    def show_near_tray(self, preserve_page=False):
        if not preserve_page:
            self.show_main()
        if self.isMinimized():
            self.showNormal()
        else:
            self.show()
        self.raise_()
        self.activateWindow()
        self.worker.set_visible(True)

    def keyPressEvent(self, event):
        if event.key() == Qt.Key_Escape:
            self.hide()
            event.accept()
            return
        super().keyPressEvent(event)

    def hideEvent(self, event):
        self._geometry_save_timer.stop()
        self.save_geometry()
        self.worker.set_visible(False)
        super().hideEvent(event)

    def closeEvent(self, event):
        event.ignore()
        self.hide()


class PythonWatchApp:
    def __init__(
        self,
        instance_guard=None,
        *,
        show_initially=False,
        process_source_factory=PsutilProcessSource,
    ):
        self.guard = instance_guard
        self.process_source_factory = process_source_factory
        self.app = QApplication(sys.argv)
        self.app.setQuitOnLastWindowClosed(False)
        self.app.setApplicationName(APP_NAME)
        self.icon = app_icon()
        self.app.setWindowIcon(self.icon)
        self.config = load_config()
        self.worker = self._create_worker()
        self.window = MonitorWindow(self.worker, self.icon, self.config)
        self.window.settings_button.clicked.connect(self.show_settings)

        self.tray = QSystemTrayIcon(self.icon)
        self.tray.setToolTip("ProcOrbit\nStarting monitor…")
        self.window.tray = self.tray

        menu = QMenu()
        self._add_action(menu, "Show ProcOrbit", self.show_window)
        self._add_action(menu, "Hide ProcOrbit", self.window.hide)
        menu.addSeparator()
        self._add_action(menu, "History", self.show_history)
        self._add_action(menu, "Settings", self.show_settings)
        menu.addSeparator()
        self._add_action(menu, "Restart monitor", self.restart_monitor)
        self._add_action(menu, "Exit ProcOrbit", self.quit)
        self.tray.setContextMenu(menu)
        self.tray.activated.connect(self.on_tray_activated)
        self.window.alert_received.connect(self.on_alert)
        self.tray.show()

        self.show_request_timer = QTimer(self.app)
        self.show_request_timer.setInterval(1000)
        self.show_request_timer.timeout.connect(self.check_show_request)
        self.show_request_timer.start()

        self.worker.start()
        if show_initially or not bool(self.config.get("launch_hidden", True)):
            QTimer.singleShot(0, self.show_window)

    @staticmethod
    def _add_action(menu, title, callback):
        action = QAction(title)
        action.triggered.connect(callback)
        menu.addAction(action)

    def _create_worker(self):
        return MonitorWorker(process_source=self.process_source_factory())

    def check_show_request(self):
        if self.guard and self.guard.show_requested():
            self.show_window()

    def on_tray_activated(self, reason):
        if reason == QSystemTrayIcon.DoubleClick:
            self.show_window()

    def show_window(self):
        self.window.show_near_tray()

    def show_history(self):
        self.window.show_history()
        self.window.show_near_tray(preserve_page=True)

    def show_settings(self):
        dialog = SettingsDialog(self.config, self.window)
        if dialog.exec() == QDialog.Accepted:
            try:
                config, startup_enabled = dialog.values()
                save_config(config)
                set_startup_shortcut(startup_enabled)
                self.config = config
                self.window.config = config
                self.worker.cfg = config
            except Exception as exc:
                QMessageBox.warning(
                    self.window, "ProcOrbit Settings",
                    f"Could not save settings:\n{exc}",
                )

    def on_alert(self, severity, message):
        if not self.config.get("notifications_enabled", True):
            return
        icon = (
            QSystemTrayIcon.Critical
            if severity == "CRITICAL"
            else QSystemTrayIcon.Warning
        )
        self.tray.showMessage(
            f"ProcOrbit — {severity}", message, icon, 6000
        )

    def restart_monitor(self):
        was_visible = self.window.isVisible()
        old = self.worker
        old.stop()
        if not old.wait(6000):
            QMessageBox.warning(
                self.window, "ProcOrbit",
                "The monitor has not stopped yet; no second worker was started.",
            )
            return
        worker = self._create_worker()
        self.worker = worker
        self.window.attach_worker(worker)
        worker.start()
        if was_visible:
            self.window.worker.set_visible(True)

    def quit(self):
        self.show_request_timer.stop()
        self.window.save_geometry()
        self.worker.stop()
        if not self.worker.wait(6000):
            self.show_request_timer.start()
            QMessageBox.warning(
                self.window,
                "ProcOrbit",
                "The monitor has not stopped yet. ProcOrbit is still running.",
            )
            return
        self.tray.hide()
        self.app.quit()

    def run(self):
        return self.app.exec()
