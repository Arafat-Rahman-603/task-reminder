"use client";

import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  Check,
  ChevronDown,
  Copy,
  Hand,
  LayoutGrid,
  Lock,
  Maximize2,
  MessageSquare,
  Mic,
  MicOff,
  MonitorUp,
  PhoneOff,
  Send,
  Settings2,
  Share2,
  Smile,
  Sparkles,
  Unlock,
  UserX,
  Users,
  Video,
  VideoOff,
  X,
} from "lucide-react";
import { useComm } from "@/context/CommContext";
import { CommAvatar } from "@/components/comm/CommAvatar";
import type {
  CallParticipantDTO,
  CommConversationDTO,
  CommMessageDTO,
  CommRealtimeEvent,
} from "@/lib/comm/types";
import { subscribeToCommEvents } from "@/lib/notifications/notification-events";

function formatCallDuration(seconds: number): string {
  const safe = Math.max(0, Math.floor(seconds));
  const hrs = Math.floor(safe / 3600);
  const mins = Math.floor((safe % 3600) / 60);
  const secs = safe % 60;
  const pad = (n: number) => String(n).padStart(2, "0");
  return hrs > 0 ? `${hrs}:${pad(mins)}:${pad(secs)}` : `${pad(mins)}:${pad(secs)}`;
}

interface VideoTileProps {
  participant: CallParticipantDTO;
  stream: MediaStream | null;
  isLocal: boolean;
  isScreenSpotlight?: boolean;
  compact?: boolean;
}

function VideoTile({
  participant,
  stream,
  isLocal,
  isScreenSpotlight = false,
  compact = false,
}: VideoTileProps) {
  const videoRef = useRef<HTMLVideoElement | null>(null);

  useEffect(() => {
    const el = videoRef.current;
    if (!el) return;
    if (el.srcObject !== stream) {
      el.srcObject = stream;
    }
    return () => {
      if (el.srcObject) {
        el.srcObject = null;
      }
    };
  }, [stream]);

  const hasLiveVideo = Boolean(
    stream &&
      stream.getVideoTracks().some((t) => t.readyState === "live" && t.enabled) &&
      (participant.media.videoEnabled || participant.media.screenSharing || isScreenSpotlight)
  );

  return (
    <div
      className={`relative flex items-center justify-center overflow-hidden rounded-2xl border border-outline-variant/50 bg-surface-container-low shadow-sm ${
        isScreenSpotlight
          ? "h-full min-h-[260px] w-full"
          : compact
            ? "aspect-video h-28 shrink-0 w-48"
            : "aspect-video h-full min-h-[180px] w-full"
      }`}
    >
      <video
        ref={videoRef}
        autoPlay
        playsInline
        muted={isLocal}
        className={
          hasLiveVideo
            ? `h-full w-full ${
                isScreenSpotlight ? "object-contain bg-black/90" : "object-cover"
              } ${isLocal && !participant.media.screenSharing && !isScreenSpotlight ? "scale-x-[-1]" : ""}`
            : "pointer-events-none absolute h-px w-px opacity-0"
        }
      />

      {!hasLiveVideo && (
        <div className="flex flex-col items-center justify-center gap-2 p-4 text-center">
          <CommAvatar
            name={participant.name}
            userId={participant.userId}
            avatarUrl={participant.avatarUrl}
            size={compact ? "md" : "lg"}
            shape="squircle"
          />
          {!compact && (
            <span className="text-xs text-on-surface-variant">Camera off</span>
          )}
        </div>
      )}

      {/* Top status badges */}
      <div className="absolute left-2.5 top-2.5 flex items-center gap-1.5">
        {(participant.media.screenSharing || isScreenSpotlight) && (
          <span className="inline-flex items-center gap-1 rounded-full bg-stitch-primary px-2.5 py-0.5 text-[11px] font-medium text-on-primary shadow">
            <MonitorUp className="h-3 w-3" />
            <span>Presenting</span>
          </span>
        )}
        {participant.media.handRaised && (
          <span className="inline-flex items-center gap-1 rounded-full bg-amber-500 px-2.5 py-0.5 text-[11px] font-semibold text-white shadow">
            <Hand className="h-3 w-3" />
            <span>Hand raised</span>
          </span>
        )}
      </div>

      {/* Bottom name & mic pill */}
      <div className="absolute bottom-2.5 left-2.5 right-2.5 flex items-center justify-between gap-2">
        <span className="truncate rounded-lg bg-surface-container-highest/90 px-2.5 py-1 text-xs font-medium text-on-surface backdrop-blur-sm">
          {isLocal ? `${participant.name} (You)` : participant.name}
        </span>
        <span
          className={`flex h-7 w-7 shrink-0 items-center justify-center rounded-full backdrop-blur-sm ${
            participant.media.audioEnabled
              ? "bg-surface-container-highest/90 text-emerald-500"
              : "bg-error/90 text-on-error"
          }`}
          title={participant.media.audioEnabled ? "Mic active" : "Mic muted"}
        >
          {participant.media.audioEnabled ? (
            <Mic className="h-3.5 w-3.5" />
          ) : (
            <MicOff className="h-3.5 w-3.5" />
          )}
        </span>
      </div>
    </div>
  );
}

