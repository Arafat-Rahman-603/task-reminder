import crypto from "crypto";
import type {
  ActiveCallDTO,
  BufferedRtcSignal,
  CallParticipantDTO,
  CallParticipantMediaState,
  CallReactionBurst,
} from "@/lib/comm/types";
import {
  isUserConnectedSSE,
  publishCommEventToMany,
} from "@/lib/notifications/sse-service";

export const MAX_MESH_PARTICIPANTS = 8;
export const PRESENCE_TTL_MS = 180_000; // 3 minutes without SSE ping/activity
export const RING_TIMEOUT_MS = 45_000; // Unanswered ringing call auto-closes after 45s
export const EMPTY_ROOM_TTL_MS = 15_000; // Empty active room auto-closes after 15s
export const RTC_SIGNAL_BUFFER_TTL_MS = 25_000;
export const MAX_BUFFERED_SIGNALS_PER_PEER = 60;

interface InternalCallRoom {
  callId: string;
  roomCode: string;
  conversationId?: string;
  workspaceId?: string;
  title: string;
  callCategory: "direct" | "professional";
  agenda?: string;
  mode: "audio" | "video";
  isGroup: boolean;
  hostId: string;
  hostName: string;
  hostAvatarUrl?: string;
  peerUserId?: string;
  peerAvatarUrl?: string;
  status: "ringing" | "active" | "ended";
  isLocked: boolean;
  startedAt: number;
  answeredAt: number | null;
  connectedAt: number | null;
  lastActivityAt: number;
  emptySince: number | null;
  invitedUserIds: string[];
  kickedUserIds: Set<string>;
  participants: Map<string, CallParticipantDTO>;
}

const globalHub = globalThis as unknown as {
  commPresence?: Map<string, number>;
  commActiveCalls?: Map<string, InternalCallRoom>;
  commRoomCodeIndex?: Map<string, string>;
  commPendingSignals?: Map<string, BufferedRtcSignal[]>;
  commSignalSeq?: number;
  commGcTimer?: NodeJS.Timeout | null;
};

if (!globalHub.commPresence) globalHub.commPresence = new Map<string, number>();
if (!globalHub.commActiveCalls) globalHub.commActiveCalls = new Map<string, InternalCallRoom>();
if (!globalHub.commRoomCodeIndex) globalHub.commRoomCodeIndex = new Map<string, string>();
if (!globalHub.commPendingSignals) {
  globalHub.commPendingSignals = new Map<string, BufferedRtcSignal[]>();
}
if (typeof globalHub.commSignalSeq !== "number") {
  globalHub.commSignalSeq = 0;
}

const presenceMap = globalHub.commPresence;
const activeCalls = globalHub.commActiveCalls;
const roomCodeIndex = globalHub.commRoomCodeIndex;
const pendingSignals = globalHub.commPendingSignals;

function toPublicCall(room: InternalCallRoom): ActiveCallDTO {
  const invitedOnlineUserIds = room.invitedUserIds.filter(
    (uid) => uid !== room.hostId && isUserOnline(uid)
  );
  return {
    callId: room.callId,
    roomCode: room.roomCode,
    conversationId: room.conversationId,
    workspaceId: room.workspaceId,
    title: room.title,
    callCategory: room.callCategory,
    agenda: room.agenda,
    mode: room.mode,
    isGroup: room.isGroup,
    hostId: room.hostId,
    hostName: room.hostName,
    hostAvatarUrl: room.hostAvatarUrl,
    peerUserId: room.peerUserId,
    peerAvatarUrl: room.peerAvatarUrl,
    status: room.status,
    isLocked: room.isLocked,
    startedAt: room.startedAt,
    answeredAt: room.answeredAt,
    connectedAt: room.connectedAt,
    invitedOnlineUserIds,
    calleeOnline: invitedOnlineUserIds.length > 0,
    participants: Array.from(room.participants.values()),
    invitedUserIds: [...room.invitedUserIds],
  };
}

export function generateRoomCode(): string {
  const seg = () => crypto.randomBytes(2).toString("hex");
  return `mgo-${seg()}-${seg()}`;
}

export function touchUserPresence(userId: string) {
  ensureGcLoop();
  presenceMap.set(userId, Date.now());
}

export function markUserOffline(userId: string) {
  if (!isUserConnectedSSE(userId)) {
    presenceMap.delete(userId);
  }
}

