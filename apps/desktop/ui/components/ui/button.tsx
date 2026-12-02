import * as React from "react";

import { cn } from "../../lib/cn";

type ButtonVariant = "primary" | "quiet" | "outline";
type ButtonSize = "small" | "normal" | "icon";

export interface ButtonProps extends React.ComponentProps<"button"> {
  readonly variant?: ButtonVariant;
  readonly size?: ButtonSize;
}

const variantClasses: Record<ButtonVariant, string> = {
  primary: "bg-text text-canvas hover:bg-white",
  quiet: "bg-transparent text-muted hover:bg-elevated hover:text-text",
  outline: "border border-border bg-surface text-text hover:border-muted",
};

const sizeClasses: Record<ButtonSize, string> = {
  small: "min-h-8 rounded-md px-2.5 text-xs",
  normal: "min-h-10 rounded-lg px-3 text-sm",
  icon: "size-9 rounded-md p-0",
};

export function Button({
  className,
  variant = "outline",
  size = "normal",
  type = "button",
  ...props
}: ButtonProps) {
  return (
    <button
      data-slot="button"
      data-variant={variant}
      data-size={size}
      className={cn(
        "inline-flex shrink-0 items-center justify-center gap-2 font-medium outline-none disabled:cursor-not-allowed disabled:opacity-50 focus-visible:ring-2 focus-visible:ring-focus focus-visible:ring-offset-2 focus-visible:ring-offset-canvas",
        variantClasses[variant],
        sizeClasses[size],
        className,
      )}
      type={type}
      {...props}
    />
  );
}
