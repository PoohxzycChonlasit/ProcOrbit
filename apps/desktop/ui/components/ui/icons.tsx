import * as React from "react";

type IconProps = React.SVGProps<SVGSVGElement>;

export function OrbitMark(props: IconProps) {
  return (
    <svg aria-hidden="true" viewBox="0 0 32 32" fill="none" {...props}>
      <circle cx="16" cy="16" r="9.25" stroke="currentColor" strokeWidth="1.6" />
      <ellipse cx="16" cy="16" rx="14" ry="5.7" stroke="currentColor" strokeWidth="1.4" transform="rotate(-32 16 16)" />
      <circle cx="23.5" cy="9" r="2.2" fill="currentColor" />
    </svg>
  );
}

export function ProcessIcon(props: IconProps) {
  return (
    <svg aria-hidden="true" viewBox="0 0 20 20" fill="none" {...props}>
      <rect x="3" y="3" width="14" height="4" rx="1" stroke="currentColor" strokeWidth="1.4" />
      <rect x="3" y="9" width="14" height="4" rx="1" stroke="currentColor" strokeWidth="1.4" />
      <rect x="3" y="15" width="14" height="2" rx="1" fill="currentColor" />
    </svg>
  );
}

export function SearchIcon(props: IconProps) {
  return (
    <svg aria-hidden="true" viewBox="0 0 20 20" fill="none" {...props}>
      <circle cx="8.7" cy="8.7" r="5.7" stroke="currentColor" strokeWidth="1.5" />
      <path d="m13 13 4 4" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
    </svg>
  );
}

export function ReloadIcon(props: IconProps) {
  return (
    <svg aria-hidden="true" viewBox="0 0 20 20" fill="none" {...props}>
      <path d="M16 9a6.1 6.1 0 0 0-10.6-3L4 7.5M4 4v3.5h3.5M4 11a6.1 6.1 0 0 0 10.6 3L16 12.5M16 16v-3.5h-3.5" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

export function ChevronIcon({ expanded = false, ...props }: IconProps & { readonly expanded?: boolean }) {
  return (
    <svg aria-hidden="true" viewBox="0 0 20 20" fill="none" {...props}>
      {expanded
        ? <path d="m12 4-6 6 6 6" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
        : <path d="m8 4 6 6-6 6" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />}
    </svg>
  );
}

export function CloseIcon(props: IconProps) {
  return (
    <svg aria-hidden="true" viewBox="0 0 20 20" fill="none" {...props}>
      <path d="m5 5 10 10M15 5 5 15" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
    </svg>
  );
}
