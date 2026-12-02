import * as React from "react";

import { cn } from "../../lib/cn";

export function Input({ className, type = "text", ...props }: React.ComponentProps<"input">) {
  return (
    <input
      data-slot="input"
      type={type}
      className={cn(
        "h-10 w-full min-w-0 rounded-lg border border-border bg-surface px-3 text-sm text-text outline-none placeholder:text-muted disabled:cursor-not-allowed disabled:opacity-60 focus-visible:border-focus focus-visible:ring-2 focus-visible:ring-focus/35",
        className,
      )}
      {...props}
    />
  );
}
