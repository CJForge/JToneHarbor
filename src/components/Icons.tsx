import type { SVGProps } from "react";

type IconProps = SVGProps<SVGSVGElement> & { size?: number };

function base({ size = 16, ...rest }: IconProps) {
  return {
    width: size,
    height: size,
    viewBox: "0 0 24 24",
    fill: "none",
    stroke: "currentColor",
    strokeWidth: 1.7,
    strokeLinecap: "round" as const,
    strokeLinejoin: "round" as const,
    "aria-hidden": true,
    focusable: false,
    ...rest,
  };
}

export function RingMark({ size = 18 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" aria-hidden="true" focusable="false">
      <circle cx="12" cy="12" r="8.6" fill="none" stroke="currentColor" strokeWidth="2.6" />
      <circle cx="17.3" cy="6.7" r="2.5" fill="var(--signal)" />
    </svg>
  );
}

export function PlayIcon({ size = 14, ...rest }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" aria-hidden="true" focusable="false" {...rest}>
      <path d="M7.5 4.8 19 12 7.5 19.2Z" fill="currentColor" />
    </svg>
  );
}

export function PauseIcon({ size = 14, ...rest }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" aria-hidden="true" focusable="false" {...rest}>
      <rect x="6.2" y="5" width="4.2" height="14" rx="0.8" fill="currentColor" />
      <rect x="13.6" y="5" width="4.2" height="14" rx="0.8" fill="currentColor" />
    </svg>
  );
}

export function RefreshIcon({ size = 15 }: IconProps) {
  return <svg {...base({ size })}><path d="M20 10a8 8 0 0 0-14-3L4 9m0-5v5h5M4 14a8 8 0 0 0 14 3l2-2m0 5v-5h-5" /></svg>;
}

export function LoopIcon({ size = 16 }: IconProps) {
  return (
    <svg {...base({ size })}>
      <path d="M17 3.5 20 6.5 17 9.5" />
      <path d="M4 11.5V10a3.5 3.5 0 0 1 3.5-3.5H20" />
      <path d="M7 20.5 4 17.5 7 14.5" />
      <path d="M20 12.5V14a3.5 3.5 0 0 1-3.5 3.5H4" />
    </svg>
  );
}

export function UndoIcon({ size = 16 }: IconProps) {
  return (
    <svg {...base({ size })}>
      <path d="M9 5 4 10l5 5" />
      <path d="M4 10h10.2a5.2 5.2 0 0 1 0 10.4H11" />
    </svg>
  );
}

export function RedoIcon({ size = 16 }: IconProps) {
  return (
    <svg {...base({ size })}>
      <path d="m15 5 5 5-5 5" />
      <path d="M20 10H9.8a5.2 5.2 0 0 0 0 10.4H13" />
    </svg>
  );
}

export function MinusIcon({ size = 14 }: IconProps) {
  return (
    <svg {...base({ size })}>
      <path d="M5 12h14" />
    </svg>
  );
}

export function PlusIcon({ size = 14 }: IconProps) {
  return (
    <svg {...base({ size })}>
      <path d="M12 5v14M5 12h14" />
    </svg>
  );
}

export function CheckIcon({ size = 14 }: IconProps) {
  return (
    <svg {...base({ size, strokeWidth: 2 })}>
      <path d="m4.5 12.6 5 5 10-11" />
    </svg>
  );
}

export function ChevronIcon({ size = 10 }: IconProps) {
  return (
    <svg {...base({ size, strokeWidth: 1.8 })}>
      <path d="m6 9 6 6 6-6" />
    </svg>
  );
}
