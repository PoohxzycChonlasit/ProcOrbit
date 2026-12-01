from __future__ import annotations

from dataclasses import dataclass, field
from datetime import datetime

from PySide6.QtCore import (
    QAbstractItemModel,
    QModelIndex,
    QSortFilterProxyModel,
    Qt,
    Signal,
)
from PySide6.QtGui import QColor, QIcon, QPainter, QPixmap
from PySide6.QtWidgets import (
    QComboBox,
    QHBoxLayout,
    QHeaderView,
    QLabel,
    QLineEdit,
    QPushButton,
    QTreeView,
    QVBoxLayout,
    QWidget,
)

from activity_categories import ACTIVITY_CATEGORIES, category_explanation, map_activity_category
from application_identity import ApplicationIdentity, ApplicationIdentityResolver
from process_inventory import ProcessSample, ProcessSnapshot


HEADERS = (
    "Application", "PID", "Workspace / origin", "Started",
    "Uptime", "CPU", "RAM", "Status",
)
_PROCESS_ROLE = Qt.ItemDataRole.UserRole + 1


def _duration(seconds: float | None) -> str:
    if seconds is None:
        return "—"
    total = max(0, int(seconds))
    days, remainder = divmod(total, 86400)
    hours, remainder = divmod(remainder, 3600)
    minutes, seconds = divmod(remainder, 60)
    if days:
        return f"{days}d {hours:02d}h"
    if hours:
        return f"{hours}h {minutes:02d}m"
    if minutes:
        return f"{minutes}m {seconds:02d}s"
    return f"{seconds}s"


def _started_at(timestamp: float | None) -> str:
    if timestamp is None:
        return "Unavailable"
    try:
        return datetime.fromtimestamp(timestamp).strftime("%Y-%m-%d %H:%M:%S")
    except (OverflowError, OSError, ValueError):
        return "Unavailable"


@dataclass
class _ProcessNode:
    sample: ProcessSample
    category: str
    parent: "_CategoryNode"
    identity: ApplicationIdentity
    icon: QIcon = field(default_factory=QIcon)
    observation_status: str = "Observed in latest snapshot"


@dataclass
class _CategoryNode:
    name: str
    children: list[_ProcessNode] = field(default_factory=list)


