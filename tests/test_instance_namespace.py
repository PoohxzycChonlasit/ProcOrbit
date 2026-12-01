from __future__ import annotations

import sys
import unittest
import uuid
from pathlib import Path
from unittest.mock import Mock, patch


ROOT = Path(__file__).resolve().parents[1]
APP = ROOT / "app"
if str(APP) not in sys.path:
    sys.path.insert(0, str(APP))

import instance

SingleInstanceGuard = instance.SingleInstanceGuard


class SingleInstanceGuardTests(unittest.TestCase):
    def _windows_api(self, kernel32, last_error):
        return (
            patch.object(instance.os, "name", "nt"),
            patch.object(instance.ctypes, "WinDLL", return_value=kernel32, create=True),
            patch.object(instance.ctypes, "set_last_error"),
            patch.object(
                instance.ctypes,
                "get_last_error",
                return_value=last_error,
                create=True,
            ),
        )

    def test_private_names_are_derived_from_uuid_and_cannot_be_production_names(self):
        first = SingleInstanceGuard._for_verification(uuid.uuid4())
        second = SingleInstanceGuard._for_verification(uuid.uuid4())

        self.assertNotEqual(first._mutex_name, SingleInstanceGuard.MUTEX_NAME)
        self.assertNotEqual(first._event_name, SingleInstanceGuard.EVENT_NAME)
        self.assertNotEqual(first._mutex_name, second._mutex_name)
        self.assertNotEqual(first._event_name, second._event_name)
        self.assertTrue(first._mutex_name.startswith("Local\\ProcOrbit.Verify."))
        self.assertTrue(first._event_name.startswith("Local\\ProcOrbit.Verify."))

    def test_private_duplicate_refuses_without_opening_or_signaling_event(self):
        kernel32 = Mock()
        kernel32.CreateMutexW.return_value = 101
        guard = SingleInstanceGuard._for_verification(uuid.uuid4())

        patches = self._windows_api(kernel32, 183)
        with patches[0], patches[1], patches[2], patches[3]:
            self.assertFalse(guard.acquire())

        self.assertFalse(guard.is_primary)
        kernel32.CloseHandle.assert_called_once_with(101)
        kernel32.OpenEventW.assert_not_called()
        kernel32.SetEvent.assert_not_called()
        kernel32.CreateEventW.assert_not_called()

    def test_production_duplicate_keeps_secondary_show_signal(self):
        kernel32 = Mock()
        kernel32.CreateMutexW.return_value = 101
        kernel32.OpenEventW.return_value = 202
        guard = SingleInstanceGuard()

        patches = self._windows_api(kernel32, 183)
        with patches[0], patches[1], patches[2], patches[3]:
            self.assertFalse(guard.acquire())

        self.assertFalse(guard.is_primary)
        kernel32.CreateMutexW.assert_called_once_with(
            None, True, SingleInstanceGuard.MUTEX_NAME
        )
        kernel32.OpenEventW.assert_called_once_with(
            0x0002, False, SingleInstanceGuard.EVENT_NAME
        )
        kernel32.SetEvent.assert_called_once_with(202)
        self.assertEqual(kernel32.CloseHandle.call_count, 2)
        kernel32.CloseHandle.assert_any_call(101)
        kernel32.CloseHandle.assert_any_call(202)

    def test_primary_releases_private_event_and_mutex_handles(self):
        kernel32 = Mock()
        kernel32.CreateMutexW.return_value = 101
        kernel32.CreateEventW.return_value = 202
        guard = SingleInstanceGuard._for_verification(uuid.uuid4())

        patches = self._windows_api(kernel32, 0)
        with patches[0], patches[1], patches[2], patches[3]:
            self.assertTrue(guard.acquire())
            self.assertTrue(guard.is_primary)
            guard.close()

        self.assertFalse(guard.is_primary)
        self.assertIsNone(guard.event_handle)
        self.assertIsNone(guard.mutex_handle)
        kernel32.CreateMutexW.assert_called_once_with(
            None, True, guard._mutex_name
        )
        kernel32.CreateEventW.assert_called_once_with(
            None, False, False, guard._event_name
        )
        kernel32.CloseHandle.assert_any_call(202)
        kernel32.ReleaseMutex.assert_called_once_with(101)
        kernel32.CloseHandle.assert_any_call(101)

    def test_verification_factory_rejects_non_uuid4_tokens(self):
        with self.assertRaises(ValueError):
            SingleInstanceGuard._for_verification(
                uuid.UUID("12345678-1234-1234-8234-123456789abc")
            )


if __name__ == "__main__":
    unittest.main()
