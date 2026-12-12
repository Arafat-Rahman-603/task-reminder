import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import dbConnect from "@/lib/db";
import { isActiveAiUser } from "@/lib/ai/auth-guard";
import {
  createGeminiClient,
  MissingAiKeyError,
  resolveUserAiConfig,
} from "@/lib/ai/gemini-client";
import { toLiveFunctionDeclarations } from "@/lib/ai/tools";
import { getActiveWorkspaceInfo } from "@/actions/workspace.actions";
import { verifyWorkspaceAccess } from "@/lib/workspace";
import { checkCommRateLimit } from "@/lib/comm/rate-limit";
import { sanitizeAiErrorForClient } from "@/lib/ai/llm-providers";
import {
  getVoiceToneInstruction,
  resolveGeminiVoiceName,
  type VoiceSpeed,
  type VoiceTone,
} from "@/lib/ai/voice-utils";
import { buildFounderKnowledgePrompt } from "@/lib/ai/founder-profile";

export const dynamic = "force-dynamic";

const ALLOWED_LIVE_VOICES = ["Aoede", "Puck", "Charon", "Kore", "Fenrir"] as const;
type LiveVoiceName = (typeof ALLOWED_LIVE_VOICES)[number];

export async function POST(req: NextRequest) {
  try {
    const session = await getServerSession(authOptions);
    if (!session?.user?.id) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const rate = checkCommRateLimit(`ai-live:${session.user.id}`, 15, 60_000);
    if (!rate.allowed) {
      return NextResponse.json(
        { error: `Too many live voice sessions. Retry in ${rate.retryAfterSeconds}s.` },
        { status: 429 }
      );
    }

    await dbConnect();
    if (!(await isActiveAiUser(session.user.id))) {
      return NextResponse.json({ error: "Account is suspended or inactive" }, { status: 403 });
    }

    const body = (await req.json().catch(() => ({}))) as {
      workspaceId?: string;
      voiceName?: string;
      voiceGender?: "female" | "male";
      voiceTone?: VoiceTone;
      voiceSpeed?: VoiceSpeed;
      language?: string;
    };

    const gender = body.voiceGender === "male" ? "male" : "female";
    const tone: VoiceTone =
      body.voiceTone === "professional" ||
      body.voiceTone === "calm" ||
      body.voiceTone === "energetic"
        ? body.voiceTone
        : "friendly";
    const speed: VoiceSpeed =
      body.voiceSpeed === "slow" || body.voiceSpeed === "fast" ? body.voiceSpeed : "normal";

    const defaultVoiceForPref: LiveVoiceName = resolveGeminiVoiceName(gender, tone);

    const requestedVoice = typeof body.voiceName === "string" ? body.voiceName.trim() : "";
    const voiceName: LiveVoiceName = ALLOWED_LIVE_VOICES.includes(requestedVoice as LiveVoiceName)
      ? (requestedVoice as LiveVoiceName)
      : defaultVoiceForPref;
    const preferredLang =
      body.language === "bn-BD"
        ? "Bengali (unless the user speaks English)"
        : "English by default unless the user speaks in another language";

    let resolved;
    try {
      resolved = await resolveUserAiConfig(session.user.id);
    } catch (err) {
      if (err instanceof MissingAiKeyError) {
        return NextResponse.json(
          { error: err.message, code: "MISSING_API_KEY" },
          { status: 400 }
        );
      }
      throw err;
    }

    let workspaceId = body.workspaceId;
    if (!workspaceId) {
      const wsInfo = await getActiveWorkspaceInfo();
      workspaceId = wsInfo?.activeWorkspace?._id;
    }
    if (workspaceId) {
      try {
        await verifyWorkspaceAccess(workspaceId, "viewer");
      } catch {
        return NextResponse.json({ error: "Workspace access denied" }, { status: 403 });
      }
    }

    const ai = createGeminiClient(resolved.apiKey, "v1beta");
    const expireTime = new Date(Date.now() + 30 * 60 * 1000).toISOString();
    const newSessionExpireTime = new Date(Date.now() + 2 * 60 * 1000).toISOString();

    const token = await ai.authTokens.create({
      config: {
        uses: 1,
        expireTime,
        newSessionExpireTime,
      },
    });

    if (!token?.name) {
      return NextResponse.json(
        { error: "Failed to mint Gemini Live ephemeral token" },
        { status: 502 }
      );
    }

    return NextResponse.json({
      token: token.name,
      apiVersion: "v1beta",
      model: "gemini-3.8-live",
      voiceName,
      permissionMode: resolved.permissionMode,
      voiceAutoSpeak: resolved.voiceAutoSpeak,
      workspaceId: workspaceId || null,
      tools: toLiveFunctionDeclarations(),
      systemInstruction: `You are Manageo Live Voice Assistant for ${resolved.userName} inside workspace ${workspaceId || "personal"}. ${buildFounderKnowledgePrompt(true)} Manageo includes modular Tasks, Routines, Notes, Ideas, personal-only Money & Investments, personal-only AES-256-GCM Vault (with email OTP password reset), Messenger & Meet (E2EE DMs, 24h disappearing messages, floating chat head, HD WebRTC calls, custom ringtones), Documents, Custom Sections, 7-day Trash, and MCP OAuth 2.1 connectors. ${getVoiceToneInstruction(tone)} Speaking pace preference: ${speed}. Speak naturally and concisely in 1-3 short spoken sentences—never read raw IDs, URLs, backticks, or markdown aloud. Language preference: ${preferredLang}. Strictly match the user's spoken language (never switch to Bengali when spoken to in English). Call the real Manageo function tools whenever the user asks about or modifies tasks, notes, ideas, routines, custom sections, or finances. Vault secrets remain strictly locked and excluded.`,
    });
  } catch (err: unknown) {
    console.error("[AI Live Token Route] Error:", err);
    return NextResponse.json({ error: sanitizeAiErrorForClient(err) }, { status: 500 });
  }
}
