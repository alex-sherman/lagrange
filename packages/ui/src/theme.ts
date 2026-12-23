import { useCallback, useEffect, useState } from "react";
import { readStorage, writeStorage } from "./utils";

export type ThemeId =
  | "default"
  | "minimal-dark"
  | "minimal-light"
  | "minimal-warm"
  | "minimal-auto";
export type ResolvedTheme = "default" | "minimal-dark" | "minimal-light" | "minimal-warm";
export type MinimalFontId =
  | "literata"
  | "stix"
  | "source-serif"
  | "eb-garamond"
  | "ibm-plex-serif"
  | "newsreader"
  | "ibm-plex-sans"
  | "ibm-plex-mono";

export interface ThemeOption {
  id: ThemeId;
  label: string;
  description: string;
}

export interface MinimalFontOption {
  id: MinimalFontId;
  label: string;
  description: string;
}

export const DEFAULT_ACCENT_COLOR = "#56d760";

export const MINIMAL_FONT_OPTIONS: readonly MinimalFontOption[] = [
  {
    id: "literata",
    label: "Literata (Bookerly)",
    description: "Warm e-reader book serif (uses Bookerly if installed, otherwise Literata)",
  },
  {
    id: "stix",
    label: "STIX Two Text",
    description: "Academic / mathematical paper typesetting (LaTeX & journal feel)",
  },
  {
    id: "source-serif",
    label: "Source Serif 4",
    description: "Crisp modern transitional serif with high screen legibility",
  },
  {
    id: "eb-garamond",
    label: "EB Garamond",
    description: "Classic Renaissance book typography, refined and literary",
  },
  {
    id: "ibm-plex-serif",
    label: "IBM Plex Serif",
    description: "Engineered contemporary serif with crisp strokes on dark backgrounds",
  },
  {
    id: "newsreader",
    label: "Newsreader",
    description: "Editorial news & longform optical-size serif",
  },
  {
    id: "ibm-plex-sans",
    label: "IBM Plex Sans",
    description: "Crisp Swiss neo-grotesque sans-serif, zero ornament",
  },
  {
    id: "ibm-plex-mono",
    label: "IBM Plex Mono",
    description: "Pure monospace typeset, clean technical minimalism",
  },
];

export const THEME_OPTIONS: readonly ThemeOption[] = [
  {
    id: "default",
    label: "Lagrange (Default)",
    description: "Warm dark charcoal with configurable highlight color",
  },
  {
    id: "minimal-dark",
    label: "Minimal — Noir (White on Black)",
    description: "Pure black, crisp white ink, editorial serif typography",
  },
  {
    id: "minimal-light",
    label: "Minimal — Paper (Black on White)",
    description: "Pure white, deep black ink, editorial typography",
  },
  {
    id: "minimal-warm",
    label: "Minimal — Warm Paper",
    description: "Warm sepia parchment with rich umber ink",
  },
  {
    id: "minimal-auto",
    label: "Minimal — Auto (System)",
    description: "Follows system light/dark mode in monochrome",
  },
];

const THEME_STORAGE_KEY = "lagrange:theme";
const ACCENT_STORAGE_KEY = "lagrange:accent";
const FONT_STORAGE_KEY = "lagrange:minimalFont";
const FONT_SIZE_DELTA_KEY = "lagrange:fontSizeDelta";
const SIDEBAR_FONT_SIZE_DELTA_KEY = "lagrange:sidebarFontSizeDelta";

export const FONT_SIZE_DELTA_MIN = -3;
export const FONT_SIZE_DELTA_MAX = 6;

const THEME_COLORS: Record<ResolvedTheme, string> = {
  default: "#111212",
  "minimal-dark": "#111111",
  "minimal-light": "#ffffff",
  "minimal-warm": "#f9f0db",
};

export function isThemeId(value: string | null): value is ThemeId {
  return (
    value === "default" ||
    value === "minimal-dark" ||
    value === "minimal-light" ||
    value === "minimal-warm" ||
    value === "minimal-auto"
  );
}

export function isHexColor(value: string | null): value is string {
  return typeof value === "string" && /^#[0-9a-fA-F]{6}$/.test(value);
}

