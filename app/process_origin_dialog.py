from __future__ import annotations

import time

from PySide6.QtCore import Qt
from PySide6.QtWidgets import (
    QDialog,
    QDialogButtonBox,
    QFormLayout,
    QLabel,
    QVBoxLayout,
)

from application_identity import ApplicationIdentity
from process_inventory import ProcessSample


def _label(value: str) -> QLabel:
    label = QLabel(value or "Unavailable")
    label.setWordWrap(True)
    label.setTextInteractionFlags(Qt.TextInteractionFlag.TextSelectableByMouse)
    return label


def _created_at(value: float | None) -> str:
    if value is None:
        return "Unavailable; PID reuse cannot be distinguished."
    try:
        return time.strftime("%Y-%m-%d %H:%M:%S %Z", time.localtime(value))
    except (OverflowError, OSError, ValueError):
        return f"Observed timestamp: {value:.3f}"


class ProcessOriginDialog(QDialog):
    """Read-only presentation of identity-bound process origin evidence."""

    def __init__(
        self,
        sample: ProcessSample,
        parent=None,
        application_identity: ApplicationIdentity | None = None,
    ):
        super().__init__(parent)
        self.setWindowTitle(f"Origin evidence — {sample.name or 'Unknown process'}")
        self.setMinimumWidth(620)

        layout = QVBoxLayout(self)
        heading = QLabel(
            f"{sample.name or 'Unknown process'} · PID {sample.identity.pid}"
        )
        heading.setTextInteractionFlags(Qt.TextInteractionFlag.TextSelectableByMouse)
        layout.addWidget(heading)

        form = QFormLayout()
        layout.addLayout(form)
        if application_identity is not None:
            form.addRow("Application display name", _label(application_identity.display_name))
            form.addRow("Executable filename", _label(application_identity.executable_name))
            form.addRow("File description", _label(application_identity.file_description or "Unavailable"))
            form.addRow(
                "Publisher",
                _label(
                    f"{application_identity.publisher or 'Unavailable'} · "
                    f"{application_identity.publisher_status}"
                ),
            )
            form.addRow("Digital signature", _label(application_identity.signature_status))
            form.addRow(
                "Application association",
                _label(
                    f"{application_identity.application_association}\n"
                    f"{application_identity.association_status}"
                ),
            )
            form.addRow("Identity metadata source", _label(application_identity.metadata_source))
        form.addRow("Process identity", _label(
            f"PID {sample.identity.pid} · created {_created_at(sample.identity.created_at)}"
        ))
        origin = sample.origin
        if origin is None:
            form.addRow("Origin inspection", _label(
                "Not collected for this process category."
            ))
        else:
            form.addRow("Executable", _label(
                f"{origin.executable or 'Unavailable'} · "
                f"{origin.executable_status or 'status unavailable'}"
            ))
            form.addRow("Working directory", _label(
                f"{origin.working_directory or 'Unavailable'} · "
                f"{origin.working_directory_status or 'status unavailable'}"
            ))
            arguments = (
                "\n".join(origin.launch_arguments)
                if origin.launch_arguments
                else (
                    "No non-executable arguments observed."
                    if origin.launch_arguments is not None
                    else "Unavailable"
                )
            )
            form.addRow("Safe launch argument preview", _label(
                f"{arguments}\nStatus: {origin.launch_arguments_status or 'Unavailable'}"
            ))
            parent_identity = origin.parent_identity
            parent_text = (
                f"PID {parent_identity.pid}; created "
                f"{_created_at(parent_identity.created_at)}"
                if parent_identity is not None else origin.parent_status
            )
            form.addRow("Parent identity", _label(parent_text))
            workspace = origin.workspace
            workspace_value = workspace.path or workspace.state.title()
            form.addRow("Workspace root", _label(
                f"{workspace_value}\n{workspace.reason}"
            ))
            form.addRow("Supporting evidence", _label(
                "\n".join(workspace.evidence) or "No direct path evidence was available."
            ))
            if workspace.markers:
                form.addRow("Project markers", _label(", ".join(workspace.markers)))
            sampled = (
                _created_at(origin.sampled_at)
                if origin.sampled_at is not None else "Not yet sampled"
            )
            if origin.refresh_pending:
                sampled += " · refresh pending"
            form.addRow("Origin sample time", _label(sampled))

        buttons = QDialogButtonBox(QDialogButtonBox.StandardButton.Close)
        buttons.rejected.connect(self.reject)
        buttons.accepted.connect(self.accept)
        layout.addWidget(buttons)
