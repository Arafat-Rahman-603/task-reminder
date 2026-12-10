"use client";

import React, { useState } from "react";
import { Users } from "lucide-react";
import {
  getAvatarPresetConfig,
  getDefaultPresetForUser,
  isAvatarPreset,
} from "@/lib/comm/avatars";

interface CommAvatarProps {
  name: string;
  userId?: string;
  avatarUrl?: string | null;
  size?: "xs" | "sm" | "md" | "lg" | "xl";
  shape?: "circle" | "squircle";
  online?: boolean;
  isGroup?: boolean;
  className?: string;
}

const SIZE_CLASSES: Record<NonNullable<CommAvatarProps["size"]>, string> = {
  xs: "h-7 w-7 text-[10px]",
  sm: "h-9 w-9 text-xs",
  md: "h-11 w-11 text-sm",
  lg: "h-16 w-16 text-lg",
  xl: "h-24 w-24 text-2xl",
};

const DOT_CLASSES: Record<NonNullable<CommAvatarProps["size"]>, string> = {
  xs: "h-2 w-2 border",
  sm: "h-2.5 w-2.5 border-2",
  md: "h-3 w-3 border-2",
  lg: "h-3.5 w-3.5 border-2",
  xl: "h-4 w-4 border-2",
};

function extractInitials(name: string): string {
  return (
    name
      .trim()
      .split(/\s+/)
      .map((s) => s[0])
      .filter(Boolean)
      .slice(0, 2)
      .join("")
      .toUpperCase() || "U"
  );
}

export function CommAvatar({
  name,
  userId,
  avatarUrl,
  size = "md",
  shape = "circle",
  online = false,
  isGroup = false,
  className = "",
}: CommAvatarProps) {
  const [imgFailed, setImgFailed] = useState(false);

  const radiusClass =
    shape === "squircle"
      ? size === "xl"
        ? "rounded-3xl"
        : "rounded-2xl"
      : "rounded-full";
  const sizeClass = SIZE_CLASSES[size];

  const effectiveUrl =
    avatarUrl && !imgFailed ? avatarUrl : getDefaultPresetForUser(userId || name);
  const presetMode = isAvatarPreset(effectiveUrl) || imgFailed;
  const preset = getAvatarPresetConfig(
    isAvatarPreset(effectiveUrl) ? effectiveUrl : getDefaultPresetForUser(userId || name)
  );

  return (
    <div className={`relative inline-flex shrink-0 ${className}`}>
      <div
        className={`relative flex items-center justify-center overflow-hidden font-bold shadow-sm ring-1 ring-outline-variant/40 ${sizeClass} ${radiusClass}`}
      >
        {isGroup && !avatarUrl ? (
          <div className="flex h-full w-full items-center justify-center bg-gradient-to-br from-stitch-primary/20 via-primary-container/50 to-stitch-secondary/20 text-stitch-primary">
            <Users className={size === "lg" || size === "xl" ? "h-7 w-7" : "h-5 w-5"} />
          </div>
        ) : presetMode ? (
          <div
            className="relative flex h-full w-full items-center justify-center select-none"
            style={{
              background: `linear-gradient(135deg, ${preset.from}, ${preset.to})`,
              color: preset.accent,
            }}
          >
            <svg
              viewBox="0 0 64 64"
              aria-hidden="true"
              className="pointer-events-none absolute inset-0 h-full w-full opacity-35"
            >
              {preset.pattern === "spark" && (
                <>
                  <path
                    d="M32 10 L35 27 L52 30 L35 33 L32 50 L29 33 L12 30 L29 27 Z"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2"
                  />
                  <circle cx="48" cy="16" r="3" fill="currentColor" />
                </>
              )}
              {preset.pattern === "orbit" && (
                <>
                  <circle cx="32" cy="32" r="21" fill="none" stroke="currentColor" strokeWidth="1.8" />
                  <circle cx="50" cy="20" r="3.5" fill="currentColor" />
                </>
              )}
              {preset.pattern === "wave" && (
                <path
                  d="M0 40 Q16 28 32 40 T64 40"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2.2"
                />
              )}
              {preset.pattern === "grid" && (
                <path
                  d="M20 8 V56 M44 8 V56 M8 20 H56 M8 44 H56"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.5"
                />
              )}
            </svg>
            <span className="relative z-10 tracking-tight text-white drop-shadow-sm">
              {extractInitials(name)}
            </span>
          </div>
        ) : (
          // eslint-disable-next-line @next/next/no-img-element
          <img
            src={effectiveUrl}
            alt={name}
            onError={() => setImgFailed(true)}
            className="h-full w-full object-cover"
          />
        )}
      </div>

      {online && (
        <span
          className={`absolute bottom-0 right-0 rounded-full border-surface-container-low bg-emerald-500 ${DOT_CLASSES[size]}`}
          title="Online"
        />
      )}
    </div>
  );
}
