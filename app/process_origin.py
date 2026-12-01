from __future__ import annotations

import os
import re
import time
from dataclasses import dataclass, replace
from typing import Any, Mapping

import psutil

from process_classifier import DEVELOPMENT, JAVASCRIPT, PYTHON, classify_process
from process_identity import ProcessIdentity


_ORIGIN_CATEGORIES = frozenset({PYTHON, JAVASCRIPT, DEVELOPMENT})
_PROJECT_MARKERS = frozenset({
    "package.json",
    "pnpm-workspace.yaml",
    "lerna.json",
    "nx.json",
    "turbo.json",
    "rush.json",
    "yarn.lock",
    "package-lock.json",
    "deno.json",
    "bun.lock",
    "pyproject.toml",
    "setup.py",
    "setup.cfg",
    "requirements.txt",
    "pipfile",
    "cargo.toml",
    "go.mod",
    "pom.xml",
    "build.gradle",
    "build.gradle.kts",
    "composer.json",
    "gemfile",
    "cmakelists.txt",
    "global.json",
    "go.work",
})
_WORKSPACE_MARKERS = frozenset({
    "pnpm-workspace.yaml",
    "lerna.json",
    "nx.json",
    "turbo.json",
    "rush.json",
})
_SOURCE_SUFFIXES = frozenset({
    ".py", ".pyw", ".js", ".mjs", ".cjs", ".jsx", ".ts", ".tsx",
    ".jar", ".dll", ".ps1", ".rb", ".php", ".pl", ".lua", ".r",
    ".jl", ".go", ".rs", ".cs",
})
_PROJECT_PATH_SUFFIXES = frozenset({
    ".json", ".yaml", ".yml", ".toml", ".xml", ".gradle", ".lock",
})
_PROJECT_MARKER_SUFFIXES = (".csproj", ".fsproj", ".vbproj", ".sln", ".slnx")
_PATH_VALUE_OPTIONS = frozenset({
    "--app-dir", "--config", "--config-file", "--cwd", "--file",
    "--project-dir", "--root", "--script", "--workspace", "--require",
    "--loader", "--import", "-jar",
})
_DIRECTORY_OPTIONS = frozenset({
    "--app-dir", "--cwd", "--project-dir", "--root", "--workspace",
})
_OPTIONS_WITH_VALUE = frozenset({"-W", "-X", "--check-hash-based-pycs"})
_SENSITIVE_WORDS = frozenset({
    "pass", "password", "passwd", "pwd", "token", "secret", "key",
    "auth", "authorization", "credential", "credentials", "cookie",
    "signature", "sig",
})
_SECRET_ASSIGNMENT = re.compile(
    r"(?i)(?P<key>(?:[a-z0-9_-]*(?:password|passwd|pwd|token|secret|auth|"
    r"authorization|credential|cookie|signature|sig)[a-z0-9_-]*|"
    r"[a-z0-9_-]+[_-]key|(?:api|access|private|client)[_-]?key|"
    r"(?<![a-z0-9])key(?![a-z0-9])))(?P<separator>\s*[:=]\s*)"
    r"(?P<value>[^\s,;&]+)"
)
_SECRET_QUERY = re.compile(
    r"(?i)([?&](?:[^=&#\s]*(?:password|passwd|pwd|token|secret|auth|"
    r"authorization|credential|cookie|signature|sig)[^=&#\s]*|"
    r"[^=&#\s]*[_-]key|(?:api|access|private|client)key|key)=)[^&#\s]*"
)
_URL_USERINFO = re.compile(r"(?i)(https?://)[^/@\s]+@")
_BEARER_VALUE = re.compile(r"(?i)\b(Bearer|Basic)\s+[^\s,;]+")
_INLINE_CODE_OPTIONS = frozenset({"-c", "-e", "--eval", "-p", "--print"})

MAX_LAUNCH_ARGUMENTS = 24
MAX_ARGUMENT_LENGTH = 200


