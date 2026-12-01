from __future__ import annotations

import ctypes
import ntpath
import os
from collections import OrderedDict
from dataclasses import dataclass

from PySide6.QtCore import QFileInfo, QObject, QRunnable, QThreadPool, Signal
from PySide6.QtGui import QIcon
from PySide6.QtWidgets import QFileIconProvider


@dataclass(frozen=True, slots=True)
class ApplicationIdentity:
    """Display identity separated from PID plus creation-time process identity."""

    display_name: str
    executable_name: str
    file_description: str | None
    publisher: str | None
    publisher_status: str
    signature_status: str
    application_association: str
    association_status: str
    metadata_source: str


def _clean(value: str | None) -> str | None:
    if not value:
        return None
    result = " ".join(
        "".join(char if char.isprintable() else " " for char in value).split()
    )
    return result[:180] or None


def _fallback(path: str | None, process_name: str | None) -> ApplicationIdentity:
    file_name = ntpath.basename(path or "") or process_name or "Unknown application"
    display = process_name or file_name
    return ApplicationIdentity(
        display_name=display,
        executable_name=file_name,
        file_description=None,
        publisher=None,
        publisher_status="Unavailable",
        signature_status="Not checked",
        application_association=file_name,
        association_status="Inferred from executable filename only",
        metadata_source="Process name and executable filename",
    )


def _is_local_file_path(path: str) -> bool:
    """Allow metadata/icon lookup only on local Windows volumes."""
    if (
        os.name != "nt"
        or not path
        or not ntpath.isabs(path)
        or path.startswith(("\\\\", "//"))
    ):
        return False
    drive, _tail = ntpath.splitdrive(path)
    if not drive or drive.startswith("\\\\"):
        return False
    try:
        kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
        get_drive_type = kernel32.GetDriveTypeW
        get_drive_type.argtypes = (ctypes.c_wchar_p,)
        get_drive_type.restype = ctypes.c_uint
        drive_type = int(get_drive_type(drive + "\\"))
    except (AttributeError, OSError, TypeError, ValueError):
        return False
    # DRIVE_REMOVABLE, DRIVE_FIXED, DRIVE_CDROM, DRIVE_RAMDISK.
    return drive_type in {2, 3, 5, 6}


