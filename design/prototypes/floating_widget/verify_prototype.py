from __future__ import annotations

import json
import os
import queue
import statistics
import subprocess
import sys
import threading
import time
from pathlib import Path


HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[2]
PROTOTYPE = HERE / "prototype.py"
EVIDENCE = HERE / "evidence"

# Keep verification deterministic and independent of a native desktop session.
os.environ["QT_QPA_PLATFORM"] = "offscreen"
os.environ["QT_QUICK_BACKEND"] = "software"
os.environ["PYTHONDONTWRITEBYTECODE"] = "1"
os.environ["PYTHONIOENCODING"] = "utf-8"
sys.path.insert(0, str(HERE))

import psutil
from PySide6.QtCore import QPoint, QSize, Qt
from PySide6.QtQuick import QQuickItem
from PySide6.QtQml import QQmlApplicationEngine
from PySide6.QtTest import QTest
from PySide6.QtWidgets import QApplication, QPushButton

from prototype import _register_windows_preview_fonts
from widgets_reference import FloatingWidgetDialog


def check(condition: bool, message: str) -> None:
    if not condition:
        raise AssertionError(message)
    print(f"PASS {message}", flush=True)


def wait_for_animation(milliseconds: int = 300) -> None:
    # QTest.qWait pumps the actual Qt event loop while the transition runs.
    QTest.qWait(milliseconds)


def visual_item(window, name: str) -> QQuickItem | None:
    def descend(parent: QQuickItem) -> QQuickItem | None:
        for child in parent.childItems():
            if child.objectName() == name:
                return child
            found = descend(child)
            if found is not None:
                return found
        return None

    return descend(window.contentItem())


def click_qml_item(window, item: QQuickItem) -> None:
    center = QPoint(round(item.width() / 2), round(item.height() / 2))
    scene_point = item.mapToScene(center).toPoint()
    QTest.mouseClick(
        window,
        Qt.MouseButton.LeftButton,
        Qt.KeyboardModifier.NoModifier,
        scene_point,
    )


def save_frame(frame, filename: str, backend: str) -> None:
    target = EVIDENCE / filename
    target.parent.mkdir(parents=True, exist_ok=True)
    if frame is None or frame.isNull() or not frame.save(str(target), "PNG"):
        raise RuntimeError(f"{backend} did not produce a valid frame for {target}")
    print(f"CAPTURE {target} {target.stat().st_size} bytes", flush=True)


def capture_qml(app: QApplication, window, filename: str) -> None:
    screen = app.primaryScreen()
    save_frame(screen.grabWindow(window.winId()) if screen else None, filename, "QML")


def capture_widgets(window: FloatingWidgetDialog, filename: str) -> None:
    save_frame(window.grab(), filename, "Widgets")


def type_qml_text(window, value: str) -> None:
    for char in value:
        key = Qt.Key(ord(char.upper()))
        QTest.keyClick(window, key)


