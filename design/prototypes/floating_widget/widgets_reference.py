from __future__ import annotations

from PySide6.QtCore import QEasingCurve, QPropertyAnimation, QPoint, QRect, Qt
from PySide6.QtGui import QColor, QKeySequence, QPainter, QPen, QShortcut
from PySide6.QtWidgets import (
    QDialog,
    QFrame,
    QHBoxLayout,
    QLabel,
    QLineEdit,
    QPushButton,
    QVBoxLayout,
    QWidget,
)


WORKSPACES = [
    {
        "id": "procorbit",
        "name": "ProcOrbit",
        "folder": "C:/Workspaces/ProcOrbit",
        "process_count": 3,
        "runtime": "02h 14m",
        "processes": "python.exe  ·  node.exe",
        "launch": "Windows Terminal → python.exe",
        "source": "C:/Workspaces/ProcOrbit/app/main.py",
        "category": "DEVELOPMENT",
    },
    {
        "id": "starlight",
        "name": "Starlight API",
        "folder": "C:/Workspaces/Starlight",
        "process_count": 2,
        "runtime": "00h 38m",
        "processes": "python.exe  ·  uvicorn.exe",
        "launch": "VS Code task → uvicorn.exe",
        "source": "C:/Workspaces/Starlight/server.py",
        "category": "DEVELOPMENT",
    },
    {
        "id": "orbit-notes",
        "name": "Orbit Notes",
        "folder": "C:/Workspaces/OrbitNotes",
        "process_count": 1,
        "runtime": "00h 12m",
        "processes": "node.exe",
        "launch": "Windows Terminal → npm run dev",
        "source": "C:/Workspaces/OrbitNotes/package.json",
        "category": "JAVASCRIPT",
    },
]


class LineIcon(QWidget):
    """Small static painter paths shared in weight and scale with the QML icons."""

    def __init__(self, name: str, color: str = "#56DFA3", parent=None):
        super().__init__(parent)
        self.name = name
        self.color = QColor(color)
        self.setFixedSize(18, 18)
        self.setAttribute(Qt.WidgetAttribute.WA_TransparentForMouseEvents)

    def paintEvent(self, _event):
        p = QPainter(self)
        p.setRenderHint(QPainter.RenderHint.Antialiasing)
        p.setPen(QPen(self.color, 1.55, Qt.PenStyle.SolidLine, Qt.PenCapStyle.RoundCap, Qt.PenJoinStyle.RoundJoin))
        p.translate(1, 1)
        p.scale(16 / 24, 16 / 24)
        if self.name == "folder":
            p.drawLine(3, 7, 9, 7)
            p.drawLine(9, 7, 11, 9)
            p.drawLine(11, 9, 21, 9)
            p.drawLine(21, 9, 21, 19)
            p.drawLine(21, 19, 3, 19)
            p.drawLine(3, 19, 3, 7)
            p.drawLine(4, 11, 20, 11)
        elif self.name == "search":
            p.drawEllipse(3, 3, 13, 13)
            p.drawLine(15, 15, 21, 21)
        elif self.name == "clock":
            p.drawEllipse(3, 3, 18, 18)
            p.drawLine(12, 7, 12, 12)
            p.drawLine(12, 12, 16, 14)
        elif self.name == "activity":
            points = [QPoint(2, 13), QPoint(7, 13), QPoint(10, 6), QPoint(14, 18), QPoint(17, 10), QPoint(19, 13), QPoint(22, 13)]
            for start, end in zip(points, points[1:]):
                p.drawLine(start, end)
        elif self.name == "orbit":
            p.drawEllipse(4, 4, 16, 16)
            p.save()
            p.translate(12, 12)
            p.rotate(-28)
            p.drawEllipse(-10, -4, 20, 8)
            p.restore()
            p.setBrush(self.color)
            p.drawEllipse(10, 10, 4, 4)
        elif self.name == "arrow":
            p.drawLine(7, 17, 18, 6)
            p.drawLine(8, 6, 18, 6)
            p.drawLine(18, 6, 18, 16)
        elif self.name == "chevron":
            p.drawLine(6, 9, 12, 15)
            p.drawLine(12, 15, 18, 9)
        p.end()


