import { useId } from "react";

export interface OrbitIndicatorProps {
  working: boolean;
  size?: number;
  className?: string;
}

export function OrbitIndicator({ working, size = 16, className }: OrbitIndicatorProps) {
  const id = useId().replace(/:/g, "");
  const maskId = `orbit-cut-${id}`;
  const glowId = `orbit-glow-${id}`;

  return (
    <svg
      className={className ? `orbit-indicator ${className}` : "orbit-indicator"}
      data-state={working ? "working" : "done"}
      width={size}
      height={size}
      viewBox="0 0 64 64"
      fill="none"
      aria-hidden="true"
    >
      <defs>
        <radialGradient id={glowId} cx="50%" cy="50%" r="50%">
          <stop offset="0%" stopColor="var(--green-neon)" stopOpacity="0.44" />
          <stop offset="55%" stopColor="var(--green-neon)" stopOpacity="0.14" />
          <stop offset="100%" stopColor="var(--green-neon)" stopOpacity="0" />
        </radialGradient>
        <mask id={maskId}>
          <rect width="64" height="64" fill="#ffffff" />
          <circle cx="32" cy="9" r="8.8" fill="#000000" />
        </mask>
      </defs>

      <g className="orbit-indicator-collapse">
        <g className="orbit-indicator-spin">
          <circle
            className="orbit-indicator-ring"
            cx="32"
            cy="32"
            r="23"
            strokeWidth="3.8"
            mask={`url(#${maskId})`}
          />
          <circle className="orbit-indicator-orbiter" cx="32" cy="9" r="5.6" />
        </g>
      </g>

      <circle className="orbit-indicator-glow" cx="32" cy="32" r="20" fill={`url(#${glowId})`} />
      <circle className="orbit-indicator-core" cx="32" cy="32" r="10.5" />
    </svg>
  );
}