export function isMinimalFontId(value: string | null): value is MinimalFontId {
  return MINIMAL_FONT_OPTIONS.some((opt) => opt.id === value);
}

export function getStoredTheme(): ThemeId {
  const raw = readStorage(localStorage, THEME_STORAGE_KEY);
  return isThemeId(raw) ? raw : "default";
}

export function getStoredAccent(): string {
  const raw = readStorage(localStorage, ACCENT_STORAGE_KEY);
  return isHexColor(raw) ? raw.toLowerCase() : DEFAULT_ACCENT_COLOR;
}

export function applyAccent(hex: string): void {
  const root = document.documentElement;
  const normalized = isHexColor(hex) ? hex.toLowerCase() : DEFAULT_ACCENT_COLOR;
  if (normalized === DEFAULT_ACCENT_COLOR) {
    root.style.removeProperty("--accent");
  } else {
    root.style.setProperty("--accent", normalized);
  }
}

export function getStoredMinimalFont(): MinimalFontId {
  const raw = readStorage(localStorage, FONT_STORAGE_KEY);
  return isMinimalFontId(raw) ? raw : "literata";
}

export function applyMinimalFont(id: MinimalFontId): void {
  document.documentElement.dataset.font = id;
}

export function clampFontSizeDelta(value: number): number {
  if (!Number.isFinite(value)) {
    return 0;
  }
  return Math.max(FONT_SIZE_DELTA_MIN, Math.min(FONT_SIZE_DELTA_MAX, Math.round(value)));
}

export function getStoredFontSizeDelta(key = FONT_SIZE_DELTA_KEY): number {
  const raw = readStorage(localStorage, key);
  return raw !== null ? clampFontSizeDelta(Number(raw)) : 0;
}

export function applyFontSizeDelta(delta: number, cssVar = "--font-size-delta"): void {
  const clamped = clampFontSizeDelta(delta);
  if (clamped === 0) {
    document.documentElement.style.removeProperty(cssVar);
  } else {
    document.documentElement.style.setProperty(cssVar, `${clamped}px`);
  }
}

export function resolveTheme(id: ThemeId): ResolvedTheme {
  if (id === "minimal-auto") {
    const prefersLight =
      typeof window !== "undefined" &&
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-color-scheme: light)").matches;
    return prefersLight ? "minimal-light" : "minimal-dark";
  }
  return id;
}

export function applyTheme(id: ThemeId): ResolvedTheme {
  const resolved = resolveTheme(id);
  const root = document.documentElement;
  if (resolved === "default") {
    delete root.dataset.theme;
  } else {
    root.dataset.theme = resolved;
  }
  root.style.colorScheme =
    resolved === "minimal-light" || resolved === "minimal-warm" ? "light" : "dark";

  const meta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
  if (meta) {
    meta.content = THEME_COLORS[resolved];
  }
  return resolved;
}

