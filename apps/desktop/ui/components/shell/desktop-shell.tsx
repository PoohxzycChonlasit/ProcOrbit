import * as React from "react";

import { Button } from "../ui/button";
import { ChevronIcon, OrbitMark, ProcessIcon } from "../ui/icons";
import { cn } from "../../lib/cn";

export interface DesktopShellProps {
  readonly children: React.ReactNode;
}

export function DesktopShell({ children }: DesktopShellProps) {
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
          <a className="sidebar-link" href="#process-explorer" aria-current="page" aria-label="Process Explorer" title="Process Explorer">
            <ProcessIcon className="icon-size" />
            <span>Process Explorer</span>
          </a>
        </nav>
        <p className="sidebar-footnote">Local fixture · read only</p>
      </aside>
      <main className="workspace-main" id="process-explorer">
        {children}
      </main>
    </div>
  );
}