const CALL_REACTIONS = ["👍", "❤️", "😂", "👏", "🔥", "🎉"];

export function CallStageModal() {
  const {
    currentUser,
    activeCall,
    isMinimized,
    setIsMinimized,
    localStream,
    localScreenStream,
    remoteStreams,
    localMedia,
    callError,
    clearCallError,
    reactions,
    leaveActiveCall,
    endActiveCallForEveryone,
    toggleAudio,
    toggleVideo,
    toggleScreenShare,
    toggleHandRaise,
    sendCallReaction,
    switchAudioDevice,
    switchVideoDevice,
    toggleRoomLock,
    kickParticipant,
  } = useComm();

  const [elapsedSeconds, setElapsedSeconds] = useState(0);
  const [layoutMode, setLayoutMode] = useState<"auto" | "gallery">("auto");
  const [drawerTab, setDrawerTab] = useState<"closed" | "participants" | "chat">("closed");
  const [showEmojiPicker, setShowEmojiPicker] = useState(false);
  const [showDeviceMenu, setShowDeviceMenu] = useState(false);
  const [showShareSheet, setShowShareSheet] = useState(false);
  const [copiedLink, setCopiedLink] = useState(false);
  const [copiedCode, setCopiedCode] = useState(false);

  const [audioDevices, setAudioDevices] = useState<MediaDeviceInfo[]>([]);
  const [videoDevices, setVideoDevices] = useState<MediaDeviceInfo[]>([]);
  const [selectedAudioId, setSelectedAudioId] = useState("");
  const [selectedVideoId, setSelectedVideoId] = useState("");

  // Optional in-call conversation chat state
  const [inCallMessages, setInCallMessages] = useState<CommMessageDTO[]>([]);
  const [chatDraft, setChatDraft] = useState("");
  const [sendingChat, setSendingChat] = useState(false);

  // Share to chat picker state
  const [shareConversations, setShareConversations] = useState<CommConversationDTO[]>([]);
  const [sharedToIds, setSharedToIds] = useState<Record<string, boolean>>({});

  // Elapsed timer
  useEffect(() => {
    if (!activeCall) return;
    const update = () => {
      setElapsedSeconds(Math.max(0, Math.floor((Date.now() - activeCall.startedAt) / 1000)));
    };
    const initTimer = window.setTimeout(update, 0);
    const timer = window.setInterval(update, 1000);
    return () => {
      window.clearTimeout(initTimer);
      window.clearInterval(timer);
    };
  }, [activeCall]);

  // Enumerate media devices when settings menu is opened
  useEffect(() => {
    if (!showDeviceMenu || typeof navigator === "undefined" || !navigator.mediaDevices?.enumerateDevices) {
      return;
    }
    let cancelled = false;
    void navigator.mediaDevices.enumerateDevices().then((devices) => {
      if (cancelled) return;
      setAudioDevices(devices.filter((d) => d.kind === "audioinput"));
      setVideoDevices(devices.filter((d) => d.kind === "videoinput"));
    });
    return () => {
      cancelled = true;
    };
  }, [showDeviceMenu]);

  // Load accepted conversations when Share Sheet opens
  useEffect(() => {
    if (!showShareSheet) return;
    let cancelled = false;
    void fetch("/api/comm/conversations", { cache: "no-store" })
      .then((res) => (res.ok ? res.json() : null))
      .then((data: { conversations?: CommConversationDTO[] } | null) => {
        if (!cancelled && data?.conversations) {
          setShareConversations(
            data.conversations.filter((c) => c.requestStatus === "accepted" && !c.isBlockedByMe && !c.isBlockedByPeer)
          );
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [showShareSheet]);

  // Load recent conversation messages if user opens In-Call Chat tab
  useEffect(() => {
    const convId = activeCall?.conversationId;
    if (!convId || drawerTab !== "chat") return;

    let cancelled = false;
    void fetch(`/api/comm/conversations/${encodeURIComponent(convId)}/messages?limit=30`, {
      cache: "no-store",
    })
      .then((res) => (res.ok ? res.json() : null))
      .then((data: { messages?: CommMessageDTO[] } | null) => {
        if (!cancelled && data?.messages) {
          setInCallMessages(data.messages);
        }
      })
      .catch(() => {});

    const unsub = subscribeToCommEvents((ev: CommRealtimeEvent) => {
      if (ev.type === "chat:message" && ev.conversationId === convId) {
        setInCallMessages((prev) =>
          prev.some((m) => m.id === ev.message.id) ? prev : [...prev, ev.message]
        );
      }
    });

    return () => {
      cancelled = true;
      unsub();
    };
  }, [activeCall?.conversationId, drawerTab]);

  const participantsList = useMemo<CallParticipantDTO[]>(() => {
    if (!activeCall) return [];
    const hasMe = activeCall.participants.some((p) => p.userId === currentUser.id);
    const list = activeCall.participants.map((p) =>
      p.userId === currentUser.id ? { ...p, media: localMedia } : p
    );
    if (!hasMe) {
      list.unshift({
        userId: currentUser.id,
        name: currentUser.name,
        avatarUrl: currentUser.avatarUrl,
        joinedAt: activeCall.startedAt,
        media: localMedia,
      });
    }
    return list;
  }, [activeCall, currentUser, localMedia]);

  if (!activeCall) return null;

  const meetUrl =
    typeof window !== "undefined"
      ? `${window.location.origin}/dashboard/messages/meet/${activeCall.roomCode}`
      : `/dashboard/messages/meet/${activeCall.roomCode}`;

  const handleCopyMeetLink = () => {
    if (typeof navigator === "undefined" || !navigator.clipboard) return;
    void navigator.clipboard.writeText(meetUrl).then(() => {
      setCopiedLink(true);
      window.setTimeout(() => setCopiedLink(false), 2000);
    });
  };

  const handleCopyCode = () => {
    if (typeof navigator === "undefined" || !navigator.clipboard) return;
    void navigator.clipboard.writeText(activeCall.roomCode).then(() => {
      setCopiedCode(true);
      window.setTimeout(() => setCopiedCode(false), 2000);
    });
  };

  const handleNativeShare = async () => {
    if (typeof navigator === "undefined" || typeof navigator.share !== "function") {
      handleCopyMeetLink();
      return;
    }
    try {
      await navigator.share({
        title: activeCall.title,
        text: `Join my Manageo Meet (${activeCall.roomCode})`,
        url: meetUrl,
      });
    } catch {
      // cancelled
    }
  };

  const handleShareToConversation = async (convId: string) => {
    const res = await fetch(
      `/api/comm/conversations/${encodeURIComponent(convId)}/messages`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          content: `Join Meet "${activeCall.title}" (Code: ${activeCall.roomCode})\n${meetUrl}`,
        }),
      }
    );
    if (res.ok) {
      setSharedToIds((prev) => ({ ...prev, [convId]: true }));
    }
  };

  const handleSendInCallChat = async (e: React.FormEvent) => {
    e.preventDefault();
    const convId = activeCall.conversationId;
    const text = chatDraft.trim();
    if (!convId || !text || sendingChat) return;
    setSendingChat(true);
    try {
      const res = await fetch(
        `/api/comm/conversations/${encodeURIComponent(convId)}/messages`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ content: text }),
        }
      );
      if (res.ok) {
        const data = (await res.json()) as { message?: CommMessageDTO };
        setChatDraft("");
        if (data.message) {
          setInCallMessages((prev) =>
            prev.some((m) => m.id === data.message!.id) ? prev : [...prev, data.message!]
          );
        }
      }
    } finally {
      setSendingChat(false);
    }
  };

  const remotePresenter = participantsList.find(
    (p) => p.userId !== currentUser.id && p.media.screenSharing
  );
  const useSpotlight =
    layoutMode === "auto" && (Boolean(localScreenStream) || Boolean(remotePresenter));

  const gridColsClass =
    participantsList.length <= 1
      ? "grid-cols-1 max-w-3xl mx-auto"
      : participantsList.length === 2
        ? "grid-cols-1 md:grid-cols-2 max-w-5xl mx-auto"
        : participantsList.length <= 4
          ? "grid-cols-1 sm:grid-cols-2 max-w-5xl mx-auto"
          : "grid-cols-1 sm:grid-cols-2 lg:grid-cols-3";

  const isHost = activeCall.hostId === currentUser.id;

  // Minimized Floating PiP Pill (bottom-left so it never overlaps bottom-right AiAssistantWidget)
  if (isMinimized) {
    return (
      <div className="fixed bottom-20 left-4 z-40 flex items-center gap-3 rounded-2xl border border-outline-variant/60 bg-surface-container-high/95 px-3.5 py-2.5 text-on-surface shadow-2xl backdrop-blur-md md:bottom-6 md:left-72">
        <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-emerald-500/15 text-emerald-500">
          {activeCall.mode === "video" ? (
            <Video className="h-4 w-4" />
          ) : (
            <Mic className="h-4 w-4" />
          )}
        </div>
        <div className="min-w-0 max-w-[160px]">
          <p className="truncate text-xs font-semibold text-on-surface">
            {activeCall.title}
          </p>
          <p className="text-[11px] text-on-surface-variant">
            {formatCallDuration(elapsedSeconds)} · {participantsList.length} in call
          </p>
        </div>

        <button
          type="button"
          onClick={() => void toggleAudio()}
          className={`flex h-8 w-8 items-center justify-center rounded-xl transition ${
            localMedia.audioEnabled
              ? "bg-surface-container text-on-surface hover:bg-surface-container-highest"
              : "bg-error text-on-error"
          }`}
          title={localMedia.audioEnabled ? "Mute mic" : "Unmute mic"}
        >
          {localMedia.audioEnabled ? (
            <Mic className="h-3.5 w-3.5" />
          ) : (
            <MicOff className="h-3.5 w-3.5" />
          )}
        </button>

        <button
          type="button"
          onClick={() => setIsMinimized(false)}
          className="flex h-8 w-8 items-center justify-center rounded-xl bg-stitch-primary text-on-primary transition hover:opacity-90"
          title="Expand call window"
        >
          <Maximize2 className="h-3.5 w-3.5" />
        </button>

        <button
          type="button"
          onClick={() => void leaveActiveCall()}
          className="flex h-8 w-8 items-center justify-center rounded-xl bg-error text-on-error transition hover:opacity-90"
          title="Leave call"
        >
          <PhoneOff className="h-3.5 w-3.5" />
        </button>
      </div>
    );
  }

  return (
    <div className="fixed inset-0 z-50 flex flex-col bg-stitch-background text-on-surface">
      {/* Header Bar */}
      <header className="flex shrink-0 items-center justify-between gap-3 border-b border-outline-variant/40 bg-surface-container-low/90 px-4 py-3 backdrop-blur-md">
        <div className="flex min-w-0 items-center gap-3">
          <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-2xl border border-sky-400/25 bg-[#1b2940] text-sky-300 shadow-inner">
            {activeCall.mode === "video" ? (
              <Video className="h-4 w-4" />
            ) : (
              <Sparkles className="h-4 w-4" />
            )}
          </div>
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <h2 className="truncate text-sm font-semibold text-on-surface md:text-base">
                {activeCall.title}
              </h2>
              <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/15 px-2 py-0.5 text-[11px] font-medium text-emerald-500">
                <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-emerald-500" />
                {formatCallDuration(elapsedSeconds)}
              </span>
              {activeCall.isLocked && (
                <span className="inline-flex items-center gap-1 rounded-full bg-amber-500/15 px-2 py-0.5 text-[10px] font-semibold text-amber-500">
                  <Lock className="h-3 w-3" />
                  <span>Locked</span>
                </span>
              )}
            </div>
            <p className="truncate text-xs text-on-surface-variant">
              Room: <span className="font-mono">{activeCall.roomCode}</span> · Free P2P WebRTC
            </p>
          </div>
        </div>

        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => {
              setShowShareSheet((s) => !s);
              setShowDeviceMenu(false);
              setShowEmojiPicker(false);
            }}
            className="inline-flex items-center gap-1.5 rounded-xl bg-primary-container/70 px-3 py-1.5 text-xs font-semibold text-on-primary-container transition hover:opacity-90"
          >
            <Share2 className="h-3.5 w-3.5" />
            <span>Share / Invite</span>
          </button>

          {isHost && (
            <button
              type="button"
              onClick={() => void toggleRoomLock()}
              className="hidden items-center gap-1.5 rounded-xl border border-outline-variant/60 bg-surface-container px-2.5 py-1.5 text-xs font-medium text-on-surface transition hover:bg-surface-container-high sm:inline-flex"
              title={activeCall.isLocked ? "Unlock room" : "Lock room"}
            >
              {activeCall.isLocked ? (
                <Lock className="h-3.5 w-3.5 text-amber-500" />
              ) : (
                <Unlock className="h-3.5 w-3.5" />
              )}
              <span>{activeCall.isLocked ? "Unlock" : "Lock"}</span>
            </button>
          )}

          {(localScreenStream || remotePresenter) && (
            <button
              type="button"
              onClick={() => setLayoutMode((m) => (m === "auto" ? "gallery" : "auto"))}
              className="inline-flex items-center gap-1.5 rounded-xl border border-outline-variant/60 bg-surface-container px-3 py-1.5 text-xs font-medium text-on-surface transition hover:bg-surface-container-high"
              title="Toggle Spotlight / Gallery layout"
            >
              <LayoutGrid className="h-3.5 w-3.5" />
              <span className="hidden sm:inline">
                {layoutMode === "auto" ? "Gallery" : "Spotlight"}
              </span>
            </button>
          )}

          <button
            type="button"
            onClick={() => setIsMinimized(true)}
            className="inline-flex items-center gap-1 rounded-xl border border-outline-variant/60 bg-surface-container px-2.5 py-1.5 text-xs font-medium text-on-surface transition hover:bg-surface-container-high"
            title="Minimize call to floating PiP"
          >
            <ChevronDown className="h-4 w-4" />
            <span className="hidden md:inline">Minimize</span>
          </button>
        </div>
      </header>

      {/* Non-fatal warning banner */}
      {callError && (
        <div className="flex items-center justify-between gap-2 bg-error-container px-4 py-2 text-xs text-on-error-container">
          <span>{callError}</span>
          <button
            type="button"
            onClick={clearCallError}
            className="rounded p-1 hover:bg-black/10"
            aria-label="Dismiss call notice"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}

      {/* Share & Invite Popover Sheet */}
      {showShareSheet && (
        <div className="absolute right-4 top-16 z-40 w-[min(92vw,360px)] rounded-3xl border border-outline-variant/60 bg-surface-container-high p-4 shadow-2xl">
          <div className="mb-3 flex items-center justify-between">
            <h3 className="text-xs font-bold uppercase tracking-wider text-on-surface">
              Share Meeting Invite
            </h3>
            <button
              type="button"
              onClick={() => setShowShareSheet(false)}
              className="rounded-lg p-1 text-on-surface-variant hover:bg-surface-container-highest"
            >
              <X className="h-4 w-4" />
            </button>
          </div>

          <div className="space-y-2 text-xs">
            <div className="flex items-center gap-2 rounded-xl border border-outline-variant/60 bg-surface-container px-3 py-2">
              <span className="min-w-0 flex-1 truncate font-mono text-[11px] text-on-surface">
                {meetUrl}
              </span>
              <button
                type="button"
                onClick={handleCopyMeetLink}
                className="inline-flex shrink-0 items-center gap-1 rounded-lg bg-stitch-primary px-2.5 py-1 text-[11px] font-semibold text-on-primary"
              >
                {copiedLink ? <Check className="h-3 w-3" /> : <Copy className="h-3 w-3" />}
                <span>{copiedLink ? "Copied" : "Copy Link"}</span>
              </button>
            </div>

            <div className="flex gap-2">
              <button
                type="button"
                onClick={handleCopyCode}
                className="flex flex-1 items-center justify-center gap-1.5 rounded-xl border border-outline-variant/60 bg-surface-container py-2 text-xs font-semibold text-on-surface hover:bg-surface-container-highest"
              >
                {copiedCode ? <Check className="h-3.5 w-3.5 text-emerald-500" /> : <Copy className="h-3.5 w-3.5" />}
                <span>Code: {activeCall.roomCode}</span>
              </button>
              <button
                type="button"
                onClick={() => void handleNativeShare()}
                className="inline-flex items-center justify-center gap-1.5 rounded-xl border border-outline-variant/60 bg-surface-container px-3 py-2 text-xs font-semibold text-on-surface hover:bg-surface-container-highest"
              >
                <Share2 className="h-3.5 w-3.5" />
                <span>Share</span>
              </button>
            </div>

            {isHost && (
              <label className="flex items-center justify-between rounded-xl bg-surface-container px-3 py-2">
                <span className="font-medium text-on-surface">Lock room (invited only)</span>
                <input
                  type="checkbox"
                  checked={Boolean(activeCall.isLocked)}
                  onChange={() => void toggleRoomLock()}
                  className="h-4 w-4 accent-stitch-primary"
                />
              </label>
            )}

            {shareConversations.length > 0 && (
              <div className="pt-1">
                <p className="mb-1.5 text-[11px] font-semibold text-on-surface-variant">
                  Send Invite Directly to a Chat or Group
                </p>
                <div className="max-h-40 space-y-1 overflow-y-auto">
                  {shareConversations.slice(0, 8).map((c) => (
                    <div
                      key={c.id}
                      className="flex items-center justify-between gap-2 rounded-xl bg-surface-container px-2.5 py-1.5"
                    >
                      <span className="truncate font-medium text-on-surface">{c.name}</span>
                      <button
                        type="button"
                        disabled={Boolean(sharedToIds[c.id])}
                        onClick={() => void handleShareToConversation(c.id)}
                        className="rounded-lg bg-stitch-primary px-2.5 py-1 text-[11px] font-semibold text-on-primary disabled:bg-emerald-600"
                      >
                        {sharedToIds[c.id] ? "Sent" : "Send"}
                      </button>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>
        </div>
      )}

      {/* Main Content Area + Side Drawer */}
      <div className="relative flex min-h-0 flex-1 overflow-hidden">
        {/* Video Stage */}
        <div className="relative flex min-h-0 flex-1 flex-col overflow-y-auto p-3 md:p-5">
          {reactions.length > 0 && (
            <div className="pointer-events-none absolute bottom-6 left-6 z-20 flex flex-wrap gap-2">
              {reactions.map((r) => (
                <div
                  key={r.id}
                  className="animate-bounce rounded-full border border-outline-variant/50 bg-surface-container-high/90 px-3 py-1.5 text-sm shadow-lg backdrop-blur-md"
                >
                  <span className="mr-1.5 text-base">{r.emoji}</span>
                  <span className="text-xs font-medium text-on-surface">{r.userName}</span>
                </div>
              ))}
            </div>
          )}

          {useSpotlight ? (
            <div className="flex h-full min-h-0 flex-col gap-3">
              <div className="min-h-0 flex-1">
                {localScreenStream ? (
                  <VideoTile
                    participant={{
                      userId: currentUser.id,
                      name: `${currentUser.name} (Screen)`,
                      avatarUrl: currentUser.avatarUrl,
                      joinedAt: activeCall.startedAt,
                      media: { ...localMedia, screenSharing: true, videoEnabled: true },
                    }}
                    stream={localScreenStream}
                    isLocal={true}
                    isScreenSpotlight={true}
                  />
                ) : remotePresenter ? (
                  <VideoTile
                    participant={remotePresenter}
                    stream={remoteStreams[remotePresenter.userId] || null}
                    isLocal={false}
                    isScreenSpotlight={true}
                  />
                ) : null}
              </div>

              <div className="flex gap-3 overflow-x-auto pb-1">
                {participantsList.map((p) => {
                  const isMe = p.userId === currentUser.id;
                  return (
                    <VideoTile
                      key={p.userId}
                      participant={p}
                      stream={isMe ? localStream : remoteStreams[p.userId] || null}
                      isLocal={isMe}
                      compact={true}
                    />
                  );
                })}
              </div>
            </div>
          ) : (
            <div className={`grid h-full w-full auto-rows-fr gap-3 ${gridColsClass}`}>
              {participantsList.map((p) => {
                const isMe = p.userId === currentUser.id;
                return (
                  <VideoTile
                    key={p.userId}
                    participant={p}
                    stream={isMe ? localStream : remoteStreams[p.userId] || null}
                    isLocal={isMe}
                  />
                );
              })}
            </div>
          )}
        </div>

        {/* Right Side Drawer: Participants or In-Call Chat */}
        {drawerTab !== "closed" && (
          <aside className="flex w-full shrink-0 flex-col border-l border-outline-variant/40 bg-surface-container-low sm:w-80">
            <div className="flex items-center justify-between border-b border-outline-variant/40 px-4 py-3">
              <div className="flex items-center gap-1 rounded-xl bg-surface-container p-1">
                <button
                  type="button"
                  onClick={() => setDrawerTab("participants")}
                  className={`rounded-lg px-2.5 py-1 text-xs font-medium transition ${
                    drawerTab === "participants"
                      ? "bg-stitch-primary text-on-primary"
                      : "text-on-surface-variant hover:text-on-surface"
                  }`}
                >
                  People ({participantsList.length})
                </button>
                {activeCall.conversationId && (
                  <button
                    type="button"
                    onClick={() => setDrawerTab("chat")}
                    className={`rounded-lg px-2.5 py-1 text-xs font-medium transition ${
                      drawerTab === "chat"
                        ? "bg-stitch-primary text-on-primary"
                        : "text-on-surface-variant hover:text-on-surface"
                    }`}
                  >
                    Chat
                  </button>
                )}
              </div>
              <button
                type="button"
                onClick={() => setDrawerTab("closed")}
                className="rounded-lg p-1.5 text-on-surface-variant hover:bg-surface-container-high"
                aria-label="Close side drawer"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            {drawerTab === "participants" ? (
              <div className="flex-1 space-y-2 overflow-y-auto p-3">
                {participantsList.map((p) => (
                  <div
                    key={p.userId}
                    className="flex items-center justify-between rounded-xl border border-outline-variant/40 bg-surface-container px-3 py-2"
                  >
                    <div className="flex min-w-0 items-center gap-2.5">
                      <CommAvatar
                        name={p.name}
                        userId={p.userId}
                        avatarUrl={p.avatarUrl}
                        size="sm"
                      />
                      <div className="min-w-0">
                        <p className="truncate text-xs font-medium text-on-surface">
                          {p.userId === currentUser.id ? `${p.name} (You)` : p.name}
                        </p>
                        <p className="text-[11px] text-on-surface-variant">
                          {p.userId === activeCall.hostId ? "Host" : "Participant"}
                        </p>
                      </div>
                    </div>
                    <div className="flex items-center gap-1.5 text-on-surface-variant">
                      {p.media.handRaised && <Hand className="h-3.5 w-3.5 text-amber-500" />}
                      {p.media.audioEnabled ? (
                        <Mic className="h-3.5 w-3.5 text-emerald-500" />
                      ) : (
                        <MicOff className="h-3.5 w-3.5 text-error" />
                      )}
                      {p.media.videoEnabled ? (
                        <Video className="h-3.5 w-3.5 text-emerald-500" />
                      ) : (
                        <VideoOff className="h-3.5 w-3.5" />
                      )}
                      {isHost && p.userId !== currentUser.id && (
                        <button
                          type="button"
                          onClick={() => void kickParticipant(p.userId)}
                          className="ml-1 rounded-lg p-1 text-error hover:bg-surface-container-highest"
                          title={`Remove ${p.name}`}
                        >
                          <UserX className="h-3.5 w-3.5" />
                        </button>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            ) : (
              <div className="flex min-h-0 flex-1 flex-col">
                <div className="flex-1 space-y-2 overflow-y-auto p-3">
                  {inCallMessages.length === 0 ? (
                    <p className="py-6 text-center text-xs text-on-surface-variant">
                      No messages yet.
                    </p>
                  ) : (
                    inCallMessages.map((m) => (
                      <div
                        key={m.id}
                        className={`rounded-xl px-3 py-2 text-xs ${
                          m.senderId === currentUser.id
                            ? "ml-6 bg-stitch-primary text-on-primary"
                            : "mr-6 bg-surface-container text-on-surface"
                        }`}
                      >
                        <p className="mb-0.5 text-[10px] font-semibold opacity-75">
                          {m.senderName}
                        </p>
                        <p className="whitespace-pre-wrap break-words">
                          {m.isDeleted ? "Message deleted" : m.content}
                        </p>
                      </div>
                    ))
                  )}
                </div>

                <form
                  onSubmit={handleSendInCallChat}
                  className="flex items-center gap-2 border-t border-outline-variant/40 p-3"
                >
                  <input
                    type="text"
                    value={chatDraft}
                    onChange={(e) => setChatDraft(e.target.value)}
                    placeholder="Send message to call..."
                    className="min-w-0 flex-1 rounded-xl border border-outline-variant/60 bg-surface-container px-3 py-2 text-xs text-on-surface placeholder:text-on-surface-variant focus:border-stitch-primary focus:outline-none"
                  />
                  <button
                    type="submit"
                    disabled={!chatDraft.trim() || sendingChat}
                    className="flex h-8 w-8 items-center justify-center rounded-xl bg-stitch-primary text-on-primary disabled:opacity-50"
                    aria-label="Send in-call message"
                  >
                    <Send className="h-3.5 w-3.5" />
                  </button>
                </form>
              </div>
            )}
          </aside>
        )}
      </div>

      {/* Bottom Controls Dock */}
      <footer className="relative flex shrink-0 flex-wrap items-center justify-center gap-2 border-t border-outline-variant/40 bg-surface-container-low/95 px-3 py-3 backdrop-blur-md md:gap-3">
        {/* Device Settings Popover */}
        {showDeviceMenu && (
          <div className="absolute bottom-20 left-1/2 z-30 w-[min(92vw,320px)] -translate-x-1/2 rounded-2xl border border-outline-variant/60 bg-surface-container-high p-4 shadow-2xl">
            <div className="mb-3 flex items-center justify-between">
              <span className="text-xs font-semibold text-on-surface">Audio & Video Devices</span>
              <button
                type="button"
                onClick={() => setShowDeviceMenu(false)}
                className="rounded p-1 text-on-surface-variant hover:bg-surface-container-highest"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
            <div className="space-y-3 text-xs">
              <div>
                <label className="mb-1 block text-on-surface-variant">Microphone</label>
                <select
                  value={selectedAudioId}
                  onChange={(e) => {
                    setSelectedAudioId(e.target.value);
                    void switchAudioDevice(e.target.value);
                  }}
                  className="w-full rounded-xl border border-outline-variant/60 bg-surface-container px-2.5 py-2 text-on-surface"
                >
                  <option value="">System default microphone</option>
                  {audioDevices.map((d, idx) => (
                    <option key={d.deviceId || idx} value={d.deviceId}>
                      {d.label || `Microphone ${idx + 1}`}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label className="mb-1 block text-on-surface-variant">Camera</label>
                <select
                  value={selectedVideoId}
                  onChange={(e) => {
                    setSelectedVideoId(e.target.value);
                    void switchVideoDevice(e.target.value);
                  }}
                  className="w-full rounded-xl border border-outline-variant/60 bg-surface-container px-2.5 py-2 text-on-surface"
                >
                  <option value="">System default camera</option>
                  {videoDevices.map((d, idx) => (
                    <option key={d.deviceId || idx} value={d.deviceId}>
                      {d.label || `Camera ${idx + 1}`}
                    </option>
                  ))}
                </select>
              </div>
            </div>
          </div>
        )}

        {/* Reaction Picker Popover */}
        {showEmojiPicker && (
          <div className="absolute bottom-20 left-1/2 z-30 flex -translate-x-1/2 items-center gap-1.5 rounded-full border border-outline-variant/60 bg-surface-container-high px-3 py-2 shadow-2xl">
            {CALL_REACTIONS.map((emoji) => (
              <button
                key={emoji}
                type="button"
                onClick={() => {
                  void sendCallReaction(emoji);
                  setShowEmojiPicker(false);
                }}
                className="rounded-full p-1.5 text-lg transition hover:scale-125 hover:bg-surface-container-highest"
              >
                {emoji}
              </button>
            ))}
          </div>
        )}

        <button
          type="button"
          onClick={() => void toggleAudio()}
          className={`flex h-11 items-center gap-2 rounded-2xl px-3.5 text-xs font-semibold transition ${
            localMedia.audioEnabled
              ? "bg-surface-container text-on-surface hover:bg-surface-container-high"
              : "bg-error text-on-error"
          }`}
          title={localMedia.audioEnabled ? "Mute microphone" : "Unmute microphone"}
        >
          {localMedia.audioEnabled ? <Mic className="h-4 w-4" /> : <MicOff className="h-4 w-4" />}
          <span className="hidden sm:inline">{localMedia.audioEnabled ? "Mute" : "Unmute"}</span>
        </button>

        <button
          type="button"
          onClick={() => void toggleVideo()}
          className={`flex h-11 items-center gap-2 rounded-2xl px-3.5 text-xs font-semibold transition ${
            localMedia.videoEnabled
              ? "bg-surface-container text-on-surface hover:bg-surface-container-high"
              : "bg-error text-on-error"
          }`}
          title={localMedia.videoEnabled ? "Turn camera off" : "Turn camera on"}
        >
          {localMedia.videoEnabled ? (
            <Video className="h-4 w-4" />
          ) : (
            <VideoOff className="h-4 w-4" />
          )}
          <span className="hidden sm:inline">
            {localMedia.videoEnabled ? "Stop Video" : "Start Video"}
          </span>
        </button>

        <button
          type="button"
          onClick={() => void toggleScreenShare()}
          className={`flex h-11 items-center gap-2 rounded-2xl px-3.5 text-xs font-semibold transition ${
            localMedia.screenSharing
              ? "bg-stitch-primary text-on-primary"
              : "bg-surface-container text-on-surface hover:bg-surface-container-high"
          }`}
          title={localMedia.screenSharing ? "Stop sharing screen" : "Share your screen"}
        >
          <MonitorUp className="h-4 w-4" />
          <span className="hidden sm:inline">
            {localMedia.screenSharing ? "Stop Share" : "Share Screen"}
          </span>
        </button>

        <button
          type="button"
          onClick={() => void toggleHandRaise()}
          className={`flex h-11 items-center justify-center rounded-2xl px-3.5 text-xs font-semibold transition ${
            localMedia.handRaised
              ? "bg-amber-500 text-white"
              : "bg-surface-container text-on-surface hover:bg-surface-container-high"
          }`}
          title="Raise or lower hand"
        >
          <Hand className="h-4 w-4" />
        </button>

        <button
          type="button"
          onClick={() => {
            setShowEmojiPicker((v) => !v);
            setShowDeviceMenu(false);
          }}
          className="flex h-11 items-center justify-center rounded-2xl bg-surface-container px-3.5 text-on-surface transition hover:bg-surface-container-high"
          title="Send reaction"
        >
          <Smile className="h-4 w-4" />
        </button>

        <button
          type="button"
          onClick={() =>
            setDrawerTab((t) => (t === "participants" ? "closed" : "participants"))
          }
          className={`flex h-11 items-center gap-1.5 rounded-2xl px-3.5 text-xs font-semibold transition ${
            drawerTab === "participants"
              ? "bg-stitch-primary text-on-primary"
              : "bg-surface-container text-on-surface hover:bg-surface-container-high"
          }`}
          title="Participants"
        >
          <Users className="h-4 w-4" />
          <span>{participantsList.length}</span>
        </button>

        {activeCall.conversationId && (
          <button
            type="button"
            onClick={() => setDrawerTab((t) => (t === "chat" ? "closed" : "chat"))}
            className={`flex h-11 items-center justify-center rounded-2xl px-3.5 transition ${
              drawerTab === "chat"
                ? "bg-stitch-primary text-on-primary"
                : "bg-surface-container text-on-surface hover:bg-surface-container-high"
            }`}
            title="In-call chat"
          >
            <MessageSquare className="h-4 w-4" />
          </button>
        )}

        <button
          type="button"
          onClick={() => {
            setShowDeviceMenu((v) => !v);
            setShowEmojiPicker(false);
          }}
          className="flex h-11 items-center justify-center rounded-2xl bg-surface-container px-3.5 text-on-surface transition hover:bg-surface-container-high"
          title="Microphone & camera settings"
        >
          <Settings2 className="h-4 w-4" />
        </button>

        <button
          type="button"
          onClick={() => void leaveActiveCall()}
          className="flex h-11 items-center gap-2 rounded-2xl bg-error px-4 text-xs font-semibold text-on-error transition hover:opacity-90"
        >
          <PhoneOff className="h-4 w-4" />
          <span>Leave</span>
        </button>

        {isHost && activeCall.isGroup && participantsList.length > 1 && (
          <button
            type="button"
            onClick={() => void endActiveCallForEveryone()}
            className="hidden h-11 items-center rounded-2xl border border-error/50 bg-error-container px-3 text-xs font-semibold text-on-error-container transition hover:opacity-90 md:inline-flex"
            title="End call for everyone"
          >
            End All
          </button>
        )}
      </footer>
    </div>
  );
}