export function isUserOnline(userId: string): boolean {
  if (isUserConnectedSSE(userId)) return true;
  const lastSeen = presenceMap.get(userId);
  if (!lastSeen) return false;
  if (Date.now() - lastSeen > PRESENCE_TTL_MS) {
    presenceMap.delete(userId);
    return false;
  }
  return true;
}

export function getOnlineUserIds(userIds: string[]): Set<string> {
  const online = new Set<string>();
  for (const id of userIds) {
    if (isUserOnline(id)) online.add(id);
  }
  return online;
}

export function createCallRoom(params: {
  callId: string;
  roomCode: string;
  conversationId?: string;
  workspaceId?: string;
  title: string;
  callCategory?: "direct" | "professional";
  agenda?: string;
  mode: "audio" | "video";
  isGroup: boolean;
  hostId: string;
  hostName: string;
  hostAvatarUrl?: string;
  peerUserId?: string;
  peerAvatarUrl?: string;
  invitedUserIds: string[];
  isLocked?: boolean;
  emptyHost?: boolean;
}): ActiveCallDTO {
  ensureGcLoop();
  const now = Date.now();
  const participants = new Map<string, CallParticipantDTO>();
  if (!params.emptyHost) {
    participants.set(params.hostId, {
      userId: params.hostId,
      name: params.hostName,
      avatarUrl: params.hostAvatarUrl,
      joinedAt: now,
      media: {
        audioEnabled: true,
        videoEnabled: params.mode === "video",
        screenSharing: false,
        handRaised: false,
      },
    });
  }

  const room: InternalCallRoom = {
    callId: params.callId,
    roomCode: params.roomCode,
    conversationId: params.conversationId,
    workspaceId: params.workspaceId,
    title: params.title,
    callCategory: params.callCategory || "direct",
    agenda: params.agenda,
    mode: params.mode,
    isGroup: params.isGroup,
    hostId: params.hostId,
    hostName: params.hostName,
    hostAvatarUrl: params.hostAvatarUrl,
    peerUserId: params.peerUserId,
    peerAvatarUrl: params.peerAvatarUrl,
    status: params.invitedUserIds.length > 0 && !params.emptyHost ? "ringing" : "active",
    isLocked: Boolean(params.isLocked),
    startedAt: now,
    answeredAt: null,
    connectedAt: null,
    lastActivityAt: now,
    emptySince: null,
    invitedUserIds: Array.from(new Set(params.invitedUserIds)),
    kickedUserIds: new Set<string>(),
    participants,
  };

  activeCalls.set(params.callId, room);
  roomCodeIndex.set(params.roomCode, params.callId);
  return toPublicCall(room);
}

export function getActiveCallRoom(callIdOrRoomCode: string): ActiveCallDTO | null {
  const direct = activeCalls.get(callIdOrRoomCode);
  if (direct) return toPublicCall(direct);
  const mappedId = roomCodeIndex.get(callIdOrRoomCode);
  if (!mappedId) return null;
  const byCode = activeCalls.get(mappedId);
  return byCode ? toPublicCall(byCode) : null;
}

export function getActiveCallForConversation(conversationId: string): ActiveCallDTO | null {
  for (const room of activeCalls.values()) {
    if (room.conversationId === conversationId && room.status !== "ended") {
      return toPublicCall(room);
    }
  }
  return null;
}

export function getActiveCallsForUser(userId: string): ActiveCallDTO[] {
  const out: ActiveCallDTO[] = [];
  for (const room of activeCalls.values()) {
    if (room.status === "ended") continue;
    if (
      room.hostId === userId ||
      room.invitedUserIds.includes(userId) ||
      room.participants.has(userId)
    ) {
      out.push(toPublicCall(room));
    }
  }
  return out;
}

export function isUserParticipantInCall(callId: string, userId: string): boolean {
  const room = activeCalls.get(callId);
  if (!room || room.status === "ended") return false;
  return room.participants.has(userId);
}