@dataclass(frozen=True, slots=True)
class WorkspaceAttribution:
    """Conservative workspace result derived from direct process evidence."""

    state: str
    path: str | None
    sources: tuple[str, ...]
    markers: tuple[str, ...]
    reason: str
    evidence: tuple[str, ...] = ()


@dataclass(frozen=True, slots=True)
class ProcessOrigin:
    """In-memory, identity-bound origin evidence; arguments are always redacted."""

    executable: str | None
    executable_status: str | None
    working_directory: str | None
    working_directory_status: str | None
    launch_arguments: tuple[str, ...] | None
    launch_arguments_status: str | None
    parent_identity: ProcessIdentity | None
    parent_status: str
    workspace: WorkspaceAttribution
    sampled_at: float | None
    refresh_pending: bool = False


@dataclass(frozen=True, slots=True)
class _PathEvidence:
    path: str
    source: str
    is_directory: bool


@dataclass(frozen=True, slots=True)
class _WorkspaceMatch:
    path: str
    source: str
    markers: tuple[str, ...]


def _is_sensitive_option(argument: str) -> bool:
    if not argument.startswith(("-", "/")):
        return False
    option = argument.lstrip("-/").split("=", 1)[0].split(":", 1)[0]
    words = {word for word in re.split(r"[-_]+", option.casefold()) if word}
    return bool(words & _SENSITIVE_WORDS) or any(
        word in option.casefold()
        for word in ("apikey", "accesskey", "clientsecret", "privatekey")
    )


def redact_arguments(arguments: list[str] | tuple[str, ...] | None) -> tuple[tuple[str, ...] | None, bool]:
    """Keep a small display-safe argument preview; never return raw secrets."""
    if arguments is None:
        return None, False
    safe: list[str] = []
    redacted = False
    redact_next = False
    omit_inline_code = False
    values = list(arguments[:MAX_LAUNCH_ARGUMENTS])
    for raw in values:
        value = str(raw)
        option, separator, _inline_value = value.partition("=")
        if separator and option in _INLINE_CODE_OPTIONS:
            safe.append(f"{option}=<inline code omitted>")
            redacted = True
            continue
        if omit_inline_code:
            safe.append("<inline code omitted>")
            omit_inline_code = False
            redacted = True
            continue
        if value in _INLINE_CODE_OPTIONS:
            safe.append(value)
            omit_inline_code = True
            redacted = True
            continue
        if redact_next:
            safe.append("<redacted>")
            redact_next = False
            redacted = True
            continue
        if _is_sensitive_option(value):
            separator_index = min(
                (index for index in (value.find("="), value.find(":")) if index >= 0),
                default=-1,
            )
            if separator_index >= 0:
                safe.append(value[:separator_index + 1] + "<redacted>")
            else:
                safe.append(value)
                redact_next = True
            redacted = True
            continue

        sanitized = _URL_USERINFO.sub(r"\1<redacted>@", value)
        sanitized, query_count = _SECRET_QUERY.subn(r"\1<redacted>", sanitized)
        sanitized, assignment_count = _SECRET_ASSIGNMENT.subn(
            r"\g<key>\g<separator><redacted>", sanitized
        )
        sanitized, bearer_count = _BEARER_VALUE.subn(r"\1 <redacted>", sanitized)
        if query_count or assignment_count or bearer_count or sanitized != value:
            redacted = True
        if len(sanitized) > MAX_ARGUMENT_LENGTH:
            sanitized = sanitized[:MAX_ARGUMENT_LENGTH] + "…"
        sanitized = "".join(
            character if character.isprintable() or character in "\t " else "�"
            for character in sanitized
        )
        safe.append(sanitized)

    if len(arguments) > MAX_LAUNCH_ARGUMENTS:
        safe.append(f"<{len(arguments) - MAX_LAUNCH_ARGUMENTS} arguments omitted>")
    return tuple(safe), redacted


