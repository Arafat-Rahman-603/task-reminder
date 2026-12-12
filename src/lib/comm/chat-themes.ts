import type React from "react";

export type ChatThemePresetId =
  | "default"
  | "ocean"
  | "emerald"
  | "sunset"
  | "rose"
  | "violet"
  | "amber"
  | "midnight"
  | "custom";

export type ChatThemePattern = "dots" | "grid" | "waves" | "none";

export interface ChatThemeConfig {
  preset: ChatThemePresetId;
  outgoingBg?: string;
  outgoingBgEnd?: string;
  outgoingText?: string;
  wallpaper?: string;
  wallpaperSecondary?: string;
  pattern?: ChatThemePattern;
  accent?: string;
}

export interface ChatThemePresetMeta {
  id: Exclude<ChatThemePresetId, "custom">;
  label: string;
  description: string;
  previewGradient: string;
  config: ChatThemeConfig;
}

export interface ResolvedChatThemeStyles {
  isDefault: boolean;
  outgoingBackground?: string;
  outgoingTailColor?: string;
  outgoingTextColor?: string;
  wallpaperStyle?: React.CSSProperties;
  pattern: ChatThemePattern;
  accentColor?: string;
}

export const HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/;

export const CHAT_THEME_PRESET_IDS: ChatThemePresetId[] = [
  "default",
  "ocean",
  "emerald",
  "sunset",
  "rose",
  "violet",
  "amber",
  "midnight",
  "custom",
];

export const CHAT_THEME_PATTERNS: Array<{ id: ChatThemePattern; label: string }> = [
  { id: "dots", label: "Dots" },
  { id: "grid", label: "Grid" },
  { id: "waves", label: "Waves" },
  { id: "none", label: "Clean" },
];

export const DEFAULT_CHAT_THEME: ChatThemeConfig = {
  preset: "default",
  pattern: "dots",
};

export const CHAT_THEME_PRESETS: ChatThemePresetMeta[] = [
  {
    id: "default",
    label: "Stitch Default",
    description: "Adaptive system theme",
    previewGradient: "linear-gradient(135deg, #6366f1, #4f46e5)",
    config: { preset: "default", pattern: "dots" },
  },
  {
    id: "ocean",
    label: "Ocean Blue",
    description: "Deep cyan & azure waves",
    previewGradient: "linear-gradient(135deg, #0284c7, #06b6d4)",
    config: {
      preset: "ocean",
      outgoingBg: "#0284c7",
      outgoingBgEnd: "#06b6d4",
      outgoingText: "#ffffff",
      wallpaper: "#0284c7",
      wallpaperSecondary: "#06b6d4",
      pattern: "waves",
      accent: "#0284c7",
    },
  },
  {
    id: "emerald",
    label: "Emerald Forest",
    description: "Fresh mint & forest green",
    previewGradient: "linear-gradient(135deg, #059669, #10b981)",
    config: {
      preset: "emerald",
      outgoingBg: "#059669",
      outgoingBgEnd: "#10b981",
      outgoingText: "#ffffff",
      wallpaper: "#059669",
      wallpaperSecondary: "#14b8a6",
      pattern: "dots",
      accent: "#059669",
    },
  },
  {
    id: "sunset",
    label: "Sunset Glow",
    description: "Warm coral & tangerine",
    previewGradient: "linear-gradient(135deg, #e11d48, #f97316)",
    config: {
      preset: "sunset",
      outgoingBg: "#e11d48",
      outgoingBgEnd: "#f97316",
      outgoingText: "#ffffff",
      wallpaper: "#f43f5e",
      wallpaperSecondary: "#fb923c",
      pattern: "waves",
      accent: "#e11d48",
    },
  },
  {
    id: "rose",
    label: "Berry Rose",
    description: "Vibrant magenta & plum",
    previewGradient: "linear-gradient(135deg, #db2777, #9333ea)",
    config: {
      preset: "rose",
      outgoingBg: "#db2777",
      outgoingBgEnd: "#9333ea",
      outgoingText: "#ffffff",
      wallpaper: "#ec4899",
      wallpaperSecondary: "#a855f7",
      pattern: "dots",
      accent: "#db2777",
    },
  },
  {
    id: "violet",
    label: "Cosmic Violet",
    description: "Electric indigo & purple",
    previewGradient: "linear-gradient(135deg, #6d28d9, #4f46e5)",
    config: {
      preset: "violet",
      outgoingBg: "#6d28d9",
      outgoingBgEnd: "#4f46e5",
      outgoingText: "#ffffff",
      wallpaper: "#7c3aed",
      wallpaperSecondary: "#6366f1",
      pattern: "grid",
      accent: "#6d28d9",
    },
  },
  {
    id: "amber",
    label: "Golden Amber",
    description: "Sunlit gold & honey",
    previewGradient: "linear-gradient(135deg, #d97706, #f59e0b)",
    config: {
      preset: "amber",
      outgoingBg: "#d97706",
      outgoingBgEnd: "#f59e0b",
      outgoingText: "#0f172a",
      wallpaper: "#f59e0b",
      wallpaperSecondary: "#eab308",
      pattern: "dots",
      accent: "#d97706",
    },
  },
  {
    id: "midnight",
    label: "Obsidian Mono",
    description: "Minimal slate contrast",
    previewGradient: "linear-gradient(135deg, #334155, #1e293b)",
    config: {
      preset: "midnight",
      outgoingBg: "#334155",
      outgoingBgEnd: "#1e293b",
      outgoingText: "#ffffff",
      wallpaper: "#475569",
      wallpaperSecondary: "#334155",
      pattern: "grid",
      accent: "#475569",
    },
  },
];