export function joinCallRoom(params: {
  callId: string;
  userId: string;
  name: string;
  avatarUrl?: string;
  media?: Partial<CallParticipantMediaState>;
}): { ok: true; call: ActiveCallDTO; participant: CallParticipantDTO } | { ok: false; error: string } {
  const room = activeCalls.get(params.callId);
  if (!room || room.status === "ended") {
    return { ok: false, error: "Call has ended or does not exist" };
  }
  if (room.kickedUserIds.has(params.userId)) {
    return { ok: false, error: "You were removed from this call" };
  }

  const alreadyJoined = room.participants.has(params.userId);
  if (!alreadyJoined && room.participants.size >= MAX_MESH_PARTICIPANTS) {
    return {
      ok: false,
      error: `Room is full (maximum ${MAX_MESH_PARTICIPANTS} participants per peer mesh)`,
    };
  }

  const now = Date.now();
  const existing = room.participants.get(params.userId);
  const participant: CallParticipantDTO = {
    userId: params.userId,
    name: params.name,
    avatarUrl: params.avatarUrl,
    joinedAt: existing?.joinedAt ?? now,
    media: {
      audioEnabled: params.media?.audioEnabled ?? existing?.media.audioEnabled ?? true,
      videoEnabled:
        params.media?.videoEnabled ??
        existing?.media.videoEnabled ??
        room.mode === "video",
      screenSharing: params.media?.screenSharing ?? existing?.media.screenSharing ?? false,
      handRaised: params.media?.handRaised ?? existing?.media.handRaised ?? false,
    },
  };

  room.participants.set(params.userId, participant);
  if (room.participants.size >= 2 || room.hostId !== params.userId) {
    room.status = "active";
  }
  if (room.participants.size >= 2 && room.answeredAt === null) {
    room.answeredAt = now;
  }
  room.emptySince = null;
  room.lastActivityAt = now;

  return { ok: true, call: toPublicCall(room), participant };
}

export function markCallRoomConnected(
  callId: string,
  userId: string
): { call: ActiveCallDTO; newlyConnected: boolean; recipientIds: string[] } | null {
  const room = activeCalls.get(callId);
  if (!room || room.status === "ended") return null;
  if (!room.participants.has(userId) || room.participants.size < 2) {
    return null;
  }

  let newlyConnected = false;
  const now = Date.now();
  if (room.connectedAt === null) {
    room.connectedAt = now;
    if (room.answeredAt === null) room.answeredAt = now;
    newlyConnected = true;
  }
  room.lastActivityAt = now;
  const dto = toPublicCall(room);
  return {
    call: dto,
    newlyConnected,
    recipientIds: getRoomAudienceUserIds(dto),
  };
}

export function updateCallParticipantMedia(
  callId: string,
  userId: string,
  patch: Partial<CallParticipantMediaState>
): { call: ActiveCallDTO; media: CallParticipantMediaState } | null {
  const room = activeCalls.get(callId);
  if (!room) return null;
  const p = room.participants.get(userId);
  if (!p) return null;

  p.media = {
    ...p.media,
    ...patch,
  };
  room.lastActivityAt = Date.now();
  return { call: toPublicCall(room), media: p.media };
}

export function leaveCallRoom(
  callId: string,
  userId: string
): { call: ActiveCallDTO | null; shouldEndRoom: boolean; recipientIds: string[] } {
  const room = activeCalls.get(callId);
  if (!room) {
    return { call: null, shouldEndRoom: false, recipientIds: [] };
  }

  const recipients = Array.from(
    new Set([room.hostId, ...room.invitedUserIds, ...Array.from(room.participants.keys())])
  );
  room.participants.delete(userId);
  room.lastActivityAt = Date.now();

  // 1-on-1 calls ALWAYS end immediately if ringing is canceled or drops to <= 1 participant
  if (!room.isGroup && room.participants.size <= 1) {
    room.emptySince = Date.now();
    return { call: toPublicCall(room), shouldEndRoom: true, recipientIds: recipients };
  }

  // If host hangs up a group call while it's still ringing (nobody else joined yet), terminate ringing
  if (room.status === "ringing" && userId === room.hostId && room.participants.size === 0) {
    room.emptySince = Date.now();
    return { call: toPublicCall(room), shouldEndRoom: true, recipientIds: recipients };
  }

  if (room.participants.size === 0) {
    room.emptySince = Date.now();
    // Conversation-bound calls close cleanly when empty; standalone Meet links allow brief reconnect
    const shouldEnd = Boolean(room.conversationId) || room.status === "ringing";
    return { call: toPublicCall(room), shouldEndRoom: shouldEnd, recipientIds: recipients };
  }

  return { call: toPublicCall(room), shouldEndRoom: false, recipientIds: recipients };
}