def _looks_like_source_path(value: str) -> bool:
    suffix = os.path.splitext(value.strip().strip('"\''))[1].casefold()
    return suffix in _SOURCE_SUFFIXES


def _looks_like_project_path(value: str) -> bool:
    clean = value.strip().strip(chr(34) + chr(39))
    if "://" in clean or "?" in clean or "#" in clean:
        return False
    suffix = os.path.splitext(clean)[1].casefold()
    return (
        _looks_like_source_path(clean)
        or suffix in _PROJECT_PATH_SUFFIXES
        or clean.startswith((".", "\\\\", "//"))
        or "/" in clean
        or "\\" in clean
    )


def _path_argument_evidence(
    process_name: str | None,
    argv: list[str] | tuple[str, ...] | None,
) -> tuple[_PathEvidence, ...]:
    """Extract only explicit script/config path arguments, never argv[0]."""
    if not argv or len(argv) < 2:
        return ()
    name = os.path.basename((process_name or "").replace("\\", "/")).casefold()
    python_runtime = name.startswith("python") or name.startswith("py.exe")
    node_runtime = name in {"node", "node.exe", "deno", "deno.exe", "bun", "bun.exe"}
    results: list[_PathEvidence] = []
    index = 1
    positional_seen = False
    args = [str(value) for value in argv]
    while index < len(args) and len(results) < 3:
        argument = args[index].strip().strip('"\'')
        option, equals, inline_value = argument.partition("=")
        normalized_option = option.casefold()

        if python_runtime and argument in {"-c", "-c0"}:
            break
        if node_runtime and argument in {"-e", "--eval", "-p", "--print"}:
            # Following values belong to the evaluated program, not Node's
            # entry script, so they cannot safely identify the workspace.
            break
        if normalized_option in _PATH_VALUE_OPTIONS:
            path_value = inline_value if equals else (
                args[index + 1] if index + 1 < len(args) else ""
            )
            if (
                path_value
                and not path_value.lstrip().startswith("-")
                and "://" not in path_value
                and "?" not in path_value
                and "#" not in path_value
                and not _SECRET_ASSIGNMENT.search(path_value)
                and not _SECRET_QUERY.search(path_value)
                and not _is_sensitive_option(argument)
            ):
                is_directory = normalized_option in _DIRECTORY_OPTIONS
                results.append(_PathEvidence(path_value.strip().strip('"\''), "launch argument", is_directory))
            index += 1 if equals else 2
            continue
        if argument in _OPTIONS_WITH_VALUE:
            index += 2
            continue
        if _is_sensitive_option(argument):
            index += 1 if "=" in argument or ":" in argument else 2
            continue
        if argument == "-m":
            # A module name identifies import resolution, not a workspace path.
            # Remaining values are application arguments, not a script path.
            break
        if argument.startswith("-"):
            index += 1
            continue
        if not positional_seen and _looks_like_project_path(argument):
            results.append(_PathEvidence(argument, "launch argument", False))
            positional_seen = True
            if python_runtime:
                break
        index += 1
    return tuple(results)


def _is_within(path: str, directory: str) -> bool:
    try:
        path_value = os.path.normcase(os.path.abspath(path))
        directory_value = os.path.normcase(os.path.abspath(directory))
        return os.path.commonpath((path_value, directory_value)) == directory_value
    except (OSError, ValueError):
        return False


def _scan_markers(directory: str) -> tuple[tuple[str, ...], str | None]:
    try:
        with os.scandir(directory) as entries:
            found = []
            for entry in entries:
                name = entry.name.casefold()
                if (
                    name not in _PROJECT_MARKERS
                    and not name.endswith(_PROJECT_MARKER_SUFFIXES)
                ):
                    continue
                try:
                    if entry.is_file(follow_symlinks=False):
                        found.append(entry.name)
                except OSError:
                    continue
        return tuple(sorted(found, key=str.casefold)), None
    except PermissionError:
        return (), "Access denied while checking project markers."
    except (OSError, ValueError):
        return (), "Project markers could not be checked."