class FloatingWidgetDialog(QDialog):
    """PySide6 Widgets reference for the same synthetic quick-widget concept."""

    def __init__(self, *, expanded: bool = False):
        super().__init__()
        self.expanded = bool(expanded)
        self.reduced_motion = False
        self.setObjectName("floatingWidgetDialog")
        self.setWindowTitle("ProcOrbit Floating Widget — Design Preview")
        self.setWindowFlags(
            Qt.WindowType.Tool
            | Qt.WindowType.FramelessWindowHint
            | Qt.WindowType.WindowStaysOnTopHint
        )
        self.setAttribute(Qt.WidgetAttribute.WA_TranslucentBackground)
        self.setAccessibleName("ProcOrbit floating widget design preview")
        self.setStyleSheet(
            "QDialog { background: transparent; color: #E9F0EB; font-family: 'Segoe UI'; }"
            "QFrame#surface { background: #111715; border: 1px solid #2A3932; border-radius: 22px; }"
            "QFrame#panel { background: #171F1B; border: 1px solid #27342D; border-radius: 12px; }"
            "QFrame#searchPanel { background: #171F1B; border: 1px solid #2A3831; border-radius: 11px; }"
            "QLabel { border: none; background: transparent; }"
            "QLineEdit { color: #ECF2EE; background: transparent; border: 1px solid transparent; border-radius: 8px; padding-left: 4px; selection-background-color: #27684A; font-size: 11px; }"
            "QLineEdit:focus { border-color: #4EAD7D; }"
            "QPushButton { color: #A6B4AC; background: transparent; border: 1px solid transparent; border-radius: 8px; padding: 4px 8px; }"
            "QPushButton:hover { color: #8EF0C0; background: #20352A; border-color: #3C7256; }"
            "QPushButton:focus { border: 1px solid #59BF88; }"
        )

        self._animation = QPropertyAnimation(self, b"geometry", self)
        self._animation.setDuration(220)
        self._animation.setEasingCurve(QEasingCurve.Type.OutCubic)

        outer = QVBoxLayout(self)
        outer.setContentsMargins(5, 5, 5, 5)
        self.surface = QFrame()
        self.surface.setObjectName("surface")
        outer.addWidget(self.surface)
        body = QVBoxLayout(self.surface)
        body.setContentsMargins(19, 17, 19, 16)
        body.setSpacing(0)

        header = QHBoxLayout()
        header.setSpacing(10)
        brand = QFrame()
        brand.setFixedSize(34, 34)
        brand.setStyleSheet("QFrame { background: #17271F; border: 1px solid #284A38; border-radius: 11px; }")
        brand_row = QHBoxLayout(brand)
        brand_row.setContentsMargins(0, 0, 0, 0)
        brand_row.addWidget(LineIcon("orbit", "#54E0A6"), alignment=Qt.AlignmentFlag.AlignCenter)
        header.addWidget(brand)
        title_col = QVBoxLayout()
        title_col.setSpacing(1)
        title = QLabel("ProcOrbit")
        title.setStyleSheet("color: #F1F5F2; font-size: 15px; font-weight: 600;")
        sub = QLabel("FLOATING QUICK WIDGET  ·  PREVIEW")
        sub.setStyleSheet("color: #82928A; font-size: 8px; letter-spacing: 1px;")
        title_col.addWidget(title)
        title_col.addWidget(sub)
        header.addLayout(title_col, 1)
        status = QLabel("●")
        status.setStyleSheet("color: #41D99A; font-size: 10px;")
        header.addWidget(status)
        self.expand_button = QPushButton("⌃" if expanded else "⌄")
        self.expand_button.setObjectName("expandButton")
        self.expand_button.setAccessibleName("Expand or collapse widget")
        self.expand_button.setFixedSize(34, 34)
        self.expand_button.clicked.connect(lambda: self.set_expanded(not self.expanded))
        header.addWidget(self.expand_button)
        body.addLayout(header)

        self.rule = QFrame()
        self.rule.setFrameShape(QFrame.Shape.HLine)
        self.rule.setStyleSheet("color: #27332D;")
        self.rule.setFixedHeight(1)
        self.rule.setContentsMargins(0, 14, 0, 12)
        body.addWidget(self.rule)

        self.compact = QFrame()
        compact_layout = QVBoxLayout(self.compact)
        compact_layout.setContentsMargins(0, 0, 0, 0)
        compact_layout.setSpacing(10)
        stats = QFrame()
        stats.setObjectName("panel")
        stats_layout = QHBoxLayout(stats)
        stats_layout.setContentsMargins(12, 9, 12, 9)
        stats_layout.setSpacing(10)
        self._add_stat(stats_layout, "RUNNING WORKSPACES", "3")
        self._add_stat(stats_layout, "PROCESSES", "6")
        self._add_stat(stats_layout, "LONGEST SESSION", "02h 14m", accent=True)
        compact_layout.addWidget(stats)
        folder_row = QHBoxLayout()
        folder_row.setSpacing(7)
        folder_row.addWidget(LineIcon("folder"))
        folder_path = QLabel("C:/Workspaces/ProcOrbit")
        folder_path.setStyleSheet("color: #B7C2BC; font-family: Consolas; font-size: 9px;")
        folder_row.addWidget(folder_path, 1)
        compact_count = QLabel("3 processes")
        compact_count.setStyleSheet("color: #82928A; font-size: 9px;")
        folder_row.addWidget(compact_count)
        synth = QLabel("SYNTHETIC")
        synth.setStyleSheet("color: #77BC99; font-size: 8px; letter-spacing: 1px;")
        folder_row.addWidget(synth)
        compact_layout.addLayout(folder_row)
        body.addWidget(self.compact)

        self.expanded_panel = QWidget()
        expanded_layout = QVBoxLayout(self.expanded_panel)
        expanded_layout.setContentsMargins(0, 0, 0, 0)
        expanded_layout.setSpacing(9)
        search_panel = QFrame()
        search_panel.setObjectName("searchPanel")
        search_panel.setFixedHeight(39)
        search_layout = QHBoxLayout(search_panel)
        search_layout.setContentsMargins(10, 2, 10, 2)
        search_layout.setSpacing(8)
        search_layout.addWidget(LineIcon("search", "#81958B"))
        self.search = QLineEdit()
        self.search.setObjectName("searchField")
        self.search.setAccessibleName("Search running workspaces")
        self.search.setPlaceholderText("Search workspaces, folders, or processes")
        self.search.textChanged.connect(self._filter)
        search_layout.addWidget(self.search, 1)
        expanded_layout.addWidget(search_panel)

        list_header = QHBoxLayout()
        list_title = QLabel("RUNNING WORKSPACES")
        list_title.setStyleSheet("color: #92A198; font-size: 9px; font-weight: 600; letter-spacing: 1px;")
        list_header.addWidget(list_title)
        list_header.addStretch(1)
        self.folder_count = QLabel("3 folders")
        self.folder_count.setStyleSheet("color: #718078; font-size: 9px;")
        list_header.addWidget(self.folder_count)
        expanded_layout.addLayout(list_header)

        self.group_cards: dict[str, tuple[QFrame, QLabel]] = {}
        for item in WORKSPACES:
            card, origin = self._make_card(item)
            self.group_cards[item["id"]] = (card, origin)
            expanded_layout.addWidget(card)
        self.empty_search = QLabel("No matching workspace\nTry a folder, process, or launch source.")
        self.empty_search.setAlignment(Qt.AlignmentFlag.AlignCenter)
        self.empty_search.setStyleSheet("color: #89978F; font-size: 11px; padding: 22px;")
        expanded_layout.addWidget(self.empty_search)

        activity = QFrame()
        activity.setObjectName("panel")
        activity.setFixedHeight(64)
        activity_row = QHBoxLayout(activity)
        activity_row.setContentsMargins(12, 8, 12, 8)
        activity_row.setSpacing(9)
        activity_row.addWidget(LineIcon("activity", "#62D9A2"))
        activity_col = QVBoxLayout()
        activity_col.setSpacing(2)
        activity_title = QLabel("RECENT ACTIVITY  ·  SYNTHETIC")
        activity_title.setStyleSheet("color: #84958B; font-size: 8px; letter-spacing: .6px;")
        activity_body = QLabel("Orbit Notes session ended  ·  18m ago")
        activity_body.setStyleSheet("color: #CFD8D2; font-size: 10px;")
        activity_col.addWidget(activity_title)
        activity_col.addWidget(activity_body)
        activity_row.addLayout(activity_col, 1)
        history = QLabel("HISTORY")
        history.setStyleSheet("color: #81D8A7; font-size: 8px; font-weight: 600;")
        activity_row.addWidget(history)
        expanded_layout.addWidget(activity)

        footer = QHBoxLayout()
        hint = QLabel("Ctrl+Shift+M  ·  Reduced motion")
        hint.setStyleSheet("color: #748179; font-size: 8px;")
        footer.addWidget(hint)
        footer.addStretch(1)
        self.motion_state = QLabel("MOTION ON")
        self.motion_state.setObjectName("motionState")
        self.motion_state.setStyleSheet("color: #77BD94; font-size: 8px; font-weight: 600; letter-spacing: .5px;")
        footer.addWidget(self.motion_state)
        expanded_layout.addLayout(footer)
        body.addWidget(self.expanded_panel)

        self.motion_shortcut = QShortcut(QKeySequence("Ctrl+Shift+M"), self)
        self.motion_shortcut.activated.connect(self.toggle_reduced_motion)
        self.escape_shortcut = QShortcut(QKeySequence(Qt.Key.Key_Escape), self)
        self.escape_shortcut.activated.connect(self._escape)
        self._filter("")
        self.set_expanded(self.expanded, animate=False)

    @staticmethod
    def _add_stat(layout, label: str, value: str, *, accent: bool = False):
        col = QVBoxLayout()
        col.setSpacing(2)
        caption = QLabel(label)
        caption.setStyleSheet("color: #87968E; font-size: 8px; letter-spacing: .6px;")
        number = QLabel(value)
        number.setStyleSheet(
            "color: #A6F0CB; font-family: Consolas; font-size: 12px;"
            if accent else "color: #EFF5F0; font-size: 18px; font-weight: 600;"
        )
        col.addWidget(caption)
        col.addWidget(number)
        layout.addLayout(col, 1)

    def _make_card(self, item: dict) -> tuple[QFrame, QLabel]:
        card = QFrame()
        card.setObjectName("panel")
        layout = QVBoxLayout(card)
        layout.setContentsMargins(11, 8, 10, 7)
        layout.setSpacing(3)
        top = QHBoxLayout()
        top.setSpacing(7)
        top.addWidget(LineIcon("folder"))
        name = QLabel(item["name"])
        name.setStyleSheet("color: #E9F0EB; font-size: 11px; font-weight: 600;")
        top.addWidget(name)
        category = QLabel(item["category"])
        category.setStyleSheet("color: #9DDCB9; background: #1E3026; border: 1px solid #2C4A37; border-radius: 5px; padding: 2px 5px; font-size: 8px;")
        top.addWidget(category)
        top.addStretch(1)
        count = QLabel(f"{item['process_count']} processes")
        count.setStyleSheet("color: #A8B5AD; font-size: 9px;")
        top.addWidget(count)
        inspect = QPushButton("↗")
        inspect.setObjectName("inspect_" + item["id"])
        inspect.setAccessibleName("Inspect origin for " + item["name"])
        inspect.setFixedSize(25, 25)
        inspect.clicked.connect(lambda _checked=False, key=item["id"]: self._toggle_origin(key))
        top.addWidget(inspect)
        layout.addLayout(top)
        path = QLabel(item["folder"])
        path.setObjectName("folder_" + item["id"])
        path.setStyleSheet("color: #829188; font-family: Consolas; font-size: 9px;")
        layout.addWidget(path)
        info = QHBoxLayout()
        processes = QLabel(item["processes"])
        processes.setStyleSheet("color: #B7C2BB; font-size: 9px;")
        info.addWidget(processes, 1)
        info.addWidget(LineIcon("clock", "#819087"))
        runtime = QLabel(item["runtime"])
        runtime.setStyleSheet("color: #C2D1C7; font-family: Consolas; font-size: 9px;")
        info.addWidget(runtime)
        layout.addLayout(info)
        origin = QLabel(f"ORIGIN · SYNTHETIC   {item['launch']}   ·   {item['source']}")
        origin.setObjectName("origin_" + item["id"])
        origin.setWordWrap(True)
        origin.setStyleSheet("color: #A8B5AD; background: #111815; border: 1px solid #28382F; border-radius: 7px; padding: 5px; font-family: Consolas; font-size: 8px;")
        origin.hide()
        layout.addWidget(origin)
        return card, origin

    def _toggle_origin(self, key: str):
        _card, origin = self.group_cards[key]
        origin.setVisible(not origin.isVisible())

    def _filter(self, query: str):
        needle = query.strip().casefold()
        visible = 0
        for item in WORKSPACES:
            card, _origin = self.group_cards[item["id"]]
            haystack = " ".join(str(value) for value in item.values()).casefold()
            matches = not needle or needle in haystack
            card.setVisible(matches)
            visible += int(matches)
        self.folder_count.setText(f"{visible} folders")
        self.empty_search.setVisible(visible == 0)

    def set_expanded(self, expanded: bool, *, animate: bool = True):
        expanded = bool(expanded)
        old_geometry = self.geometry()
        self.expanded = expanded
        self.expand_button.setText("⌃" if expanded else "⌄")
        self.compact.setVisible(not expanded)
        self.expanded_panel.setVisible(expanded)
        target_size = (548, 610) if expanded else (414, 196)
        self.setMinimumSize(0, 0)
        self.setMaximumSize(16777215, 16777215)
        target = QRect(old_geometry.x(), old_geometry.y(), *target_size)
        self._animation.stop()
        if animate and not self.reduced_motion and self.isVisible():
            self._animation.setStartValue(old_geometry)
            self._animation.setEndValue(target)
            self._animation.start()
        else:
            self.setGeometry(target)
        if expanded:
            self.search.setFocus(Qt.FocusReason.ShortcutFocusReason)

    def toggle_reduced_motion(self):
        self.reduced_motion = not self.reduced_motion
        self.motion_state.setText("MOTION OFF" if self.reduced_motion else "MOTION ON")

    def _escape(self):
        if self.search.text():
            self.search.clear()
        elif self.expanded:
            self.set_expanded(False)
        else:
            self.close()

    def keyPressEvent(self, event):
        if event.key() == Qt.Key.Key_Escape:
            self._escape()
            event.accept()
            return
        super().keyPressEvent(event)
