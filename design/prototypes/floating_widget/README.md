# ProcOrbit Floating Quick Widget — Design Prototype

This isolated prototype tests one product idea: a compact, tray-style entry point into **running workspaces, process origin, and recent activity**. It is not a Task Manager replacement and is not production UI.

> **All workspace names, folders, process names, launch chains, durations, counts, and activity in this prototype are synthetic.** No live process information is collected or attributed. The prototype has no tray registration, global hotkey, persistence, or process-control action.

## Run it

Use an environment that already has the workspace's declared PySide6 dependency:

```powershell
python -B .\design\prototypes\floating_widget\prototype.py
python -B .\design\prototypes\floating_widget\prototype.py --expanded --origin procorbit
python -B .\design\prototypes\floating_widget\prototype.py --backend widgets --expanded --origin procorbit
```

The default is an interactive Qt Quick/QML top-level window. `--backend widgets` opens the comparison implementation using PySide6 Widgets. `--origin` opens a synthetic origin detail. The frameless, topmost window is only a design preview; it does not register itself with the real system tray.

Run the bounded Qt interaction and profiling checks with:

```powershell
python -B .\design\prototypes\floating_widget\verify_prototype.py
```

That command uses Qt's offscreen platform and software Quick renderer, exercises both backends, writes the rendered PNGs below, and launches six short profile children that close themselves. It does not launch a persistent window.

## Rendered evidence

The images were captured from real Qt windows using the offscreen software renderer. They establish layout and rendering behavior in that environment, not native Windows compositor, GPU, tray, or desktop acceptance.

### Compact

![Compact ProcOrbit floating widget](evidence/floating-widget-compact.png)

### Expanded QML, with synthetic origin details

![Expanded QML ProcOrbit floating widget](evidence/floating-widget-expanded-origin.png)

### Expanded QML, default workspace list

![Expanded ProcOrbit workspace list](evidence/floating-widget-expanded.png)

### Expanded Widgets comparison

![Expanded Widgets ProcOrbit floating widget](evidence/floating-widget-widgets-reference.png)

## Design research

### Official guidance