def _discover_workspace(
    evidence: _PathEvidence,
    *,
    cwd: str | None,
    executable: str | None,
    max_ancestors: int,
) -> tuple[_WorkspaceMatch | None, str | None]:
    value = evidence.path.strip().strip('"\'')
    if not value:
        return None, None
    if not os.path.isabs(value):
        if not cwd:
            return None, "Relative launch path cannot be resolved without an observed working directory."
        value = os.path.join(cwd, value)
    try:
        value = os.path.abspath(value)
    except (OSError, ValueError):
        return None, "Observed path could not be normalized."

    if value.startswith(("\\\\", "//")):
        return None, "Network and UNC paths are shown as evidence; marker probing is skipped."

    executable_dir = os.path.dirname(executable) if executable else None
    if executable_dir and _is_within(value, executable_dir):
        return None, "Path is inside the runtime executable directory and is excluded from workspace attribution."

    if evidence.is_directory:
        current = value
    else:
        current = os.path.dirname(value)
    if not current:
        return None, "Observed path has no parent directory to inspect."

    nearest_project: _WorkspaceMatch | None = None
    for _ in range(max_ancestors):
        markers, error = _scan_markers(current)
        if error:
            return None, error
        if markers:
            match = _WorkspaceMatch(current, evidence.source, markers)
            if set(marker.casefold() for marker in markers) & _WORKSPACE_MARKERS:
                return match, None
            if nearest_project is None:
                nearest_project = match
        parent = os.path.dirname(current)
        if parent == current:
            break
        current = parent
    if nearest_project is not None:
        return nearest_project, None
    return None, f"No known project marker found within {max_ancestors} directory levels."