export function forceMuteAllInCallRoom(
  callId: string,
  hostId: string
): { call: ActiveCallDTO; recipientIds: string[] } | null {
  const room = activeCalls.get(callId);
  if (!room) return null;
  const recipientIds: string[] = [];
  for (const [uid, participant] of room.participants.entries()) {
    if (uid !== hostId) {
      participant.media = {
        ...participant.media,
        audioEnabled: false,
      };
      recipientIds.push(uid);
    }
  }
  room.lastActivityAt = Date.now();
  return { call: toPublicCall(room), recipientIds };
}

export function removeCallRoom(callId: string): {
  room: ActiveCallDTO | null;
  recipientIds: string[];
} {
  const room = activeCalls.get(callId);
  if (!room) return { room: null, recipientIds: [] };

  const recipients = Array.from(
    new Set([room.hostId, ...room.invitedUserIds, ...Array.from(room.participants.keys())])
  );
  room.status = "ended";
  const snapshot = toPublicCall(room);
  activeCalls.delete(callId);
  roomCodeIndex.delete(room.roomCode);
  const signalPrefix = `${callId}:`;
  for (const key of Array.from(pendingSignals.keys())) {
    if (key.startsWith(signalPrefix)) {
      pendingSignals.delete(key);
    }
  }
  return { room: snapshot, recipientIds: recipients };
}

function getSignalBucketKey(callId: string, targetUserId: string): string {
  return `${callId}:${targetUserId}`;
}

export function bufferRtcSignal(params: {
  callId: string;
  fromUserId: string;
  targetUserId: string;
  signalType: "offer" | "answer" | "ice";
  payload: unknown;
}): BufferedRtcSignal {
  ensureGcLoop();
  const now = Date.now();
  globalHub.commSignalSeq = (globalHub.commSignalSeq ?? 0) + 1;
  const entry: BufferedRtcSignal = {
    signalId: `${now}-${globalHub.commSignalSeq}`,
    callId: params.callId,
    fromUserId: params.fromUserId,
    targetUserId: params.targetUserId,
    signalType: params.signalType,
    payload: params.payload,
    createdAt: now,
  };

  const key = getSignalBucketKey(params.callId, params.targetUserId);
  const existing = (pendingSignals.get(key) || []).filter(
    (s) => now - s.createdAt <= RTC_SIGNAL_BUFFER_TTL_MS
  );
  existing.push(entry);
  if (existing.length > MAX_BUFFERED_SIGNALS_PER_PEER) {
    existing.splice(0, existing.length - MAX_BUFFERED_SIGNALS_PER_PEER);
  }
  pendingSignals.set(key, existing);
  return entry;
}

export function getBufferedRtcSignals(
  callId: string,
  targetUserId: string
): BufferedRtcSignal[] {
  const now = Date.now();
  const key = getSignalBucketKey(callId, targetUserId);
  const existing = pendingSignals.get(key);
  if (!existing || existing.length === 0) return [];

  const fresh = existing.filter((s) => now - s.createdAt <= RTC_SIGNAL_BUFFER_TTL_MS);
  if (fresh.length === 0) {
    pendingSignals.delete(key);
    return [];
  }
  if (fresh.length !== existing.length) {
    pendingSignals.set(key, fresh);
  }
  return [...fresh];
}

export function getBufferedRtcSignalsForUser(userId: string): BufferedRtcSignal[] {
  const out: BufferedRtcSignal[] = [];
  for (const room of activeCalls.values()) {
    if (room.status === "ended") continue;
    if (!room.participants.has(userId)) continue;
    const signals = getBufferedRtcSignals(room.callId, userId);
    if (signals.length > 0) {
      out.push(...signals);
    }
  }
  return out;
}

export function getRoomAudienceUserIds(call: ActiveCallDTO): string[] {
  return Array.from(
    new Set([
      call.hostId,
      ...call.invitedUserIds,
      ...call.participants.map((p) => p.userId),
    ])
  );
}

export function setCallRoomLocked(
  callId: string,
  locked: boolean
): ActiveCallDTO | null {
  const room = activeCalls.get(callId);
  if (!room) return null;
  room.isLocked = locked;
  room.lastActivityAt = Date.now();
  return toPublicCall(room);
}

