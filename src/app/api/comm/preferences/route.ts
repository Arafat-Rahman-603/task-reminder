import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { getCommAuthSession } from "@/lib/comm/auth-helper";
import dbConnect from "@/lib/db";
import User from "@/models/User";

export const dynamic = "force-dynamic";

const CommPreferencesSchema = z.object({
  ringtone: z
    .enum([
      "manageo_chime",
      "classic_ring",
      "crystal_marimba",
      "soft_piano",
      "digital_pulse",
      "custom",
      "silent",
    ])
    .optional(),
  ringtoneVolume: z.number().min(0).max(1).optional(),
  muteMessageChime: z.boolean().optional(),
});

export async function GET(req: NextRequest) {
  try {
    const session = await getCommAuthSession(req);
    if (!session?.user?.id) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    await dbConnect();
    const user = await User.findById(session.user.id)
      .select("preferences.commSettings")
      .lean();
    const raw = (
      user?.preferences as {
        commSettings?: {
          ringtone?: string;
          ringtoneVolume?: number;
          muteMessageChime?: boolean;
          customRingtoneUrl?: string;
          customRingtonePublicId?: string;
          customRingtoneName?: string;
        };
      }
    )?.commSettings;

    return NextResponse.json({
      commSettings: {
        ringtone: raw?.ringtone || "manageo_chime",
        ringtoneVolume: typeof raw?.ringtoneVolume === "number" ? raw.ringtoneVolume : 0.8,
        muteMessageChime: Boolean(raw?.muteMessageChime),
        customRingtoneUrl: raw?.customRingtoneUrl || undefined,
        customRingtonePublicId: raw?.customRingtonePublicId || undefined,
        customRingtoneName: raw?.customRingtoneName || undefined,
      },
    });
  } catch (err) {
    console.error("GET /api/comm/preferences error:", err);
    return NextResponse.json({ error: "Failed to load preferences" }, { status: 500 });
  }
}

export async function PATCH(req: NextRequest) {
  try {
    const session = await getCommAuthSession(req);
    if (!session?.user?.id) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const body = await req.json().catch(() => null);
    const parsed = CommPreferencesSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json(
        { error: parsed.error.issues[0]?.message || "Invalid preferences" },
        { status: 400 }
      );
    }

    await dbConnect();
    const user = await User.findById(session.user.id);
    if (!user) {
      return NextResponse.json({ error: "User not found" }, { status: 404 });
    }

    const current =
      (
        user.preferences as {
          commSettings?: {
            ringtone?: string;
            ringtoneVolume?: number;
            muteMessageChime?: boolean;
            customRingtoneUrl?: string;
            customRingtonePublicId?: string;
            customRingtoneName?: string;
          };
        }
      )?.commSettings || {};

    if (parsed.data.ringtone === "custom" && !current.customRingtoneUrl) {
      return NextResponse.json(
        { error: "Upload a custom ringtone before selecting it" },
        { status: 400 }
      );
    }

    const updated = {
      ringtone: parsed.data.ringtone ?? current.ringtone ?? "manageo_chime",
      ringtoneVolume:
        parsed.data.ringtoneVolume ??
        (typeof current.ringtoneVolume === "number" ? current.ringtoneVolume : 0.8),
      muteMessageChime:
        parsed.data.muteMessageChime ?? Boolean(current.muteMessageChime),
      customRingtoneUrl: current.customRingtoneUrl || undefined,
      customRingtonePublicId: current.customRingtonePublicId || undefined,
      customRingtoneName: current.customRingtoneName || undefined,
    };

    user.set("preferences.commSettings", updated);
    await user.save();

    return NextResponse.json({ commSettings: updated });
  } catch (err) {
    console.error("PATCH /api/comm/preferences error:", err);
    return NextResponse.json({ error: "Failed to save preferences" }, { status: 500 });
  }
}