class ProcessOriginInspector:
    """Bounded, identity-keyed inspection of development-process origin."""

    LOOKUPS_PER_SNAPSHOT = 8
    CACHE_TTL_SEC = 15.0
    MAX_CACHE_ENTRIES = 4096
    MAX_ANCESTORS = 6

    def __init__(
        self,
        *,
        lookups_per_snapshot: int = LOOKUPS_PER_SNAPSHOT,
        cache_ttl_sec: float = CACHE_TTL_SEC,
    ) -> None:
        self.lookups_per_snapshot = max(0, int(lookups_per_snapshot))
        self.cache_ttl_sec = max(0.0, float(cache_ttl_sec))
        self._cache: dict[ProcessIdentity, tuple[float, ProcessOrigin]] = {}
        self._cursor_pid = -1

    @staticmethod
    def is_candidate(record: Any) -> bool:
        return classify_process(record.name).category in _ORIGIN_CATEGORIES

    def select(
        self,
        records: Mapping[int, Any],
        *,
        now: float,
    ) -> set[ProcessIdentity]:
        candidates = sorted(
            (record for record in records.values() if self.is_candidate(record)),
            key=lambda record: record.pid,
        )
        if not candidates or self.lookups_per_snapshot == 0:
            return set()

        stale = [
            record for record in candidates
            if not record.identity.verified
            or record.identity not in self._cache
            or now - self._cache[record.identity][0] >= self.cache_ttl_sec
        ]
        if not stale:
            return set()
        start = next(
            (i for i, record in enumerate(stale) if record.pid > self._cursor_pid),
            0,
        )
        ordered = stale[start:] + stale[:start]
        selected = ordered[:self.lookups_per_snapshot]
        if selected:
            self._cursor_pid = selected[-1].pid
        return {record.identity for record in selected}

    def cached_or_pending(
        self,
        identity: ProcessIdentity,
        *,
        now: float,
    ) -> ProcessOrigin:
        cached = self._cache.get(identity)
        if cached is not None:
            origin = cached[1]
            if identity.verified and now - cached[0] < self.cache_ttl_sec:
                return origin
            return replace(origin, refresh_pending=True)
        return ProcessOrigin(
            executable=None,
            executable_status="Waiting for bounded origin inspection",
            working_directory=None,
            working_directory_status="Waiting for bounded origin inspection",
            launch_arguments=None,
            launch_arguments_status="Waiting for bounded origin inspection",
            parent_identity=None,
            parent_status="Waiting for bounded origin inspection",
            workspace=WorkspaceAttribution(
                state="pending",
                path=None,
                sources=(),
                markers=(),
                reason="Origin metadata will be inspected in a later monitor snapshot.",
            ),
            sampled_at=None,
        )

    def inspect(
        self,
        record: Any,
        records: Mapping[int, Any],
        *,
        executable: str | None,
        executable_status: str | None,
        sampled_at: float,
        monotonic_at: float,
    ) -> ProcessOrigin:
        process = record.proc
        working_directory, cwd_status = self._read_attribute(process, "cwd")
        argv, arguments_status = self._read_attribute(process, "cmdline")
        cwd = str(working_directory) if working_directory else None

        raw_argv = list(argv) if isinstance(argv, (list, tuple)) else None
        launch_args, redacted = redact_arguments(
            raw_argv[1:] if raw_argv else ([] if raw_argv is not None else None)
        )
        if raw_argv is not None:
            arguments_status = (
                "Observed; sensitive values redacted"
                if redacted else
                "Observed"
            )

        parent_identity, parent_status = self._parent_identity(record, records)
        workspace = self._attribute_workspace(
            cwd=cwd,
            cwd_status=cwd_status,
            argv=raw_argv,
            process_name=record.name,
            executable=executable,
        )
        result = ProcessOrigin(
            executable=executable,
            executable_status=executable_status or ("Observed" if executable else "Unavailable"),
            working_directory=cwd,
            working_directory_status=cwd_status or ("Observed" if cwd else "Unavailable"),
            launch_arguments=launch_args,
            launch_arguments_status=arguments_status,
            parent_identity=parent_identity,
            parent_status=parent_status,
            workspace=workspace,
            sampled_at=sampled_at,
        )
        if record.identity.verified:
            self._cache[record.identity] = (monotonic_at, result)
        return result

    @staticmethod
    def _read(method) -> tuple[Any, str | None]:
        try:
            value = method()
            return value, None if value is not None else "Unavailable"
        except psutil.AccessDenied:
            return None, "Access denied"
        except (psutil.NoSuchProcess, psutil.ZombieProcess):
            return None, "Process ended during origin inspection"
        except (psutil.Error, OSError, ProcessLookupError):
            return None, "Unavailable"
        except (AttributeError, TypeError, ValueError):
            return None, "Unavailable"

    @classmethod
    def _read_attribute(cls, process: Any, name: str) -> tuple[Any, str | None]:
        try:
            method = getattr(process, name)
        except psutil.AccessDenied:
            return None, "Access denied"
        except (psutil.Error, OSError, ProcessLookupError):
            return None, "Unavailable"
        except (AttributeError, TypeError, ValueError):
            return None, "Unavailable"
        return cls._read(method)

    @staticmethod
    def _parent_identity(
        record: Any,
        records: Mapping[int, Any],
    ) -> tuple[ProcessIdentity | None, str]:
        if record.ppid is None:
            return None, "No parent PID was observed"
        parent = records.get(record.ppid)
        if parent is None:
            return None, "Parent was not present in this process snapshot"
        if record.created_at is None or parent.created_at is None:
            return None, "Parent identity is unverified because creation time is unavailable"
        if parent.created_at > record.created_at:
            return None, "Parent PID creation time is newer than the child; relationship rejected"
        return parent.identity, "Parent PID and creation time verified in this snapshot"

    def _attribute_workspace(
        self,
        *,
        cwd: str | None,
        cwd_status: str | None,
        argv: list[str] | None,
        process_name: str | None,
        executable: str | None,
    ) -> WorkspaceAttribution:
        direct_paths: list[_PathEvidence] = []
        evidence: list[str] = []
        matches: list[_WorkspaceMatch] = []
        errors: list[str] = []
        executable_dir = os.path.dirname(executable) if executable else None

        if cwd:
            direct_paths.append(_PathEvidence(cwd, "working directory", True))
        elif cwd_status:
            evidence.append(f"Working directory: {cwd_status}.")

        for path in _path_argument_evidence(process_name, argv):
            direct_paths.append(path)

        for path in direct_paths:
            match, error = _discover_workspace(
                path,
                cwd=cwd,
                executable=executable,
                max_ancestors=self.MAX_ANCESTORS,
            )
            if match is not None:
                matches.append(match)
                evidence.append(
                    f"{path.source} {path.path!r} resolves to {match.path!r} "
                    f"with marker(s): {', '.join(match.markers)}."
                )
            elif error:
                errors.append(error)
                evidence.append(f"{path.source} {path.path!r}: {error}")

        unique_roots: dict[str, _WorkspaceMatch] = {}
        for match in matches:
            unique_roots.setdefault(os.path.normcase(os.path.abspath(match.path)), match)

        if len(unique_roots) == 1:
            match = next(iter(unique_roots.values()))
            sources = tuple(sorted({item.source for item in matches}))
            markers = tuple(sorted({marker for item in matches for marker in item.markers}, key=str.casefold))
            unresolved_errors = [
                error for error in errors
                if "inside the runtime executable directory" not in error
            ]
            if unresolved_errors:
                return WorkspaceAttribution(
                    state="ambiguous",
                    path=None,
                    sources=tuple(sorted({item.source for item in direct_paths})),
                    markers=markers,
                    reason=(
                        "One path maps to a marked workspace, but another observed "
                        "path could not be resolved to confirm that both agree."
                    ),
                    evidence=tuple(evidence),
                )
            return WorkspaceAttribution(
                state="inferred",
                path=match.path,
                sources=sources,
                markers=markers,
                reason=(
                    "Workspace root inferred from observed "
                    + " and ".join(sources)
                    + f" and known project marker(s): {', '.join(markers)}."
                ),
                evidence=tuple(evidence),
            )
        if len(unique_roots) > 1:
            return WorkspaceAttribution(
                state="ambiguous",
                path=None,
                sources=tuple(sorted({item.source for item in matches})),
                markers=tuple(sorted({marker for item in matches for marker in item.markers}, key=str.casefold)),
                reason="Observed working-directory and launch-path evidence points to different marked roots.",
                evidence=tuple(evidence),
            )

        if direct_paths:
            reason = (
                "A direct path was observed, but no unambiguous project root was found."
                if not errors else
                "Workspace attribution remains uncertain because marker inspection was incomplete."
            )
            return WorkspaceAttribution(
                state="ambiguous",
                path=None,
                sources=tuple(sorted({item.source for item in direct_paths})),
                markers=(),
                reason=reason,
                evidence=tuple(evidence),
            )

        if not evidence and executable:
            evidence.append(
                "The executable path identifies a runtime binary; it is not used as workspace evidence."
            )
        if executable_dir:
            evidence.append("Runtime installation paths are excluded from workspace discovery.")
        return WorkspaceAttribution(
            state="unavailable",
            path=None,
            sources=(),
            markers=(),
            reason="Workspace origin could not be observed from a working directory or safe launch path.",
            evidence=tuple(evidence),
        )

    def retain(
        self,
        identities: set[ProcessIdentity],
        *,
        now: float,
        complete: bool = True,
    ) -> None:
        self._cache = {
            identity: value
            for identity, value in self._cache.items()
            if (not complete or identity in identities)
            and 0 <= now - value[0] <= self.cache_ttl_sec * 4
        }
        if len(self._cache) > self.MAX_CACHE_ENTRIES:
            oldest = sorted(self._cache.items(), key=lambda item: item[1][0])
            for identity, _value in oldest[:len(self._cache) - self.MAX_CACHE_ENTRIES]:
                self._cache.pop(identity, None)