def verify_qml(app: QApplication) -> None:
    engine = QQmlApplicationEngine()
    engine.load(str(HERE / "FloatingWidget.qml"))
    roots = engine.rootObjects()
    check(bool(roots), "QML component loads")
    window = roots[0]
    window.show()
    app.processEvents()

    check(window.isVisible(), "QML compact window is visible to Qt")
    check(window.property("expanded") is False, "QML starts in compact state")
    wait_for_animation(60)  # Let static Canvas icons paint before grabbing the first frame.
    capture_qml(app, window, "floating-widget-compact.png")
    expand = window.findChild(QQuickItem, "expandButton")
    check(expand is not None, "QML expand control is discoverable")
    click_qml_item(window, expand)
    wait_for_animation()
    check(window.property("expanded") is True, "QML click expands the widget")
    search = window.findChild(QQuickItem, "searchField")
    check(search is not None and search.hasActiveFocus(), "QML expansion focuses search")
    QTest.keyClick(window, Qt.Key.Key_Tab, Qt.KeyboardModifier.ShiftModifier)
    app.processEvents()
    check(expand.hasActiveFocus(), "QML Shift+Tab reaches the expand control")
    QTest.keyClick(window, Qt.Key.Key_Tab)
    app.processEvents()
    check(search.hasActiveFocus(), "QML Tab returns focus to search")
    check((window.width(), window.height()) == (548, 610), "QML expansion reaches target geometry")
    wait_for_animation(40)
    capture_qml(app, window, "floating-widget-expanded.png")

    proc_button = visual_item(window, "inspect_procorbit")
    check(proc_button is not None and proc_button.isVisible(), "QML ProcOrbit origin control is rendered")
    click_qml_item(window, proc_button)
    wait_for_animation(220)
    check(window.property("originExpandedId") == "procorbit", "QML opens ProcOrbit origin details")
    capture_qml(app, window, "floating-widget-expanded-origin.png")

    click_qml_item(window, search)
    type_qml_text(window, "starlight")
    wait_for_animation(40)
    matches = window.property("filteredWorkspaces").toVariant()
    check(len(matches) == 1 and matches[0]["id"] == "starlight", "QML search filters by workspace")
    origin_button = visual_item(window, "inspect_starlight")
    check(origin_button is not None and origin_button.isVisible(), "filtered QML workspace is rendered")
    click_qml_item(window, origin_button)
    wait_for_animation(220)
    check(window.property("originExpandedId") == "starlight", "QML origin control opens the selected source")

    # Source paths are part of the origin model and should be searchable too.
    click_qml_item(window, search)
    QTest.keyClick(window, Qt.Key.Key_A, Qt.KeyboardModifier.ControlModifier)
    type_qml_text(window, "server.py")
    wait_for_animation(40)
    matches = window.property("filteredWorkspaces").toVariant()
    check(len(matches) == 1 and matches[0]["id"] == "starlight", "QML search finds a workspace by source path")

    # An unmatched query exercises the explicit empty state, then Escape clears it.
    click_qml_item(window, search)
    QTest.keyClick(window, Qt.Key.Key_A, Qt.KeyboardModifier.ControlModifier)
    type_qml_text(window, "no-such-workspace")
    wait_for_animation(40)
    check(len(window.property("filteredWorkspaces").toVariant()) == 0, "QML unmatched search returns no rows")
    empty_state = visual_item(window, "emptySearchState")
    check(empty_state is not None and empty_state.isVisible(), "QML empty state is visible")
    QTest.keyClick(window, Qt.Key.Key_Escape)
    wait_for_animation(40)
    check(search.property("text") == "" and len(window.property("filteredWorkspaces").toVariant()) == 3,
          "QML Escape clears search before closing")

    QTest.keyClick(window, Qt.Key.Key_M, Qt.KeyboardModifier.ControlModifier | Qt.KeyboardModifier.ShiftModifier)
    wait_for_animation(40)
    check(window.property("reducedMotion") is True, "QML reduced-motion shortcut toggles")
    QTest.keyClick(window, Qt.Key.Key_Escape)
    app.processEvents()
    check(window.property("expanded") is False and window.height() == 196,
          "QML Escape collapses immediately with reduced motion")
    QTest.keyClick(window, Qt.Key.Key_Escape)
    app.processEvents()
    check(not window.isVisible(), "QML Escape closes the compact preview")
    engine.deleteLater()
    app.processEvents()


