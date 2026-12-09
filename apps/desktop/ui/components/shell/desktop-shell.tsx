import * as React from "react";

import { Button } from "../ui/button";
import { ChevronIcon, OrbitMark, ProcessIcon } from "../ui/icons";
import { cn } from "../../lib/cn";

export type DesktopSection = "overview" | "processes";

export interface DesktopShellProps {
  readonly activeSection?: DesktopSection;
  readonly onSelectSection?: (section: DesktopSection) => void;
  readonly children: React.ReactNode;
}

export function DesktopShell({
  activeSection = "processes",
  onSelectSection,
  children,
}: DesktopShellProps) {
  const [collapsed, setCollapsed] = React.useState(false);

  React.useEffect(() => {
    const media = window.matchMedia("(max-width: 1100px)");
    const update = () => setCollapsed(media.matches);
    update();
    media.addEventListener("change", update);
    return () => media.removeEventListener("change", update);
  }, []);

  return (
    <div className={`app-frame${collapsed ? " sidebar-is-collapsed" : ""}`}>
      <aside className={cn("sidebar", collapsed && "sidebar-collapsed")}>
        <div className="sidebar-brand">
          <OrbitMark className="orbit-mark" />
          <span className="sidebar-brand-name">ProcOrbit</span>
        </div>
        <Button
          className="sidebar-toggle"
          variant="quiet"
          size="icon"
          aria-label={collapsed ? "Expand sidebar" : "Collapse sidebar"}
          aria-expanded={!collapsed}
          onClick={() => setCollapsed((value) => !value)}
        >
          <ChevronIcon expanded={collapsed} className="icon-size" />
        </Button>
        <nav aria-label="Primary navigation" className="sidebar-nav">
          <button
            type="button"
            className={cn("sidebar-link", activeSection === "overview" && "sidebar-link-active")}
            aria-current={activeSection === "overview" ? "page" : undefined}
            aria-label="Overview"
            title="Overview"
            onClick={() => onSelectSection?.("overview")}
          >
            <OrbitMark className="icon-size" />
            <span>Overview</span>
          </button>
          <button
            type="button"
            className={cn("sidebar-link", activeSection === "processes" && "sidebar-link-active")}
            aria-current={activeSection === "processes" ? "page" : undefined}
            aria-label="Processes"
            title="Processes"
            onClick={() => onSelectSection?.("processes")}
          >
            <ProcessIcon className="icon-size" />
            <span>Processes</span>
          </button>
        </nav>
      </aside>
      <main className="workspace-main" id="process-explorer">
        {children}
      </main>
    </div>
  );
}
