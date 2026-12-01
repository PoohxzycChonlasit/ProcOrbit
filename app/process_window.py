from __future__ import annotations

from PySide6.QtCore import Qt
from PySide6.QtWidgets import (
    QComboBox,
    QDialog,
    QHBoxLayout,
    QLabel,
    QLineEdit,
    QPushButton,
    QTableView,
    QVBoxLayout,
    QHeaderView,
)

from process_classifier import CATEGORIES
from process_inventory import ProcessSnapshot
from process_model import ProcessFilterProxyModel, ProcessTableModel
from process_origin_dialog import ProcessOriginDialog


class ProcessWindow(QDialog):
    """A read-only, in-memory view of all visible local processes."""

    def __init__(self, parent=None):
        super().__init__(parent)
        self.setWindowTitle("ProcOrbit — All processes")
        self.setMinimumSize(900, 500)
        self.resize(1120, 680)

        self.source_model = ProcessTableModel(self)
        self.proxy_model = ProcessFilterProxyModel(self)
        self.proxy_model.setSourceModel(self.source_model)

        root = QVBoxLayout(self)
        controls = QHBoxLayout()
        self.search = QLineEdit()
        self.search.setPlaceholderText(
            "Search process, PID, category, parent, executable, or workspace"
        )
        self.category = QComboBox()
        self.category.addItems(["All categories", *CATEGORIES])
        self.inspect_origin_button = QPushButton("Inspect origin")
        self.inspect_origin_button.setEnabled(False)
        controls.addWidget(self.search, 1)
        controls.addWidget(self.category)
        controls.addWidget(self.inspect_origin_button)
        root.addLayout(controls)

        self.table = QTableView()
        self.table.setModel(self.proxy_model)
        self.table.setSortingEnabled(True)
        self.table.setAlternatingRowColors(True)
        self.table.setSelectionBehavior(QTableView.SelectionBehavior.SelectRows)
        self.table.setSelectionMode(QTableView.SelectionMode.SingleSelection)
        self.table.setWordWrap(False)
        self.table.verticalHeader().setVisible(False)
        header = self.table.horizontalHeader()
        # Keep content-based sizing work bounded as the process list grows.
        header.setResizeContentsPrecision(100)
        header.setSectionResizeMode(QHeaderView.ResizeMode.ResizeToContents)
        header.setSectionResizeMode(0, QHeaderView.ResizeMode.Stretch)
        header.setSectionResizeMode(7, QHeaderView.ResizeMode.Stretch)
        header.setSectionResizeMode(8, QHeaderView.ResizeMode.Stretch)
        root.addWidget(self.table, 1)

        self.status = QLabel("Waiting for first process snapshot…")
        self.status.setTextInteractionFlags(Qt.TextInteractionFlag.TextSelectableByMouse)
        root.addWidget(self.status)

        self.search.textChanged.connect(self.proxy_model.set_search_text)
        self.category.currentTextChanged.connect(self.proxy_model.set_category)
        self.inspect_origin_button.clicked.connect(self._inspect_selected_origin)
        self.table.selectionModel().currentChanged.connect(
            self._selection_changed
        )
        self.table.doubleClicked.connect(self._inspect_selected_origin)
        self.table.sortByColumn(1, Qt.SortOrder.AscendingOrder)

    def _selected_sample(self):
        index = self.table.currentIndex()
        if not index.isValid():
            return None
        source_index = self.proxy_model.mapToSource(index)
        return self.source_model.sample_at(source_index.row())

    def _selection_changed(self, *_args) -> None:
        sample = self._selected_sample()
        self.inspect_origin_button.setEnabled(
            sample is not None and sample.origin is not None
        )

    def _inspect_selected_origin(self, *_args) -> None:
        sample = self._selected_sample()
        if sample is None or sample.origin is None:
            return
        ProcessOriginDialog(sample, self).exec()

    def apply_snapshot(self, snapshot: ProcessSnapshot) -> None:
        if not self.source_model.apply_snapshot(snapshot):
            return
        shown = self.source_model.rowCount()
        denied = snapshot.permission_denied + snapshot.origin_permission_denied
        if snapshot.complete:
            completeness = "complete enumeration"
        else:
            completeness = "partial scan; unseen rows retained"
        suffix = f" · {denied} restricted field reads" if denied else ""
        self.status.setText(
            f"{shown} observed processes · {completeness}{suffix} · "
            "snapshots stay in memory"
        )