def _read_version_strings(path: str) -> tuple[str | None, str | None]:
    if not _is_local_file_path(path) or not os.path.isfile(path):
        return None, None
    try:
        version = ctypes.WinDLL("version", use_last_error=True)
        size_fn = version.GetFileVersionInfoSizeW
        size_fn.argtypes = (ctypes.c_wchar_p, ctypes.POINTER(ctypes.c_uint32))
        size_fn.restype = ctypes.c_uint32
        get_fn = version.GetFileVersionInfoW
        get_fn.argtypes = (ctypes.c_wchar_p, ctypes.c_uint32, ctypes.c_uint32, ctypes.c_void_p)
        get_fn.restype = ctypes.c_int
        query_fn = version.VerQueryValueW
        query_fn.argtypes = (
            ctypes.c_void_p,
            ctypes.c_wchar_p,
            ctypes.POINTER(ctypes.c_void_p),
            ctypes.POINTER(ctypes.c_uint32),
        )
        query_fn.restype = ctypes.c_int

        ignored = ctypes.c_uint32(0)
        size = int(size_fn(path, ctypes.byref(ignored)))
        if size <= 0 or size > 16 * 1024 * 1024:
            return None, None
        buffer = ctypes.create_string_buffer(size)
        pointer = ctypes.cast(buffer, ctypes.c_void_p)
        if not get_fn(path, 0, size, pointer):
            return None, None

        translation_pointer = ctypes.c_void_p()
        translation_size = ctypes.c_uint32(0)
        translations = []
        if query_fn(
            pointer,
            "\\VarFileInfo\\Translation",
            ctypes.byref(translation_pointer),
            ctypes.byref(translation_size),
        ) and translation_size.value >= 4:
            words = ctypes.cast(
                translation_pointer, ctypes.POINTER(ctypes.c_ushort)
            )
            for index in range(min(translation_size.value // 4, 8)):
                translations.append((int(words[index * 2]), int(words[index * 2 + 1])))
        if not translations:
            translations = [(0x0409, 0x04B0), (0x0409, 0x04E4)]

        def read(key: str) -> str | None:
            for language, codepage in translations:
                text_pointer = ctypes.c_void_p()
                text_size = ctypes.c_uint32(0)
                query = f"\\StringFileInfo\\{language:04X}{codepage:04X}\\{key}"
                if query_fn(
                    pointer,
                    query,
                    ctypes.byref(text_pointer),
                    ctypes.byref(text_size),
                ) and text_pointer.value and text_size.value:
                    value = ctypes.wstring_at(text_pointer, text_size.value).rstrip("\0")
                    if value:
                        return _clean(value)
            return None

        return read("FileDescription"), read("CompanyName")
    except (AttributeError, OSError, TypeError, ValueError, OverflowError):
        return None, None


def resolve_application_identity(
    executable_path: str | None,
    process_name: str | None,
) -> ApplicationIdentity:
    """Read local version-resource labels; publisher and signature are unverified."""
    fallback = _fallback(executable_path, process_name)
    if not executable_path:
        return fallback
    description, company = _read_version_strings(executable_path)
    if description is None and company is None:
        return fallback
    display = description or fallback.executable_name
    return ApplicationIdentity(
        display_name=display,
        executable_name=fallback.executable_name,
        file_description=description,
        publisher=company,
        publisher_status=(
            "Version resource text; not verified"
            if company else "Unavailable"
        ),
        signature_status="Not checked",
        application_association=display,
        association_status=(
            "Inferred from executable version-resource description"
            if description else "Inferred from executable filename"
        ),
        metadata_source=(
            "Local executable version resource"
            if description or company else "Process name and executable filename"
        ),
    )


class _LookupSignals(QObject):
    completed = Signal(str, object, object)


class _LookupJob(QRunnable):
    def __init__(self, key: str, path: str, process_name: str, signals: _LookupSignals):
        super().__init__()
        self.key = key
        self.path = path
        self.process_name = process_name
        self.signals = signals

    def run(self):
        try:
            identity = resolve_application_identity(self.path, self.process_name)
        except Exception:
            identity = _fallback(self.path, self.process_name)
        icon = QIcon()
        try:
            if _is_local_file_path(self.path) and os.path.isfile(self.path):
                icon = QFileIconProvider().icon(QFileInfo(self.path))
        except Exception:
            icon = QIcon()
        self.signals.completed.emit(self.key, identity, icon)


class ApplicationIdentityResolver(QObject):
    """Bounded, asynchronous local metadata and icon lookup service."""

    resolved = Signal(str, object, object)
    MAX_CACHE_ENTRIES = 256
    MAX_PENDING_LOOKUPS = 64

    def __init__(self, parent=None):
        super().__init__(parent)
        self._pool = QThreadPool(self)
        self._pool.setMaxThreadCount(2)
        self._signals = _LookupSignals(self)
        self._signals.completed.connect(self._on_completed)
        self._cache: OrderedDict[str, tuple[ApplicationIdentity, QIcon]] = OrderedDict()
        self._pending: set[str] = set()

    @staticmethod
    def key_for_path(path: str | None) -> str | None:
        if not path:
            return None
        return os.path.normcase(os.path.abspath(path))

    def cached(self, path: str | None):
        key = self.key_for_path(path)
        if key is None:
            return None
        result = self._cache.get(key)
        if result is not None:
            self._cache.move_to_end(key)
        return result

    def request(self, path: str | None, process_name: str | None) -> ApplicationIdentity:
        fallback = _fallback(path, process_name)
        key = self.key_for_path(path)
        if key is None:
            return fallback
        cached = self.cached(path)
        if cached is not None:
            return cached[0]
        if key in self._pending or len(self._pending) >= self.MAX_PENDING_LOOKUPS:
            return fallback
        self._pending.add(key)
        self._pool.start(
            _LookupJob(
                key,
                path,
                process_name or fallback.executable_name,
                self._signals,
            )
        )
        return fallback

    def _on_completed(self, key: str, identity: ApplicationIdentity, icon: QIcon):
        self._pending.discard(key)
        self._cache[key] = (identity, icon)
        self._cache.move_to_end(key)
        while len(self._cache) > self.MAX_CACHE_ENTRIES:
            self._cache.popitem(last=False)
        self.resolved.emit(key, identity, icon)