class ProcessCategoryModel(QAbstractItemModel):
    """Incremental process tree with stable category roots and PID+time rows."""

    def __init__(self, identity_resolver: ApplicationIdentityResolver, parent=None):
        super().__init__(parent)
        self.identity_resolver = identity_resolver
        self.categories = [_CategoryNode(name) for name in ACTIVITY_CATEGORIES]
        self._category_by_name = {node.name: node for node in self.categories}
        self._nodes: dict[object, _ProcessNode] = {}
        self._sequence = 0
        self._category_icons = {
            name: self._make_category_icon(glyph)
            for name, glyph in zip(
                ACTIVITY_CATEGORIES,
                ("DV", "WB", "AI", "GM", "CR", "CO", "UT", "BG", "OS", "?"),
            )
        }
        self.identity_resolver.resolved.connect(self._assets_resolved)

    def reset_sequence(self) -> None:
        """Allow a replacement inventory source to restart at sequence one."""
        self._sequence = 0

    @staticmethod
    def _make_category_icon(glyph: str) -> QIcon:
        pixmap = QPixmap(20, 20)
        pixmap.fill(Qt.GlobalColor.transparent)
        painter = QPainter(pixmap)
        painter.setRenderHint(QPainter.RenderHint.Antialiasing)
        painter.setPen(Qt.PenStyle.NoPen)
        painter.setBrush(QColor("#174631"))
        painter.drawRoundedRect(1, 1, 18, 18, 5, 5)
        painter.setPen(QColor("#b8f5d2"))
        font = painter.font()
        font.setBold(True)
        font.setPixelSize(8)
        painter.setFont(font)
        painter.drawText(pixmap.rect(), Qt.AlignmentFlag.AlignCenter, glyph)
        painter.end()
        return QIcon(pixmap)

    @staticmethod
    def _observation_quality(node: _ProcessNode) -> str:
        sample = node.sample
        parts = [
            "PID + creation-time identity"
            if sample.identity.verified else
            "PID-only identity; reuse cannot be verified"
        ]
        if node.observation_status.startswith("Retained"):
            parts.append("not refreshed by the latest partial scan")
        if sample.executable_status:
            parts.append(f"executable: {sample.executable_status}")
        elif not sample.executable:
            parts.append("executable path unavailable")
        if sample.cpu_status:
            parts.append(f"CPU: {sample.cpu_status}")
        if sample.memory_status:
            parts.append(f"memory: {sample.memory_status}")
        return " · ".join(parts)

    def rowCount(self, parent=QModelIndex()):
        if not parent.isValid():
            return len(self.categories)
        node = parent.internalPointer()
        if isinstance(node, _CategoryNode) and parent.column() == 0:
            return len(node.children)
        return 0

    def columnCount(self, parent=QModelIndex()):
        return 0 if parent.isValid() and parent.column() != 0 else len(HEADERS)

    def index(self, row, column, parent=QModelIndex()):
        if row < 0 or column < 0 or column >= len(HEADERS):
            return QModelIndex()
        if not parent.isValid():
            if row >= len(self.categories):
                return QModelIndex()
            return self.createIndex(row, column, self.categories[row])
        parent_node = parent.internalPointer()
        if not isinstance(parent_node, _CategoryNode) or parent.column() != 0:
            return QModelIndex()
        if row >= len(parent_node.children):
            return QModelIndex()
        return self.createIndex(row, column, parent_node.children[row])

    def parent(self, child):
        if not child.isValid():
            return QModelIndex()
        node = child.internalPointer()
        if isinstance(node, _ProcessNode):
            category = node.parent
            row = self.categories.index(category)
            return self.createIndex(row, 0, category)
        return QModelIndex()

    def headerData(self, section, orientation, role=Qt.ItemDataRole.DisplayRole):
        if role == Qt.ItemDataRole.DisplayRole and orientation == Qt.Orientation.Horizontal:
            return HEADERS[section] if 0 <= section < len(HEADERS) else None
        return None

    def node_at(self, index):
        return index.internalPointer() if index.isValid() else None

    def sample_at(self, index) -> ProcessSample | None:
        node = self.node_at(index)
        return node.sample if isinstance(node, _ProcessNode) else None

    def identity_at(self, index) -> ApplicationIdentity | None:
        node = self.node_at(index)
        return node.identity if isinstance(node, _ProcessNode) else None

    @staticmethod
    def _origin_text(sample: ProcessSample) -> str:
        origin = sample.origin
        if origin is None:
            return "Unavailable"
        workspace = origin.workspace
        if workspace.path:
            return workspace.path
        if workspace.state == "ambiguous":
            return "Ambiguous origin"
        if workspace.state == "pending":
            return "Inspecting origin…"
        if workspace.state == "unavailable":
            return "Unavailable"
        return workspace.state.title()

    def _fallback_identity(self, sample: ProcessSample) -> ApplicationIdentity:
        return self.identity_resolver.request(sample.executable, sample.name)

    def data(self, index, role=Qt.ItemDataRole.DisplayRole):
        if not index.isValid():
            return None
        node = index.internalPointer()
        column = index.column()
        if isinstance(node, _CategoryNode):
            if role == Qt.ItemDataRole.DisplayRole and column == 0:
                return f"{node.name}  ·  {len(node.children)}"
            if role == Qt.ItemDataRole.DecorationRole and column == 0:
                return self._category_icons.get(node.name)
            if role == Qt.ItemDataRole.ToolTipRole and column == 0:
                return f"{node.name}: {len(node.children)} observed process(es)."
            return None
        if not isinstance(node, _ProcessNode):
            return None
        sample = node.sample
        if role == _PROCESS_ROLE:
            return sample
        if role == Qt.ItemDataRole.DecorationRole and column == 0:
            return node.icon if not node.icon.isNull() else self._category_icons.get(node.category)
        if role == Qt.ItemDataRole.DisplayRole:
            if column == 0:
                return node.identity.display_name or sample.name or "Unknown application"
            if column == 1:
                return str(sample.identity.pid)
            if column == 2:
                return self._origin_text(sample)
            if column == 3:
                return _started_at(sample.identity.created_at)
            if column == 4:
                return _duration(sample.uptime_sec)
            if column == 5:
                return "—" if sample.cpu_pct is None else f"{sample.cpu_pct:.1f}%"
            if column == 6:
                return "—" if sample.memory_mb is None else f"{sample.memory_mb:.1f} MB"
            if column == 7:
                return node.observation_status
        if role == Qt.ItemDataRole.ToolTipRole:
            if column == 0:
                return (
                    f"Process name: {sample.name or 'Unavailable'}\n"
                    f"Executable: {sample.executable or 'Unavailable'} "
                    f"({sample.executable_status or 'observed or unavailable'})\n"
                    f"Parent: {sample.parent_name or 'Unavailable'} · "
                    f"PID {sample.parent_pid or 'Unavailable'}\n"
                    f"File description: {node.identity.file_description or 'Unavailable'}\n"
                    f"Publisher: {node.identity.publisher or 'Unavailable'} "
                    f"({node.identity.publisher_status})\n"
                    f"Signature: {node.identity.signature_status}\n"
                    f"Association: {node.identity.application_association} "
                    f"({node.identity.association_status})\n"
                    f"Category: {node.category} · "
                    f"{category_explanation(sample, node.category, node.identity.file_description)}"
                )
            if column == 1:
                return (
                    f"PID {sample.identity.pid} · "
                    + (
                        f"created {_started_at(sample.identity.created_at)}"
                        if sample.identity.verified
                        else "creation time unavailable; PID reuse is uncertain"
                    )
                )
            if column == 2 and sample.origin is not None:
                workspace = sample.origin.workspace
                return (
                    f"{workspace.reason}\n"
                    f"Parent identity: {sample.origin.parent_status}\n"
                    f"Working directory: {sample.origin.working_directory_status or 'Observed'}\n"
                    + "\n".join(workspace.evidence)
                )
            if column == 5 and sample.cpu_status:
                return sample.cpu_status
            if column == 6 and sample.memory_status:
                return sample.memory_status
            if column == 7:
                return (
                    f"{node.observation_status}\n"
                    f"Observation quality: {self._observation_quality(node)}"
                )
        if role == Qt.ItemDataRole.TextAlignmentRole and column in {1, 3, 4, 5, 6}:
            return int(Qt.AlignmentFlag.AlignRight | Qt.AlignmentFlag.AlignVCenter)
        return None

    def _remove_node(self, identity):
        node = self._nodes.pop(identity, None)
        if node is None:
            return False
        category = node.parent
        row = category.children.index(node)
        category_index = self.createIndex(self.categories.index(category), 0, category)
        self.beginRemoveRows(category_index, row, row)
        category.children.pop(row)
        self.endRemoveRows()
        return True

    def _move_node(self, node: _ProcessNode, category_name: str) -> bool:
        target = self._category_by_name[category_name]
        source = node.parent
        if source is target:
            return False
        source_row = source.children.index(node)
        destination_row = len(target.children)
        source_index = self.createIndex(self.categories.index(source), 0, source)
        target_index = self.createIndex(self.categories.index(target), 0, target)
        if not self.beginMoveRows(
            source_index, source_row, source_row, target_index, destination_row
        ):
            return False
        source.children.pop(source_row)
        target.children.append(node)
        node.parent = target
        node.category = category_name
        self.endMoveRows()
        for changed in (source, target):
            index = self.createIndex(self.categories.index(changed), 0, changed)
            self.dataChanged.emit(index, index, [Qt.ItemDataRole.DisplayRole])
        return True

    def _emit_changed_rows(self, category_name: str, rows: set[int], roles: list):
        if not rows:
            return
        category = self._category_by_name[category_name]
        parent = self.createIndex(self.categories.index(category), 0, category)
        ordered = sorted(rows)
        first = previous = ordered[0]
        for row in ordered[1:] + [None]:
            if row is not None and row == previous + 1:
                previous = row
                continue
            self.dataChanged.emit(
                self.index(first, 0, parent),
                self.index(previous, len(HEADERS) - 1, parent),
                roles,
            )
            if row is not None:
                first = previous = row

    def apply_snapshot(self, snapshot: ProcessSnapshot) -> bool:
        if snapshot.sequence <= self._sequence:
            return False
        self._sequence = snapshot.sequence
        incoming = {sample.identity: sample for sample in snapshot.items}
        incoming_pids = {identity.pid for identity in incoming}

        changed_categories = set()
        for identity, node in list(self._nodes.items()):
            if (
                identity.pid in incoming_pids and identity not in incoming
            ) or (snapshot.complete and identity not in incoming):
                changed_categories.add(node.parent.name)
                self._remove_node(identity)

        additions: dict[
            str,
            list[tuple[ProcessSample, ApplicationIdentity, QIcon]],
        ] = {name: [] for name in ACTIVITY_CATEGORIES}
        changed_identities = set()
        if not snapshot.complete:
            for node in self._nodes.values():
                node.observation_status = "Retained · partial scan"
                changed_identities.add(node.sample.identity)
        for identity, sample in incoming.items():
            old = self._nodes.get(identity)
            same_executable = old is not None and old.sample.executable == sample.executable
            cached_identity = self.identity_resolver.cached(sample.executable)
            if same_executable and cached_identity is not None:
                app_identity = cached_identity[0]
            elif (
                same_executable
                and old.identity.metadata_source != "Process name and executable filename"
            ):
                app_identity = old.identity
            else:
                # Retry a bounded lookup on later snapshots if the request was
                # deferred because the pending queue was full.
                app_identity = self._fallback_identity(sample)
            category_name = map_activity_category(
                sample,
                application_description=app_identity.file_description,
            )
            if old is not None and old.category != category_name:
                changed_categories.add(old.parent.name)
                self._remove_node(identity)
                old = None
            if old is None:
                cached = self.identity_resolver.cached(sample.executable)
                additions[category_name].append(
                    (sample, app_identity, cached[1] if cached else QIcon())
                )
                continue
            prior_status = old.observation_status
            old.observation_status = (
                "Observed · complete scan" if snapshot.complete else "Observed · partial scan"
            )
            old_executable = old.sample.executable
            if old.sample != sample:
                old.sample = sample
                changed_identities.add(identity)
            elif prior_status != old.observation_status:
                changed_identities.add(identity)
            if old_executable != sample.executable or old.identity != app_identity:
                cached = self.identity_resolver.cached(sample.executable)
                old.identity = app_identity
                if old_executable != sample.executable or cached is not None:
                    old.icon = cached[1] if cached else QIcon()
                changed_identities.add(identity)

        for category_name, samples in additions.items():
            if not samples:
                continue
            category = self._category_by_name[category_name]
            first = len(category.children)
            last = first + len(samples) - 1
            parent_index = self.createIndex(self.categories.index(category), 0, category)
            self.beginInsertRows(parent_index, first, last)
            for sample, identity, icon in samples:
                node = _ProcessNode(
                    sample=sample,
                    category=category_name,
                    parent=category,
                    identity=identity,
                    icon=icon,
                    observation_status=(
                        "Observed · complete scan" if snapshot.complete else "Observed · partial scan"
                    ),
                )
                category.children.append(node)
                self._nodes[sample.identity] = node
            self.endInsertRows()
            changed_categories.add(category.name)

        for category_name in changed_categories:
            category = self._category_by_name[category_name]
            category_index = self.createIndex(self.categories.index(category), 0, category)
            self.dataChanged.emit(category_index, category_index, [Qt.ItemDataRole.DisplayRole])
        rows_by_category: dict[str, set[int]] = {name: set() for name in ACTIVITY_CATEGORIES}
        for category in self.categories:
            for row, node in enumerate(category.children):
                if node.sample.identity in changed_identities:
                    rows_by_category[category.name].add(row)
        roles = [
            Qt.ItemDataRole.DisplayRole,
            Qt.ItemDataRole.DecorationRole,
            Qt.ItemDataRole.ToolTipRole,
            _PROCESS_ROLE,
        ]
        for category_name, rows in rows_by_category.items():
            self._emit_changed_rows(category_name, rows, roles)
        return True

    def _assets_resolved(self, key: str, identity: ApplicationIdentity, icon: QIcon):
        for node in self._nodes.values():
            if self.identity_resolver.key_for_path(node.sample.executable) != key:
                continue
            node.identity = identity
            node.icon = icon
            category_name = map_activity_category(
                node.sample,
                application_description=identity.file_description,
            )
            self._move_node(node, category_name)
        changed: dict[str, set[int]] = {}
        for category in self.categories:
            rows = {
                row
                for row, node in enumerate(category.children)
                if self.identity_resolver.key_for_path(node.sample.executable) == key
            }
            if rows:
                changed[category.name] = rows
        for category_name, rows in changed.items():
            self._emit_changed_rows(
                category_name,
                rows,
                [
                    Qt.ItemDataRole.DisplayRole,
                    Qt.ItemDataRole.DecorationRole,
                    Qt.ItemDataRole.ToolTipRole,
                ],
            )


