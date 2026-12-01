from __future__ import annotations

import argparse
import json
import os
import sys
import time
from pathlib import Path

from PySide6.QtCore import QTimer, QUrl, Qt
from PySide6.QtGui import QFontDatabase
from PySide6.QtWidgets import QApplication
from PySide6.QtQml import QQmlApplicationEngine

from widgets_reference import FloatingWidgetDialog


HERE = Path(__file__).resolve().parent


def _register_windows_preview_fonts():
    """Make the standard Windows UI fonts available to the offscreen QPA plugin."""
    windir = Path(os.environ.get("WINDIR", r"C:\Windows"))
    for filename in ("segoeui.ttf", "consola.ttf"):
        font_path = windir / "Fonts" / filename
        if font_path.is_file():
            QFontDatabase.addApplicationFont(str(font_path))


def _arguments():
    parser = argparse.ArgumentParser(
        description="ProcOrbit floating quick widget design prototype"
    )
    parser.add_argument("--backend", choices=("qml", "widgets"), default="qml")
    parser.add_argument("--expanded", action="store_true")
    parser.add_argument("--origin", choices=("procorbit", "starlight", "orbit-notes"))
    parser.add_argument("--capture", type=Path, help="Save one rendered window image and exit")
    parser.add_argument(
        "--profile-seconds",
        type=float,
        help="Render once, report READY, stay idle for this long, then exit",
    )
    return parser.parse_args()


def main() -> int:
    args = _arguments()
    started = time.perf_counter()
    app = QApplication([sys.argv[0]])
    app.setApplicationName("ProcOrbit Floating Widget Prototype")
    app.setStyle("Fusion")
    _register_windows_preview_fonts()

    engine = None
    if args.backend == "widgets":
        window = FloatingWidgetDialog(expanded=args.expanded)
        if args.origin:
            window._toggle_origin(args.origin)
    else:
        engine = QQmlApplicationEngine()
        component = HERE / "FloatingWidget.qml"
        engine.load(QUrl.fromLocalFile(str(component)))
        roots = engine.rootObjects()
        if not roots:
            print("QML component failed to load.", file=sys.stderr)
            return 2
        window = roots[0]
        window.setProperty("expanded", args.expanded)
        if args.origin:
            window.setProperty("originExpandedId", args.origin)
        if args.capture:
            window.setProperty("reducedMotion", False)

    window.show()
    app.processEvents()

    def shutdown():
        # Close Qt's top-level object while QApplication and the QML engine are
        # still alive. Queue the fallback quit for the next event-loop turn so
        # Qt can finish close/last-window notifications first.
        window.close()
        QTimer.singleShot(0, app.quit)

    def render() -> bool:
        if args.backend == "qml":
            screen = app.primaryScreen()
            frame = screen.grabWindow(window.winId()) if screen else None
        else:
            frame = window.grab()
        if frame is None or frame.isNull():
            return False
        if args.capture:
            target = args.capture.resolve()
            target.parent.mkdir(parents=True, exist_ok=True)
            if not frame.save(str(target), "PNG"):
                raise RuntimeError(f"Could not save rendered image: {target}")
            print(f"CAPTURE {target}", flush=True)
        return True

    if args.capture or args.profile_seconds is not None:
        # Grab forces the current offscreen renderer to produce a first frame.
        # It does not imply a native desktop paint or GPU measurement.
        QTimer.singleShot(360 if args.capture else 180, lambda: _after_render())

    def _after_render():
        rendered = render()
        if not rendered:
            print("Rendered frame was unavailable.", file=sys.stderr, flush=True)
            app.exit(3)
            return
        if args.capture:
            QTimer.singleShot(80, shutdown)
        elif args.profile_seconds is not None:
            ready = {
                "backend": args.backend,
                "startup_to_render_probe_ms": round((time.perf_counter() - started) * 1000, 2),
            }
            print("READY " + json.dumps(ready), flush=True)
            QTimer.singleShot(max(1, round(args.profile_seconds * 1000)), shutdown)

    if not args.capture and args.profile_seconds is None:
        # Interactive mode still uses the same real Qt event loop and QML/Widgets controls.
        pass
    return app.exec()


if __name__ == "__main__":
    raise SystemExit(main())
