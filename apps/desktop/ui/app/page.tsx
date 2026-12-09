"use client";

import * as React from "react";

import { DesktopShell } from "../components/shell/desktop-shell";
import type { DesktopSection } from "../components/shell/desktop-shell";
import { ProcessExplorer } from "../features/process-explorer/process-explorer";

export default function HomePage() {
  const [activeSection, setActiveSection] = React.useState<DesktopSection>("overview");

  return (
    <DesktopShell activeSection={activeSection} onSelectSection={setActiveSection}>
      <ProcessExplorer activeSection={activeSection} onSelectSection={setActiveSection} />
    </DesktopShell>
  );
}