class ProcessCategoryFilterProxy(QSortFilterProxyModel):
    def __init__(self, parent=None):
        super().__init__(parent)
        self.search_text = ""
        self.category_filter = "All categories"
        self.setRecursiveFilteringEnabled(True)
        self.setFilterCaseSensitivity(Qt.CaseSensitivity.CaseInsensitive)
        self.setSortRole(Qt.ItemDataRole.DisplayRole)
        self.setDynamicSortFilter(True)

    def set_search_text(self, text: str):
        value = str(text or "").strip().casefold()
        if value == self.search_text:
            return
        if hasattr(self, "beginFilterChange"):
            self.beginFilterChange()
            self.search_text = value
            self.endFilterChange(QSortFilterProxyModel.Direction.Rows)
        else:
            self.search_text = value
            self.invalidateRowsFilter()

    def set_category_filter(self, category: str):
        value = str(category or "All categories")
        if value == self.category_filter:
            return
        if hasattr(self, "beginFilterChange"):
            self.beginFilterChange()
            self.category_filter = value
            self.endFilterChange(QSortFilterProxyModel.Direction.Rows)
        else:
            self.category_filter = value
            self.invalidateRowsFilter()

    def filterAcceptsRow(self, source_row: int, source_parent: QModelIndex) -> bool:
        source = self.sourceModel()
        if source is None:
            return True
        node = source.node_at(source.index(source_row, 0, source_parent))
        if isinstance(node, _CategoryNode):
            if self.category_filter != "All categories" and node.name != self.category_filter:
                return False
            if not self.search_text:
                return True
            category_matches = self.search_text in node.name.casefold()
            return category_matches or any(
                self._process_matches(child) for child in node.children
            )
        if not isinstance(node, _ProcessNode):
            return False
        if self.category_filter != "All categories" and node.category != self.category_filter:
            return False
        return self._process_matches(node)

    def _process_matches(self, node: _ProcessNode) -> bool:
        if not self.search_text:
            return True
        sample = node.sample
        origin = sample.origin
        values = (
            node.identity.display_name,
            node.identity.file_description,
            node.identity.publisher,
            node.identity.application_association,
            sample.name,
            sample.executable,
            sample.parent_name,
            str(sample.identity.pid),
            node.category,
            origin.workspace.path if origin else None,
            origin.workspace.state if origin else None,
        )
        return any(self.search_text in str(value).casefold() for value in values if value)


