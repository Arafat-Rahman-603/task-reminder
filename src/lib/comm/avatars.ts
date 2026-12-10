export type AvatarPresetId =
  | "aurora"
  | "cyber"
  | "emerald"
  | "sunset"
  | "nebula"
  | "indigo"
  | "minimal"
  | "prism";

export interface AvatarPresetConfig {
  id: AvatarPresetId;
  label: string;
  from: string;
  to: string;
  accent: string;
  pattern: "spark" | "orbit" | "wave" | "grid";
}

export const AVATAR_PRESETS: Record<AvatarPresetId, AvatarPresetConfig> = {
  aurora: {
    id: "aurora",
    label: "Aurora Sky",
    from: "#0f2744",
    to: "#0284c7",
    accent: "#7dd3fc",
    pattern: "spark",
  },
  cyber: {
    id: "cyber",
    label: "Cyber Slate",
    from: "#162238",
    to: "#2563eb",
    accent: "#93c5fd",
    pattern: "grid",
  },
  emerald: {
    id: "emerald",
    label: "Emerald Pulse",
    from: "#064e3b",
    to: "#10b981",
    accent: "#6ee7b7",
    pattern: "wave",
  },
  sunset: {
    id: "sunset",
    label: "Amber Dusk",
    from: "#7c2d12",
    to: "#f59e0b",
    accent: "#fde68a",
    pattern: "orbit",
  },
  nebula: {
    id: "nebula",
    label: "Nebula Violet",
    from: "#3b0764",
    to: "#8b5cf6",
    accent: "#ddd6fe",
    pattern: "spark",
  },
  indigo: {
    id: "indigo",
    label: "Indigo Core",
    from: "#1e1b4b",
    to: "#4f46e5",
    accent: "#a5b4fc",
    pattern: "orbit",
  },
  minimal: {
    id: "minimal",
    label: "Steel Mint",
    from: "#1e293b",
    to: "#0f766e",
    accent: "#99f6e4",
    pattern: "grid",
  },
  prism: {
    id: "prism",
    label: "Rose Prism",
    from: "#831843",
    to: "#ec4899",
    accent: "#fbcfe8",
    pattern: "wave",
  },
};

export const AVATAR_PRESET_IDS = Object.keys(AVATAR_PRESETS) as AvatarPresetId[];

export function isAvatarPreset(value?: string | null): value is `preset:${AvatarPresetId}` {
  if (!value || !value.startsWith("preset:")) return false;
  const id = value.slice("preset:".length) as AvatarPresetId;
  return id in AVATAR_PRESETS;
}

export function getAvatarPresetConfig(value?: string | null): AvatarPresetConfig {
  if (isAvatarPreset(value)) {
    const id = value.slice("preset:".length) as AvatarPresetId;
    return AVATAR_PRESETS[id];
  }
  return AVATAR_PRESETS.aurora;
}

export function getDefaultPresetForUser(seed?: string | null): `preset:${AvatarPresetId}` {
  const input = (seed || "manageo-user").trim();
  let hash = 0;
  for (let i = 0; i < input.length; i++) {
    hash = (hash * 31 + input.charCodeAt(i)) >>> 0;
  }
  const idx = hash % AVATAR_PRESET_IDS.length;
  return `preset:${AVATAR_PRESET_IDS[idx]}`;
}

export function resolveUserAvatarUrl(user: {
  id?: string | null;
  _id?: unknown;
  name?: string | null;
  avatarUrl?: string | null;
  avatarPublicId?: string | null;
}): string {
  if (user.avatarPublicId && user.avatarPublicId.trim()) {
    return `/api/assets/${encodeURIComponent(user.avatarPublicId.trim()).replace(/%2F/g, "/")}?resourceType=image`;
  }
  if (user.avatarUrl && user.avatarUrl.trim()) {
    return user.avatarUrl.trim();
  }
  const seed = String(user.id || user._id || user.name || "user");
  return getDefaultPresetForUser(seed);
}