- [Linear's March 2026 interface refresh](https://linear.app/changelog/2026-03-12-ui-refresh) and [design-process notes](https://linear.app/now/behind-the-latest-design-refresh) describe stronger hierarchy, reduced decorative icon/color treatments, and quieter navigation.
- Raycast's [search bar](https://manual.raycast.com/search-bar), [settings](https://manual.raycast.com/settings), and [keyboard shortcut](https://manual.raycast.com/keyboard-shortcuts) guidance supports a search-first launcher, compact presentation, and keyboard-driven navigation.
- [Fluent 2 materials](https://fluent2.microsoft.design/material) distinguishes solid, acrylic, mica, and smoke materials; its guidance assigns translucent acrylic to transient surfaces and mica to persistent app surfaces.
- Apple's [Liquid Glass overview](https://developer.apple.com/documentation/TechnologyOverviews/liquid-glass) and [WWDC25 session](https://developer.apple.com/videos/play/wwdc2025/219/) emphasize hierarchy, consistency, and separating controls from content. This prototype borrows those principles, not Apple's platform-specific material treatment.
- Google's [Material 3 Expressive guidance](https://developer.android.com/design/ui/wear/guides/get-started/levels-expression?hl=en) and [official introduction](https://android-developers.googleblog.com/2025/05/whats-new-in-wear-os-6.html) use motion, typography, shape, and responsive layout to express hierarchy. That system is mobile/wearable-oriented, so its values are adapted cautiously for a dense Windows desktop surface.
- Qt's [UI technology overview](https://doc.qt.io/qt-6/topics-ui.html), [Quick performance guidance](https://doc.qt.io/qt-6/qtquick-performance.html), [QQuickWidget tradeoffs](https://doc.qt.io/qt-6.11/qquickwidget.html), [accessibility overview](https://doc.qt.io/qt-6/accessible.html), and [QPropertyAnimation](https://doc.qt.io/qt-6/qpropertyanimation.html) informed the bounded implementation and test choices.

### Observed patterns, design choices, and hypotheses

**Observed product patterns:** Linear favors a quieter shell around high-signal content. Raycast makes search and keyboard interaction central to its launcher. These observations inform the widget's compact summary, focused search, and workspace list; they do not claim ProcOrbit has equivalent product behavior.

**Subjective choices:** keep the owner-approved charcoal and emerald identity; use an opaque charcoal surface with restrained green borders; group process summaries under folders; show launch chain and executable/source path only after origin inspection; make recent activity a single preview row. Avoid blur and continuous glow to preserve readability and keep the surface inexpensive.

**Hypotheses to validate natively:** QML may make a future floating surface easier to animate and tune, while Widgets may fit the existing desktop application more naturally and use less memory. This prototype's software-rendered measurements are only an initial comparison. Native compositor behavior and a combined production process still need measurement.

## Visual specification

| Token | Value | Use |
|---|---|---|
| Main surface | `#111715` | Opaque widget surface |
| Raised surface | `#171F1B` | Search and workspace cards |
| Emerald | `#54E0A6` | Brand mark and primary status accent |
| Soft emerald | `#A6F0CB` | Emphasized duration/count text |
| Primary text | `#F1F5F2` | Workspace names and key values |
| Secondary text | `#A8B5AD` | Process names and supporting details |
| Tertiary text | `#82928A` | Paths and section labels |
| Border | `#2A3932` | Subtle panel edges |

- **Typography:** Segoe UI for interface text; Consolas for paths and durations. The compact visual hierarchy ranges from 8 px eyebrow text to 20 px summary values. Small labels should be checked at Windows display scaling before production use.
- **Spacing:** 4 px base, with 7–19 px gaps and 12–19 px internal padding.
- **Shape:** 8 px control, 11–13 px panel, 23 px outer-window radii.
- **Elevation:** rely on opaque tonal layers and one-pixel borders; no heavy shadow or blur stack.
- **Icons:** static emerald/gray line icons drawn locally with QML Canvas and QPainter. No third-party icon font, downloaded artwork, or bundled typeface is used.

The provided approved concept images were not available as source files in this workspace, so the screenshots are a qualitative direction check rather than a pixel-match comparison.

## Motion, interaction, and accessibility

- Expand/collapse uses a short eased geometry transition; content fades and origin rows resize only when their state changes. Hover feedback is brief. There are no perpetual animations.
- `Ctrl+Shift+M` toggles reduced motion in the prototype. With it enabled, transitions are removed and geometry changes immediately. A production surface should also follow the operating system's reduced-motion setting.
- Expanding moves keyboard focus to search. Tab and Shift+Tab move between search and the expansion control. Search covers workspace name, folder, process name, launch text, and the synthetic source path.
- Escape clears a non-empty query first, then collapses the expanded view, then closes the compact preview.
- Search and origin controls have accessible names/descriptions; keyboard focus has a visible treatment. Color is not the only way to identify the workspace or action.
- The synthetic origin detail distinguishes folder, launch chain, and entry/source path. It is intentionally labeled `SYNTHETIC`.

## Widgets vs Qt Quick/QML

The comparison uses two small, separate Python processes. Each backend renders the same synthetic concept. The QML path uses a top-level `QQuickWindow` (not an embedded `QQuickWidget`), so the result does not include the extra render pass and threaded-render-loop tradeoffs documented for `QQuickWidget`.

**Measurements on this host:** three profile runs per backend, Python 3.12 and PySide6/Qt 6.12.0, Qt offscreen platform, Qt Quick software renderer, 3.5 seconds of idle sampling per child. The profile captures a frame after a fixed startup delay; `render probe` is the measured time to that forced frame capture, not a claim about the exact first compositor paint. `launch to READY` also includes process-start and redirector overhead. RSS sums the venv redirector and the actual Qt Python process. CPU is process CPU as a percentage of one core, sampled only during the short idle window.

| Metric (median of 3) | Widgets | Qt Quick/QML | Interpretation |
|---|---:|---:|---|
| Startup to forced render probe | 228 ms | 316 ms | QML was about 88 ms slower in this isolated offscreen run. |
| Parent launch to `READY` | 522 ms | 617 ms | Includes process launch and the venv Python redirector. |
| Total RSS at readiness | 52.9 MiB | 66.9 MiB | QML used about 14.0 MiB more in these separate processes. |
| Qt Python process RSS | 48.2 MiB | 62.2 MiB | Excludes the small venv redirector. |
| Idle CPU | 0.00% | 0.00% | Short-window medians. Widgets samples were 0.00–0.41%; QML samples were 0.00–0.47%. These short idle windows do not establish a meaningful CPU difference. |

**Visual and maintenance assessment:** QML currently has finer control over compact/expanded layout and its state transitions. The Widgets implementation uses familiar controls and fits the production application's existing PySide6 architecture more directly. The screenshots show both are feasible; QML is the stronger visual prototype, while Widgets is the lower-change production path.

**Limitations:** software/offscreen rendering cannot measure Direct3D/OpenGL GPU use, Windows compositor smoothness, native text rasterization, minimized behavior, or physical screen latency. The runs are small-sample prototype checks, not a benchmark of the production application. Because the existing app already loads Qt, standalone process RSS overstates the incremental cost of adding QML in-process; actual incremental module memory and startup impact remain unmeasured.

## Recommendation

Keep the production UI on PySide6 Widgets while applying the visual tokens and hierarchy incrementally. Do not rewrite the main window. If the owner prefers the QML motion and detail for the Floating Quick Widget, run one native Windows acceptance/profile mission for a QML top-level window integrated into the actual app process. Adopt it only if native startup, idle CPU/RSS, focus/accessibility, and DPI behavior meet owner-set limits. Until then, this prototype demonstrates visual and interaction feasibility only; it does not establish product readiness or live attribution capability.
