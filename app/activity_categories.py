from __future__ import annotations

import ntpath
import re

from process_classifier import (
    BROWSERS,
    DEVELOPMENT,
    DESKTOP,
    GAMES,
    JAVASCRIPT,
    PYTHON,
    SYSTEM,
    UNKNOWN,
)


ACTIVITY_CATEGORIES = (
    "Development & Runtimes",
    "Browsers & Web",
    "AI & Local Models",
    "Games & Launchers",
    "Creative & Media",
    "Communication",
    "Desktop & Utilities",
    "Background Services",
    "Windows & System",
    "Other / Unidentified",
)

_AI_NAMES = frozenset({
    "chatgpt", "jan", "lmstudio", "ollama", "ollama app", "llama-server",
    "llamacpp", "koboldcpp", "anythingllm", "comfyui", "vllm",
})
_BROWSER_NAMES = frozenset({"msedgewebview2", "steamwebhelper"})
_GAME_NAMES = frozenset({"steamservice", "steamwebhelper", "steam", "steamwebhelper.exe"})
_CREATIVE_NAMES = frozenset({
    "photoshop", "photoshop.exe", "premiere", "premiere.exe", "afterfx",
    "afterfx.exe", "illustrator", "illustrator.exe", "blender", "blender.exe",
    "resolve", "davinciresolve", "obs64", "obs64.exe", "audacity",
    "audacity.exe", "vlc", "vlc.exe", "krita", "gimp",
})
_COMMUNICATION_NAMES = frozenset({
    "teams", "teams.exe", "slack", "slack.exe", "discord", "discord.exe",
    "zoom", "zoom.exe", "skype", "skype.exe", "telegram", "telegram.exe",
    "whatsapp", "whatsapp.exe",
})
_SERVICE_NAMES = frozenset({
    "postgres", "postgres.exe", "redis-server", "redis-server.exe", "mongod",
    "mongod.exe", "mysqld", "mysqld.exe", "docker", "docker.exe",
})


def _name_tokens(sample) -> set[str]:
    values = {sample.name, sample.executable}
    result = set()
    for value in values:
        if not value:
            continue
        name = ntpath.basename(str(value)).casefold()
        result.add(name)
        result.add(name.removesuffix(".exe"))
    return result


def _description_tokens(description: str | None) -> set[str]:
    if not description:
        return set()
    return {
        token.removesuffix(".exe")
        for token in re.findall(r"[a-z0-9]+(?:\.exe)?", description.casefold())
    }


def map_activity_category(sample, *, application_description: str | None = None) -> str:
    """Map known process evidence to a display group; unknown remains explicit."""
    tokens = _name_tokens(sample)
    description = (application_description or "").casefold().strip()
    combined = tokens | _description_tokens(description)
    if description:
        combined.add(description)

    if sample.category in {PYTHON, JAVASCRIPT, DEVELOPMENT}:
        return "Development & Runtimes"
    if sample.category == GAMES or tokens & _GAME_NAMES:
        return "Games & Launchers"
    if sample.category == BROWSERS or tokens & _BROWSER_NAMES:
        return "Browsers & Web"
    if sample.category == SYSTEM:
        return "Windows & System"
    if sample.parent_name and ntpath.basename(sample.parent_name).casefold() == "services.exe":
        return "Background Services"
    if tokens & _SERVICE_NAMES:
        return "Background Services"
    if tokens & _AI_NAMES:
        return "AI & Local Models"
    if tokens & _CREATIVE_NAMES:
        return "Creative & Media"
    if tokens & _COMMUNICATION_NAMES:
        return "Communication"
    # Version-resource descriptions are weaker than explicit process-classifier
    # evidence. Use them only to refine generic or unidentified desktop apps.
    if sample.category in {UNKNOWN, DESKTOP}:
        if combined & _AI_NAMES:
            return "AI & Local Models"
        if combined & _CREATIVE_NAMES:
            return "Creative & Media"
        if combined & _COMMUNICATION_NAMES:
            return "Communication"
        if combined & _GAME_NAMES:
            return "Games & Launchers"
        if combined & _BROWSER_NAMES:
            return "Browsers & Web"
        if combined & _SERVICE_NAMES:
            return "Background Services"
    if sample.category == DESKTOP:
        return "Desktop & Utilities"
    if sample.category == UNKNOWN:
        return "Other / Unidentified"
    return "Other / Unidentified"


def category_explanation(
    sample,
    category: str,
    application_description: str | None = None,
) -> str:
    """Return concise evidence text; category mapping is not an authenticity claim."""
    tokens = _name_tokens(sample)
    if category == "Background Services" and sample.parent_name:
        if ntpath.basename(sample.parent_name).casefold() == "services.exe":
            return f"Grouped from observed parent process {sample.parent_name}."
    if category == "Background Services" and tokens & _SERVICE_NAMES:
        return "Matched an explicit background-service process name."
    if category == "Games & Launchers" and tokens & _GAME_NAMES:
        return "Matched an explicit game or launcher process name."
    if category == "Browsers & Web" and tokens & _BROWSER_NAMES:
        return "Matched an explicit browser or web-runtime process name."
    if category == "AI & Local Models" and tokens & _AI_NAMES:
        return "Matched an explicit AI application or local-model process name."
    if category == "Creative & Media" and tokens & _CREATIVE_NAMES:
        return "Matched an explicit creative or media application process name."
    if category == "Communication" and tokens & _COMMUNICATION_NAMES:
        return "Matched an explicit communication application process name."
    if application_description and map_activity_category(sample) != category:
        return "Grouped using local executable file-description text; authenticity is not verified."
    return f"Grouped from the observed process category: {sample.category or UNKNOWN}."
