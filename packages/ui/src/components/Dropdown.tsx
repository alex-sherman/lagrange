import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { useClickOutside } from "../utils";

interface DropdownProps {
  label: ReactNode;
  title?: string;
  triggerClassName?: string;
  menuDown?: boolean;
  /** Optional external close signal (e.g. parent panel closed). */
  resetOn?: unknown;
  onOpenChange?: (open: boolean) => void;
  children: (close: () => void) => ReactNode;
}

export function Dropdown({
  label,
  title,
  triggerClassName,
  menuDown,
  resetOn,
  onOpenChange,
  children,
}: DropdownProps) {
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const close = useCallback(() => setOpen(false), []);

  useClickOutside(wrapRef, open, close);

  useEffect(() => {
    if (resetOn === false) {
      setOpen(false);
    }
  }, [resetOn]);

  useEffect(() => {
    onOpenChange?.(open);
  }, [open, onOpenChange]);

  return (
    <div className="config-dropdown" ref={wrapRef}>
      <button
        type="button"
        className={`config-trigger${triggerClassName ? ` ${triggerClassName}` : ""}${open ? " open" : ""}`}
        title={title}
        onClick={() => setOpen((o) => !o)}
      >
        {label}
      </button>
      {open && <div className={`config-menu${menuDown ? " down" : ""}`}>{children(close)}</div>}
    </div>
  );
}
