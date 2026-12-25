import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import { useClickOutside } from "../utils";

interface DropdownProps {
  label: ReactNode;
  title?: string;
  triggerClassName?: string;
  menuClassName?: string;
  dropdownId?: string;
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
  menuClassName,
  dropdownId,
  menuDown,
  resetOn,
  onOpenChange,
  children,
}: DropdownProps) {
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const closeOutside = useCallback(() => setOpen(false), []);

  const restoreFocus = useCallback(() => {
    const wrap = wrapRef.current;
    if (!wrap) {
      return;
    }
    const chatContainer = wrap.closest<HTMLElement>(".chat-view, .side-chat-view");
    if (chatContainer) {
      if (!wrap.closest(".platform-mobile")) {
        chatContainer.querySelector<HTMLElement>(".composer-textarea")?.focus({ preventScroll: true });
      }
      return;
    }
    const artifactsContainer = wrap.closest<HTMLElement>(".artifacts-view");
    if (artifactsContainer) {
      artifactsContainer.querySelector<HTMLElement>(".artifacts-body")?.focus({ preventScroll: true });
      return;
    }
    triggerRef.current?.focus({ preventScroll: true });
  }, []);

  const close = useCallback(() => {
    setOpen(false);
    requestAnimationFrame(restoreFocus);
  }, [restoreFocus]);

  useClickOutside(wrapRef, open, closeOutside);

  useEffect(() => {
    if (resetOn === false) {
      setOpen(false);
    }
  }, [resetOn]);

  useEffect(() => {
    onOpenChange?.(open);
  }, [open, onOpenChange]);

  useLayoutEffect(() => {
    if (!open) {
      return;
    }
    const menu = menuRef.current;
    if (!menu) {
      return;
    }
    const target =
      menu.querySelector<HTMLButtonElement>(".config-menu-item.active:not(:disabled)") ??
      menu.querySelector<HTMLButtonElement>(".config-menu-item:not(:disabled)");
    if (target) {
      target.focus({ preventScroll: true });
      target.scrollIntoView({ block: "nearest" });
    }
  }, [open]);

  const handleMenuKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      close();
      return;
    }
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp" && e.key !== "Home" && e.key !== "End") {
      return;
    }
    const menu = menuRef.current;
    if (!menu) {
      return;
    }
    const items = Array.from(
      menu.querySelectorAll<HTMLButtonElement>(".config-menu-item:not(:disabled)"),
    );
    if (items.length === 0) {
      return;
    }
    e.preventDefault();
    e.stopPropagation();
    const currentIdx = items.indexOf(document.activeElement as HTMLButtonElement);
    let nextIdx = 0;
    if (e.key === "Home") {
      nextIdx = 0;
    } else if (e.key === "End") {
      nextIdx = items.length - 1;
    } else if (e.key === "ArrowDown") {
      nextIdx = currentIdx < 0 ? 0 : (currentIdx + 1) % items.length;
    } else {
      nextIdx = currentIdx <= 0 ? items.length - 1 : currentIdx - 1;
    }
    items[nextIdx]?.focus();
  };

  return (
    <div className="config-dropdown" ref={wrapRef}>
      <button
        ref={triggerRef}
        type="button"
        className={`config-trigger${triggerClassName ? ` ${triggerClassName}` : ""}${open ? " open" : ""}`}
        data-dropdown={dropdownId}
        title={title}
        onClick={() => setOpen((o) => !o)}
      >
        {label}
      </button>
      {open && (
        <div
          ref={menuRef}
          className={`config-menu${menuDown ? " down" : ""}${menuClassName ? ` ${menuClassName}` : ""}`}
          onKeyDown={handleMenuKeyDown}
        >
          {children(close)}
        </div>
      )}
    </div>
  );
}