export function sanitizeHexColor(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return HEX_COLOR_RE.test(trimmed) ? trimmed.toLowerCase() : undefined;
}

export function getContrastTextColor(hex?: string | null): "#ffffff" | "#0f172a" {
  const clean = sanitizeHexColor(hex);
  if (!clean) return "#ffffff";
  const r = parseInt(clean.slice(1, 3), 16) / 255;
  const g = parseInt(clean.slice(3, 5), 16) / 255;
  const b = parseInt(clean.slice(5, 7), 16) / 255;
  const toLinear = (c: number) =>
    c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
  const lum =
    0.2126 * toLinear(r) + 0.7152 * toLinear(g) + 0.0722 * toLinear(b);
  return lum > 0.42 ? "#0f172a" : "#ffffff";
}

function hexWithAlpha(hex: string, alphaHex: string): string {
  return `${hex}${alphaHex}`;
}

export function normalizeChatTheme(raw: unknown): ChatThemeConfig {
  if (!raw || typeof raw !== "object") {
    return { ...DEFAULT_CHAT_THEME };
  }
  const obj = raw as Record<string, unknown>;
  const rawPreset = typeof obj.preset === "string" ? obj.preset : "default";
  const preset: ChatThemePresetId = CHAT_THEME_PRESET_IDS.includes(
    rawPreset as ChatThemePresetId
  )
    ? (rawPreset as ChatThemePresetId)
    : "default";

  const rawPattern = typeof obj.pattern === "string" ? obj.pattern : undefined;
  const pattern: ChatThemePattern =
    rawPattern === "dots" ||
    rawPattern === "grid" ||
    rawPattern === "waves" ||
    rawPattern === "none"
      ? rawPattern
      : "dots";

  if (preset === "default") {
    return { preset: "default", pattern };
  }

  if (preset !== "custom") {
    const presetMeta = CHAT_THEME_PRESETS.find((p) => p.id === preset);
    if (presetMeta) {
      return {
        ...presetMeta.config,
        pattern: rawPattern ? pattern : presetMeta.config.pattern,
      };
    }
  }

  const outgoingBg = sanitizeHexColor(obj.outgoingBg) || "#6366f1";
  const outgoingBgEnd = sanitizeHexColor(obj.outgoingBgEnd);
  const outgoingText =
    sanitizeHexColor(obj.outgoingText) || getContrastTextColor(outgoingBg);
  const wallpaper = sanitizeHexColor(obj.wallpaper);
  const wallpaperSecondary = sanitizeHexColor(obj.wallpaperSecondary);
  const accent = sanitizeHexColor(obj.accent) || outgoingBg;

  return {
    preset: "custom",
    outgoingBg,
    ...(outgoingBgEnd ? { outgoingBgEnd } : {}),
    outgoingText,
    ...(wallpaper ? { wallpaper } : {}),
    ...(wallpaperSecondary ? { wallpaperSecondary } : {}),
    pattern,
    accent,
  };
}

export function resolveChatThemeStyles(
  theme?: ChatThemeConfig | null
): ResolvedChatThemeStyles {
  const normalized = normalizeChatTheme(theme);
  const pattern = normalized.pattern || "dots";

  if (normalized.preset === "default") {
    return {
      isDefault: true,
      pattern,
    };
  }

  const bgStart = sanitizeHexColor(normalized.outgoingBg) || "#6366f1";
  const bgEnd = sanitizeHexColor(normalized.outgoingBgEnd);
  const outgoingBackground = bgEnd
    ? `linear-gradient(135deg, ${bgStart} 0%, ${bgEnd} 100%)`
    : bgStart;
  const outgoingTextColor =
    sanitizeHexColor(normalized.outgoingText) || getContrastTextColor(bgStart);

  const wall1 = sanitizeHexColor(normalized.wallpaper);
  const wall2 = sanitizeHexColor(normalized.wallpaperSecondary);
  let wallpaperStyle: React.CSSProperties | undefined;
  if (wall1 && wall2) {
    wallpaperStyle = {
      backgroundImage: `radial-gradient(circle at top right, ${hexWithAlpha(wall2, "24")}, transparent 58%), linear-gradient(155deg, ${hexWithAlpha(wall1, "1e")} 0%, ${hexWithAlpha(wall2, "18")} 100%)`,
    };
  } else if (wall1) {
    wallpaperStyle = {
      backgroundImage: `radial-gradient(circle at top right, ${hexWithAlpha(wall1, "24")}, transparent 60%), linear-gradient(180deg, ${hexWithAlpha(wall1, "18")} 0%, ${hexWithAlpha(wall1, "0d")} 100%)`,
    };
  }

  return {
    isDefault: false,
    outgoingBackground,
    outgoingTailColor: bgStart,
    outgoingTextColor,
    wallpaperStyle,
    pattern,
    accentColor: sanitizeHexColor(normalized.accent) || bgStart,
  };
}