export function kickCallParticipant(
  callId: string,
  targetUserId: string
): { call: ActiveCallDTO; recipientIds: string[] } | null {
  const room = activeCalls.get(callId);
  if (!room) return null;
  room.kickedUserIds.add(targetUserId);
  room.participants.delete(targetUserId);
  room.invitedUserIds = room.invitedUserIds.filter((id) => id !== targetUserId);
  room.lastActivityAt = Date.now();
  const recipientIds = Array.from(
    new Set([room.hostId, ...Array.from(room.participants.keys())])
  );
  return { call: toPublicCall(room), recipientIds };
}

export function broadcastCallReaction(callId: string, reaction: CallReactionBurst) {
  const room = activeCalls.get(callId);
  if (!room) return;
  const targets = Array.from(room.participants.keys());
  publishCommEventToMany(targets, {
    type: "call:reaction",
    callId,
    reaction,
  });
}

/**
 * Reaps stale presence entries and abandoned/unanswered calls so server memory
 * remains bounded and leaks never accumulate.
 */
export function runRealtimeHubGC(now = Date.now()): {
  expiredPresence: number;
  expiredCalls: string[];
} {
  let expiredPresence = 0;
  for (const [uid, lastSeen] of presenceMap.entries()) {
    if (!isUserConnectedSSE(uid) && now - lastSeen > PRESENCE_TTL_MS) {
      presenceMap.delete(uid);
      expiredPresence++;
    }
  }

  const expiredCalls: string[] = [];
  for (const [callId, room] of activeCalls.entries()) {
    const ringingExpired =
      room.status === "ringing" &&
      room.participants.size <= 1 &&
      now - room.startedAt > RING_TIMEOUT_MS;
    const emptyExpired =
      room.emptySince !== null && now - room.emptySince > EMPTY_ROOM_TTL_MS;
    const abandonedExpired = now - room.lastActivityAt > 6 * 3600 * 1000; // 6h safety ceiling

    if (ringingExpired || emptyExpired || abandonedExpired) {
      const reason = ringingExpired ? "missed" : "timeout";
      const dbStatus = ringingExpired ? "missed" : "ended";
      const startRef = room.connectedAt || room.answeredAt;
      const durationSeconds = startRef
        ? Math.max(1, Math.round((now - startRef) / 1000))
        : 0;
      const { recipientIds } = removeCallRoom(callId);
      expiredCalls.push(callId);
      publishCommEventToMany(recipientIds, {
        type: "call:ended",
        callId,
        conversationId: room.conversationId,
        reason,
      });
      void persistExpiredCallOutcome(callId, dbStatus, now, durationSeconds).catch(() => {});
    }
  }

  for (const [key, list] of Array.from(pendingSignals.entries())) {
    const fresh = list.filter((s) => now - s.createdAt <= RTC_SIGNAL_BUFFER_TTL_MS);
    if (fresh.length === 0) {
      pendingSignals.delete(key);
    } else if (fresh.length !== list.length) {
      pendingSignals.set(key, fresh);
    }
  }

  return { expiredPresence, expiredCalls };
}

async function persistExpiredCallOutcome(
  callId: string,
  status: "missed" | "ended",
  endedAtMs: number,
  durationSeconds: number
) {
  const mongoose = (await import("mongoose")).default;
  if (mongoose.connection.readyState !== 1) return;
  const endedAt = new Date(endedAtMs);
  const CallSession = (await import("@/models/CallSession")).default;
  const ChatMessage = (await import("@/models/ChatMessage")).default;
  await CallSession.updateOne(
    { _id: callId, status: { $in: ["ringing", "active"] } },
    {
      $set: {
        status,
        endedAt,
        durationSeconds,
      },
    }
  );
  await ChatMessage.updateOne(
    { "callMetadata.callId": callId },
    {
      $set: {
        "callMetadata.status": status,
        "callMetadata.durationSeconds": durationSeconds,
      },
    }
  );
}

function ensureGcLoop() {
  if (globalHub.commGcTimer) return;
  const timer = setInterval(() => {
    runRealtimeHubGC();
  }, 15_000);
  // Allow Node / Jest processes to exit cleanly without holding the event loop open
  if (typeof timer.unref === "function") {
    timer.unref();
  }
  globalHub.commGcTimer = timer;
}

export function clearRealtimeHubForTests() {
  presenceMap.clear();
  activeCalls.clear();
  roomCodeIndex.clear();
  pendingSignals.clear();
  globalHub.commSignalSeq = 0;
  if (globalHub.commGcTimer) {
    clearInterval(globalHub.commGcTimer);
    globalHub.commGcTimer = null;
  }
}