def verify_widgets(app: QApplication) -> None:
    window = FloatingWidgetDialog(expanded=False)
    window.show()
    app.processEvents()
    check(window.isVisible(), "Widgets compact dialog is visible to Qt")
    check(not window.expanded, "Widgets starts in compact state")
    window.expand_button.click()
    wait_for_animation()
    check(window.expanded and window.size() == QSize(548, 610), "Widgets click expands to target geometry")
    check(window.search.hasFocus(), "Widgets expansion focuses search")
    QTest.keyClick(window.search, Qt.Key.Key_Tab, Qt.KeyboardModifier.ShiftModifier)
    check(window.expand_button.hasFocus(), "Widgets Shift+Tab reaches the expand control")
    QTest.keyClick(window.expand_button, Qt.Key.Key_Tab)
    check(window.search.hasFocus(), "Widgets Tab returns focus to search")

    QTest.keyClicks(window.search, "starlight")
    wait_for_animation(40)
    check(window.group_cards["starlight"][0].isVisible(), "Widgets search keeps the matching workspace")
    check(not window.group_cards["procorbit"][0].isVisible(), "Widgets search hides non-matching workspaces")
    inspect = window.findChild(QPushButton, "inspect_starlight")
    check(inspect is not None and inspect.accessibleName() == "Inspect origin for Starlight API",
          "Widgets origin control exposes an accessible name")
    inspect.click()
    check(window.group_cards["starlight"][1].isVisible(), "Widgets origin control reveals synthetic source")

    QTest.mouseClick(window.search, Qt.MouseButton.LeftButton, pos=QPoint(60, 15))
    window.search.selectAll()
    QTest.keyClicks(window.search, "server.py")
    wait_for_animation(40)
    check(window.group_cards["starlight"][0].isVisible(), "Widgets search finds a workspace by source path")
    window.search.selectAll()
    QTest.keyClicks(window.search, "no-such-workspace")
    wait_for_animation(40)
    check(window.empty_search.isVisible(), "Widgets unmatched search shows empty state")
    QTest.keyClick(window.search, Qt.Key.Key_Escape)
    wait_for_animation(40)
    check(window.search.text() == "" and window.folder_count.text() == "3 folders",
          "Widgets Escape clears search and restores all workspaces")

    # Return to the all-workspace presentation and capture this live QWidget.
    window._toggle_origin("starlight")
    window._toggle_origin("procorbit")
    app.processEvents()
    wait_for_animation(40)
    capture_widgets(window, "floating-widget-widgets-reference.png")
    check((window.width(), window.height()) == (548, 610), "Widgets reference capture keeps the shared geometry")

    QTest.keyClick(window.search, Qt.Key.Key_M,
                   Qt.KeyboardModifier.ControlModifier | Qt.KeyboardModifier.ShiftModifier)
    check(window.reduced_motion and window.motion_state.text() == "MOTION OFF",
          "Widgets reduced-motion shortcut toggles")
    QTest.keyClick(window.search, Qt.Key.Key_Escape)
    app.processEvents()
    check(not window.expanded and window.height() == 196,
          "Widgets Escape collapses immediately with reduced motion")
    QTest.keyClick(window, Qt.Key.Key_Escape)
    app.processEvents()
    check(not window.isVisible(), "Widgets Escape closes the compact preview")


def child_environment() -> dict[str, str]:
    env = os.environ.copy()
    env["QT_QPA_PLATFORM"] = "offscreen"
    env["QT_QUICK_BACKEND"] = "software"
    env["PYTHONDONTWRITEBYTECODE"] = "1"
    env["PYTHONIOENCODING"] = "utf-8"
    return env


def stop_created_process_tree(root_pid: int) -> None:
    """Stop only a profile launcher and descendants created by this script."""
    try:
        root = psutil.Process(root_pid)
        descendants = root.children(recursive=True)
    except psutil.NoSuchProcess:
        return
    created = [*reversed(descendants), root]
    for process in created:
        try:
            process.terminate()
        except (psutil.NoSuchProcess, psutil.AccessDenied):
            pass
    _gone, alive = psutil.wait_procs(created, timeout=1)
    for process in alive:
        try:
            process.kill()
        except (psutil.NoSuchProcess, psutil.AccessDenied):
            pass
    psutil.wait_procs(alive, timeout=1)