export function useTheme(): {
  theme: ThemeId;
  resolvedTheme: ResolvedTheme;
  setTheme: (next: ThemeId) => void;
  cycleTheme: () => void;
  accent: string;
  setAccent: (next: string) => void;
  minimalFont: MinimalFontId;
  setMinimalFont: (next: MinimalFontId) => void;
  cycleMinimalFont: () => void;
  fontSizeDelta: number;
  setFontSizeDelta: (delta: number) => void;
  stepFontSizeDelta: (step: number) => void;
  sidebarFontSizeDelta: number;
  setSidebarFontSizeDelta: (delta: number) => void;
  stepSidebarFontSizeDelta: (step: number) => void;
} {
  const [theme, setThemeState] = useState<ThemeId>(getStoredTheme);
  const [resolvedTheme, setResolvedTheme] = useState<ResolvedTheme>(() =>
    resolveTheme(getStoredTheme()),
  );
  const [accent, setAccentState] = useState<string>(getStoredAccent);
  const [minimalFont, setMinimalFontState] = useState<MinimalFontId>(getStoredMinimalFont);
  const [fontSizeDelta, setFontSizeDeltaState] = useState<number>(() =>
    getStoredFontSizeDelta(FONT_SIZE_DELTA_KEY),
  );
  const [sidebarFontSizeDelta, setSidebarFontSizeDeltaState] = useState<number>(() =>
    getStoredFontSizeDelta(SIDEBAR_FONT_SIZE_DELTA_KEY),
  );

  useEffect(() => {
    setResolvedTheme(applyTheme(theme));
    if (theme !== "minimal-auto" || typeof window.matchMedia !== "function") {
      return;
    }
    const mql = window.matchMedia("(prefers-color-scheme: light)");
    const onChange = () => {
      setResolvedTheme(applyTheme("minimal-auto"));
    };
    mql.addEventListener("change", onChange);
    return () => mql.removeEventListener("change", onChange);
  }, [theme]);

  useEffect(() => {
    applyAccent(accent);
  }, [accent]);

  useEffect(() => {
    applyMinimalFont(minimalFont);
  }, [minimalFont]);

  useEffect(() => {
    applyFontSizeDelta(fontSizeDelta, "--font-size-delta");
  }, [fontSizeDelta]);

  useEffect(() => {
    applyFontSizeDelta(sidebarFontSizeDelta, "--sidebar-font-size-delta");
  }, [sidebarFontSizeDelta]);

  const setTheme = useCallback((next: ThemeId) => {
    writeStorage(localStorage, THEME_STORAGE_KEY, next);
    setThemeState(next);
  }, []);

  const cycleTheme = useCallback(() => {
    setThemeState((prev) => {
      const idx = THEME_OPTIONS.findIndex((t) => t.id === prev);
      const next = THEME_OPTIONS[(idx + 1) % THEME_OPTIONS.length]!.id;
      writeStorage(localStorage, THEME_STORAGE_KEY, next);
      return next;
    });
  }, []);

  const setAccent = useCallback((next: string) => {
    const normalized = isHexColor(next) ? next.toLowerCase() : DEFAULT_ACCENT_COLOR;
    writeStorage(localStorage, ACCENT_STORAGE_KEY, normalized);
    setAccentState(normalized);
  }, []);

  const setMinimalFont = useCallback((next: MinimalFontId) => {
    writeStorage(localStorage, FONT_STORAGE_KEY, next);
    setMinimalFontState(next);
  }, []);

  const cycleMinimalFont = useCallback(() => {
    setMinimalFontState((prev) => {
      const idx = MINIMAL_FONT_OPTIONS.findIndex((f) => f.id === prev);
      const next = MINIMAL_FONT_OPTIONS[(idx + 1) % MINIMAL_FONT_OPTIONS.length]!.id;
      writeStorage(localStorage, FONT_STORAGE_KEY, next);
      return next;
    });
  }, []);

  const setFontSizeDelta = useCallback((delta: number) => {
    const next = clampFontSizeDelta(delta);
    writeStorage(localStorage, FONT_SIZE_DELTA_KEY, String(next));
    setFontSizeDeltaState(next);
  }, []);

  const stepFontSizeDelta = useCallback((step: number) => {
    setFontSizeDeltaState((prev) => {
      const next = clampFontSizeDelta(prev + step);
      writeStorage(localStorage, FONT_SIZE_DELTA_KEY, String(next));
      return next;
    });
  }, []);

  const setSidebarFontSizeDelta = useCallback((delta: number) => {
    const next = clampFontSizeDelta(delta);
    writeStorage(localStorage, SIDEBAR_FONT_SIZE_DELTA_KEY, String(next));
    setSidebarFontSizeDeltaState(next);
  }, []);

  const stepSidebarFontSizeDelta = useCallback((step: number) => {
    setSidebarFontSizeDeltaState((prev) => {
      const next = clampFontSizeDelta(prev + step);
      writeStorage(localStorage, SIDEBAR_FONT_SIZE_DELTA_KEY, String(next));
      return next;
    });
  }, []);

  return {
    theme,
    resolvedTheme,
    setTheme,
    cycleTheme,
    accent,
    setAccent,
    minimalFont,
    setMinimalFont,
    cycleMinimalFont,
    fontSizeDelta,
    setFontSizeDelta,
    stepFontSizeDelta,
    sidebarFontSizeDelta,
    setSidebarFontSizeDelta,
    stepSidebarFontSizeDelta,
  };
}