class ExpandableProcessHome(QWidget):
    processActivated = Signal(object, object)

    def __init__(self, parent=None):
        super().__init__(parent)
        self.identity_resolver = ApplicationIdentityResolver(self)
        self.source_model = ProcessCategoryModel(self.identity_resolver, self)
        self.proxy_model = ProcessCategoryFilterProxy(self)
        self.proxy_model.setSourceModel(self.source_model)
        self._snapshot: ProcessSnapshot | None = None
        self._expanded = False

        root = QVBoxLayout(self)
        root.setContentsMargins(0, 0, 0, 0)
        root.setSpacing(5)
        controls = QHBoxLayout()
        self.search = QLineEdit()
        self.search.setPlaceholderText("Search application, process, PID, category, or workspace")
        self.search.setClearButtonEnabled(True)
        self.category_filter = QComboBox()
        self.category_filter.addItems(["All categories", *ACTIVITY_CATEGORIES])
        self.expand_button = QPushButton("Expand all")
        self.details_button = QPushButton("Inspect details")
        self.details_button.setEnabled(False)
        controls.addWidget(self.search, 1)
        controls.addWidget(self.category_filter)
        controls.addWidget(self.expand_button)
        controls.addWidget(self.details_button)
        root.addLayout(controls)

        self.tree = QTreeView()
        self.tree.setModel(self.proxy_model)
        self.tree.setRootIsDecorated(True)
        self.tree.setItemsExpandable(True)
        self.tree.setAnimated(False)
        self.tree.setUniformRowHeights(True)
        self.tree.setAlternatingRowColors(False)
        self.tree.setAllColumnsShowFocus(True)
        self.tree.setSelectionBehavior(QTreeView.SelectionBehavior.SelectRows)
        self.tree.setSelectionMode(QTreeView.SelectionMode.SingleSelection)
        self.tree.setExpandsOnDoubleClick(True)
        self.tree.setStyleSheet("""
            QTreeView { background:#111518; color:#e4ebe7; border:1px solid #26312c; alternate-background-color:#151b18; font-family:'Segoe UI'; font-size:10px; }
            QTreeView::item { min-height:25px; padding:2px 4px; border-bottom:1px solid #1e2723; }
            QTreeView::item:hover { background:#19241e; }
            QTreeView::item:selected { background:#174631; color:#f1fff7; }
            QHeaderView::section { background:#171d1a; color:#aebbb4; border:0; border-bottom:1px solid #2a3730; padding:5px; font-weight:600; }
            QLineEdit, QComboBox { background:#121816; color:#e4ebe7; border:1px solid #2b3731; border-radius:5px; padding:4px 6px; min-height:22px; }
        """)
        header = self.tree.header()
        header.setSectionResizeMode(QHeaderView.ResizeMode.Interactive)
        for column, width in enumerate((170, 55, 240, 145, 68, 55, 72, 130)):
            self.tree.setColumnWidth(column, width)
        self.tree.doubleClicked.connect(self._activate_index)
        self.tree.selectionModel().currentChanged.connect(self._selection_changed)
        root.addWidget(self.tree, 1)

        self.status = QLabel("Waiting for the first universal process snapshot…")
        self.status.setObjectName("path")
        self.status.setWordWrap(True)
        root.addWidget(self.status)
        self.search.textChanged.connect(self.proxy_model.set_search_text)
        self.category_filter.currentTextChanged.connect(self.proxy_model.set_category_filter)
        self.expand_button.clicked.connect(self.toggle_expansion)
        self.details_button.clicked.connect(self._activate_current)

    def apply_snapshot(self, snapshot: ProcessSnapshot) -> bool:
        if not self.source_model.apply_snapshot(snapshot):
            return False
        self._snapshot = snapshot
        if snapshot.complete:
            completeness = "complete inventory"
        else:
            completeness = "partial inventory · unobserved rows retained"
        restricted = snapshot.permission_denied + snapshot.origin_permission_denied
        suffix = f" · {restricted} restricted reads" if restricted else ""
        self.status.setText(
            f"{len(snapshot.items)} observed processes · "
            f"{sum(bool(group.children) for group in self.source_model.categories)} populated categories · "
            f"{completeness}{suffix} · local snapshot only"
        )
        return True

    def toggle_expansion(self):
        self._expanded = not self._expanded
        if self._expanded:
            self.tree.expandAll()
            self.expand_button.setText("Collapse all")
        else:
            self.tree.collapseAll()
            self.expand_button.setText("Expand all")

    def _selected_source_index(self):
        index = self.tree.currentIndex()
        return self.proxy_model.mapToSource(index) if index.isValid() else QModelIndex()

    def _selection_changed(self, *_args):
        self.details_button.setEnabled(
            self.source_model.sample_at(self._selected_source_index()) is not None
        )

    def _activate_index(self, proxy_index):
        source_index = self.proxy_model.mapToSource(proxy_index)
        sample = self.source_model.sample_at(source_index)
        if sample is not None:
            self.processActivated.emit(sample, self.source_model.identity_at(source_index))

    def _activate_current(self):
        index = self._selected_source_index()
        sample = self.source_model.sample_at(index)
        if sample is not None:
            self.processActivated.emit(sample, self.source_model.identity_at(index))
