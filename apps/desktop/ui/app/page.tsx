"use client";

import { DesktopShell } from "../components/shell/desktop-shell";
import { ProcessExplorer } from "../features/process-explorer/process-explorer";

export default function HomePage() {
  return (
    <DesktopShell>
      <ProcessExplorer />
    </DesktopShell>
  );
}