def profile_once(backend: str, idle_seconds: float = 3.5) -> dict[str, float | str]:
    command = [
        sys.executable,
        "-B",
        str(PROTOTYPE),
        "--backend",
        backend,
        "--profile-seconds",
        str(idle_seconds),
    ]
    started = time.perf_counter()
    child = subprocess.Popen(
        command,
        cwd=ROOT,
        env=child_environment(),
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
        encoding="utf-8",
        errors="replace",
        bufsize=1,
    )
    lines: queue.Queue[str | None] = queue.Queue()

    def read_output() -> None:
        assert child.stdout is not None
        for line in child.stdout:
            lines.put(line.rstrip())
        lines.put(None)

    reader = threading.Thread(target=read_output, daemon=True)
    reader.start()
    output: list[str] = []
    ready: dict[str, float] | None = None
    deadline = started + 30
    while time.perf_counter() < deadline:
        try:
            line = lines.get(timeout=0.1)
        except queue.Empty:
            if child.poll() is not None:
                break
            continue
        if line is None:
            break
        output.append(line)
        if line.startswith("READY "):
            ready = json.loads(line[6:])
            break
    if ready is None:
        stop_created_process_tree(child.pid)
        try:
            child.wait(timeout=3)
        except subprocess.TimeoutExpired:
            pass
        raise RuntimeError(f"{backend} profile did not reach READY: {output}")

    ready_wall_ms = (time.perf_counter() - started) * 1000
    launcher = psutil.Process(child.pid)

    def runtime_process() -> psutil.Process:
        # Windows venv python.exe is a small redirector. Popen's PID measures
        # that 5 MiB launcher, while the base interpreter that owns Qt is its
        # child. Select the process actually running this prototype.
        descendants = launcher.children(recursive=True)
        for candidate in descendants:
            try:
                command_line = " ".join(candidate.cmdline()).casefold()
                if str(PROTOTYPE).casefold() in command_line:
                    return candidate
            except (psutil.NoSuchProcess, psutil.AccessDenied):
                continue
        raise RuntimeError(f"Could not locate the Qt runtime child for {backend}: {output}")

    application = runtime_process()
    rss_values: list[int] = []
    app_rss_values: list[int] = []
    cpu_values: list[float] = []
    profile_deadline = time.perf_counter() + idle_seconds + 10
    try:
        launcher.cpu_percent(None)
        application.cpu_percent(None)
        while child.poll() is None:
            if time.perf_counter() >= profile_deadline:
                raise TimeoutError(f"{backend} profile exceeded its bounded runtime")
            time.sleep(0.1)
            try:
                app_rss = application.memory_info().rss
                launcher_rss = launcher.memory_info().rss
                app_rss_values.append(app_rss)
                rss_values.append(app_rss + launcher_rss)
                cpu_values.append(application.cpu_percent(None) + launcher.cpu_percent(None))
            except (psutil.NoSuchProcess, psutil.AccessDenied):
                break
        child.wait(timeout=4)
    finally:
        if child.poll() is None:
            stop_created_process_tree(child.pid)
            try:
                child.wait(timeout=3)
            except subprocess.TimeoutExpired:
                pass
    if child.returncode != 0:
        raise RuntimeError(f"{backend} profile exit={child.returncode}: {output}")
    return {
        "backend": backend,
        "ready_wall_ms": round(ready_wall_ms, 2),
        "render_probe_ms": float(ready["startup_to_render_probe_ms"]),
        "rss_ready_mib": round((rss_values[0] if rss_values else 0) / 1048576, 2),
        "rss_peak_mib": round((max(rss_values) if rss_values else 0) / 1048576, 2),
        "qt_process_rss_mib": round((app_rss_values[0] if app_rss_values else 0) / 1048576, 2),
        "idle_cpu_single_core_percent": round(statistics.fmean(cpu_values), 2) if cpu_values else 0.0,
    }


def summarize_profiles(samples: list[dict[str, float | str]]) -> dict[str, dict[str, float]]:
    summary: dict[str, dict[str, float]] = {}
    for backend in ("qml", "widgets"):
        group = [item for item in samples if item["backend"] == backend]
        summary[backend] = {
            key: round(statistics.median(float(item[key]) for item in group), 2)
            for key in (
                "ready_wall_ms",
                "render_probe_ms",
                "rss_ready_mib",
                "rss_peak_mib",
                "qt_process_rss_mib",
                "idle_cpu_single_core_percent",
            )
        }
    return summary


def main() -> int:
    app = QApplication([sys.argv[0]])
    app.setApplicationName("ProcOrbit Floating Widget Verification")
    app.setStyle("Fusion")
    _register_windows_preview_fonts()

    verify_qml(app)
    verify_widgets(app)

    samples: list[dict[str, float | str]] = []
    for backend in ("qml", "widgets", "widgets", "qml", "qml", "widgets"):
        sample = profile_once(backend)
        samples.append(sample)
        print("PROFILE " + json.dumps(sample, sort_keys=True), flush=True)
    summary = summarize_profiles(samples)
    print("PROFILE_MEDIAN " + json.dumps(summary, sort_keys=True), flush=True)
    print(f"RESULT qt_interactions=passed profiles_per_backend=3 renderer=software_offscreen", flush=True)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
