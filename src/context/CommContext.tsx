"use client";

import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
} from "react";
import type {
  ActiveCallDTO,
  AiIncidentCallDTO,
  CallParticipantMediaState,
  CallReactionBurst,
  CommRealtimeEvent,
  CommSettingsDTO,
} from "@/lib/comm/types";
import { WebRTCMeshManager } from "@/lib/comm/webrtc-engine";
import { commRingtone } from "@/lib/comm/ringtone";
import {
  broadcastCrossTabCallControl,
  subscribeToCommEvents,
} from "@/lib/notifications/notification-events";

export interface CommCurrentUser {
  id: string;
  name: string;
  email: string;
  avatarUrl?: string;
}

interface CommContextValue {
  currentUser: CommCurrentUser;
  incomingCall: ActiveCallDTO | null;
  activeCall: ActiveCallDTO | null;
  isMinimized: boolean;
  setIsMinimized: (value: boolean) => void;
  isJoiningCall: boolean;
  localStream: MediaStream | null;
  localScreenStream: MediaStream | null;
  remoteStreams: Record<string, MediaStream>;
  localMedia: CallParticipantMediaState;
  callError: string | null;
  clearCallError: () => void;
  reactions: CallReactionBurst[];
  presenceOverrides: Record<string, boolean>;
  unreadMessagesCount: number;
  setUnreadMessagesCount: React.Dispatch<React.SetStateAction<number>>;
  commSettings: CommSettingsDTO;
  updateCommSettings: (patch: Partial<CommSettingsDTO>) => Promise<void>;
  setCommSettingsLocal: (next: CommSettingsDTO) => void;
  activeIncidentCall: AiIncidentCallDTO | null;
  acknowledgeIncident: (incidentId: string) => Promise<void>;
  resolveIncident: (incidentId: string) => Promise<void>;
  dismissIncidentCall: () => void;
  refreshUnreadCount: () => Promise<void>;
  startConversationCall: (
    conversationId: string,
    mode: "audio" | "video",
    options?: {
      callCategory?: "direct" | "professional";
      agenda?: string;
      workspaceId?: string;
      title?: string;
    }
  ) => Promise<ActiveCallDTO | null>;
  startInstantMeet: (options?: {
    title?: string;
    agenda?: string;
    callCategory?: "direct" | "professional";
    workspaceId?: string;
    mode?: "audio" | "video";
    invitedUserIds?: string[];
    isLocked?: boolean;
  }) => Promise<ActiveCallDTO | null>;
  createMeetLinkOnly: (options?: {
    title?: string;
    agenda?: string;
    callCategory?: "direct" | "professional";
    workspaceId?: string;
    mode?: "audio" | "video";
    isLocked?: boolean;
    conversationId?: string;
  }) => Promise<{ call: ActiveCallDTO; meetPath: string } | null>;
  toggleRoomLock: () => Promise<void>;
  kickParticipant: (targetUserId: string) => Promise<void>;
  muteAllParticipants: () => Promise<void>;
  joinCallRoomById: (
    callIdOrCode: string,
    options?: {
      audioEnabled?: boolean;
      videoEnabled?: boolean;
      audioDeviceId?: string;
      videoDeviceId?: string;
    }
  ) => Promise<ActiveCallDTO | null>;
  acceptIncomingCall: (modeOverride?: "audio" | "video") => Promise<void>;
  declineIncomingCall: () => Promise<void>;
  leaveActiveCall: () => Promise<void>;
  endActiveCallForEveryone: () => Promise<void>;
  toggleAudio: () => Promise<void>;
  toggleVideo: () => Promise<void>;
  toggleScreenShare: () => Promise<void>;
  toggleHandRaise: () => Promise<void>;
  sendCallReaction: (emoji: string) => Promise<void>;
  switchAudioDevice: (deviceId: string) => Promise<void>;
  switchVideoDevice: (deviceId: string) => Promise<void>;
}

const CommContext = createContext<CommContextValue | null>(null);

const DEFAULT_MEDIA: CallParticipantMediaState = {
  audioEnabled: true,
  videoEnabled: false,
  screenSharing: false,
  handRaised: false,
};

export function CommProvider({
  currentUser,
  children,
}: {
  currentUser: CommCurrentUser;
  children: React.ReactNode;
}) {
  const [incomingCall, setIncomingCall] = useState<ActiveCallDTO | null>(null);
  const [activeCall, setActiveCall] = useState<ActiveCallDTO | null>(null);
  const [isMinimized, setIsMinimized] = useState(false);
  const [isJoiningCall, setIsJoiningCall] = useState(false);
  const [localStream, setLocalStream] = useState<MediaStream | null>(null);
  const [localScreenStream, setLocalScreenStream] = useState<MediaStream | null>(null);
  const [remoteStreams, setRemoteStreams] = useState<Record<string, MediaStream>>({});
  const [localMedia, setLocalMedia] = useState<CallParticipantMediaState>(DEFAULT_MEDIA);
  const [callError, setCallError] = useState<string | null>(null);
  const [reactions, setReactions] = useState<CallReactionBurst[]>([]);
  const [presenceOverrides, setPresenceOverrides] = useState<Record<string, boolean>>({});
  const [unreadMessagesCount, setUnreadMessagesCount] = useState(0);
  const [commSettings, setCommSettings] = useState<CommSettingsDTO>(() =>
    commRingtone.getConfig()
  );
  const [activeIncidentCall, setActiveIncidentCall] =
    useState<AiIncidentCallDTO | null>(null);

  const rtcRef = useRef<WebRTCMeshManager | null>(null);
  const activeCallRef = useRef<ActiveCallDTO | null>(null);
  const incomingCallRef = useRef<ActiveCallDTO | null>(null);
  const activeIncidentRef = useRef<AiIncidentCallDTO | null>(null);
  const localMediaRef = useRef<CallParticipantMediaState>(DEFAULT_MEDIA);
  const joiningCallRef = useRef(false);

  useEffect(() => {
    activeCallRef.current = activeCall;
    incomingCallRef.current = incomingCall;
    activeIncidentRef.current = activeIncidentCall;
    localMediaRef.current = localMedia;
  }, [activeCall, incomingCall, activeIncidentCall, localMedia]);

  const clearCallError = useCallback(() => setCallError(null), []);

  const refreshUnreadCount = useCallback(async () => {
    try {
      const res = await fetch("/api/comm/conversations", { cache: "no-store" });
      if (!res.ok) return;
      const data = (await res.json()) as {
        conversations?: Array<{ unreadCount?: number }>;
      };
      const total = (data.conversations || []).reduce(
        (sum, c) => sum + (c.unreadCount || 0),
        0
      );
      setUnreadMessagesCount(total);
    } catch {
      // Ignore transient network errors
    }
  }, []);

  const syncServerMedia = useCallback(
    async (callId: string, nextMedia: CallParticipantMediaState) => {
      try {
        await fetch(`/api/comm/calls/${encodeURIComponent(callId)}`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action: "media", media: nextMedia }),
        });
      } catch {
        // Non-critical
      }
    },
    []
  );

  const cleanupRtcResources = useCallback(() => {
    commRingtone.stopAllTones();
    if (rtcRef.current) {
      rtcRef.current.destroy();
      rtcRef.current = null;
    }
    setLocalStream(null);
    setLocalScreenStream(null);
    setRemoteStreams({});
    setLocalMedia(DEFAULT_MEDIA);
    setIsMinimized(false);
    setReactions([]);
  }, []);

  const createRtcManager = useCallback(
    (callId: string) => {
      if (rtcRef.current) {
        rtcRef.current.destroy();
        rtcRef.current = null;
      }

      const manager = new WebRTCMeshManager(currentUser.id, {
        onSendSignal: async (targetUserId, signalType, payload) => {
          try {
            await fetch(`/api/comm/calls/${encodeURIComponent(callId)}/signal`, {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ targetUserId, signalType, payload }),
            });
          } catch (err) {
            console.warn("Signal send failed:", err);
          }
        },
        onLocalStreamChange: (stream) => {
          setLocalStream(stream);
        },
        onLocalScreenStreamChange: (stream) => {
          setLocalScreenStream(stream);
        },
        onRemoteStreamChange: (remoteUserId, stream) => {
          setRemoteStreams((prev) => {
            if (!stream) {
              if (!(remoteUserId in prev)) return prev;
              const copy = { ...prev };
              delete copy[remoteUserId];
              return copy;
            }
            return { ...prev, [remoteUserId]: stream };
          });
        },
        onScreenShareStoppedByBrowser: () => {
          const updated: CallParticipantMediaState = {
            ...localMediaRef.current,
            screenSharing: false,
          };
          setLocalMedia(updated);
          void syncServerMedia(callId, updated);
        },
        onError: (msg) => {
          setCallError(msg);
        },
      });

      rtcRef.current = manager;
      return manager;
    },
    [currentUser.id, syncServerMedia]
  );

  // Initial unread count & comm preferences sync
  useEffect(() => {
    let cancelled = false;
    void fetch("/api/comm/conversations", { cache: "no-store" })
      .then((res) => (res.ok ? res.json() : null))
      .then((data: { conversations?: Array<{ unreadCount?: number }> } | null) => {
        if (cancelled || !data?.conversations) return;
        const total = data.conversations.reduce(
          (sum, c) => sum + (c.unreadCount || 0),
          0
        );
        setUnreadMessagesCount(total);
      })
      .catch(() => {});

    void fetch("/api/comm/preferences", { cache: "no-store" })
      .then((res) => (res.ok ? res.json() : null))
      .then((data: { commSettings?: CommSettingsDTO } | null) => {
        if (cancelled || !data?.commSettings) return;
        const synced = commRingtone.setConfig(data.commSettings);
        setCommSettings(synced);
      })
      .catch(() => {});

    return () => {
      cancelled = true;
    };
  }, []);

  // Periodically prune expired call reaction bursts (> 4.5s)
  useEffect(() => {
    if (reactions.length === 0) return;
    const timer = window.setTimeout(() => {
      const cutoff = Date.now() - 4200;
      setReactions((prev) => prev.filter((r) => r.timestamp > cutoff));
    }, 1500);
    return () => window.clearTimeout(timer);
  }, [reactions]);

  // Subscribe to singleton SSE comm channel
  useEffect(() => {
    const unsubscribe = subscribeToCommEvents((ev: CommRealtimeEvent) => {
      switch (ev.type) {
        case "presence:update": {
          setPresenceOverrides((prev) => ({ ...prev, [ev.userId]: ev.online }));
          break;
        }
        case "chat:message": {
          if (ev.message.senderId !== currentUser.id) {
            setUnreadMessagesCount((prev) => prev + 1);
            if (!activeCallRef.current && typeof document !== "undefined" && document.hidden) {
              commRingtone.playMessageChime();
            }
          }
          break;
        }
        case "chat:read": {
          if (ev.userId === currentUser.id) {
            void refreshUnreadCount();
          }
          break;
        }
        case "call:incoming": {
          const curActive = activeCallRef.current;
          if (curActive && curActive.callId === ev.call.callId) break;
          if (ev.call.hostId === currentUser.id) break;
          // Ignore incoming ring if already in another active call
          if (curActive) break;
          setIncomingCall(ev.call);
          commRingtone.startIncomingRingtone();
          break;
        }
        case "call:accepted": {
          if (incomingCallRef.current?.callId === ev.callId) {
            // Accepted from another tab or accepted by host's view
            setIncomingCall(null);
            if (!activeCallRef.current || activeCallRef.current.callId !== ev.callId) {
              commRingtone.stopAllTones();
            }
          }
          if (activeCallRef.current?.callId === ev.callId) {
            commRingtone.stopAllTones();
            setActiveCall(ev.call);
          }
          break;
        }
        case "call:declined": {
          if (incomingCallRef.current?.callId === ev.callId) {
            setIncomingCall(null);
            commRingtone.stopAllTones();
          }
          if (activeCallRef.current?.callId === ev.callId && ev.ended) {
            setCallError("Call was declined.");
            setActiveCall(null);
            cleanupRtcResources();
          }
          break;
        }
        case "call:participant_joined": {
          if (activeCallRef.current?.callId === ev.callId) {
            commRingtone.stopAllTones();
            setActiveCall(ev.call);
            rtcRef.current?.syncPeers(ev.call.participants.map((p) => p.userId));
          }
          break;
        }
        case "call:participant_left": {
          if (activeCallRef.current?.callId === ev.callId) {
            setActiveCall(ev.call);
            rtcRef.current?.syncPeers(ev.call.participants.map((p) => p.userId));
          }
          break;
        }
        case "call:media_updated": {
          if (activeCallRef.current?.callId === ev.callId) {
            setActiveCall((prev) =>
              prev && prev.callId === ev.callId
                ? {
                    ...prev,
                    participants: prev.participants.map((p) =>
                      p.userId === ev.userId ? { ...p, media: ev.media } : p
                    ),
                  }
                : prev
            );
          }
          break;
        }
        case "call:reaction": {
          if (activeCallRef.current?.callId === ev.callId) {
            setReactions((prev) => [...prev.slice(-14), ev.reaction]);
          }
          break;
        }
        case "call:ended": {
          if (incomingCallRef.current?.callId === ev.callId) {
            incomingCallRef.current = null;
            setIncomingCall(null);
            commRingtone.stopAllTones();
          }
          if (activeCallRef.current?.callId === ev.callId) {
            if (ev.reason === "declined") {
              setCallError("Call was declined.");
            } else if (ev.reason === "missed" || ev.reason === "timeout") {
              setCallError("No answer.");
            }
            activeCallRef.current = null;
            setActiveCall(null);
            cleanupRtcResources();
          }
          break;
        }
        case "call:force_mute": {
          if (
            activeCallRef.current?.callId === ev.callId &&
            ev.byUserId !== currentUser.id
          ) {
            void rtcRef.current?.toggleAudio(false);
            const mutedMedia: CallParticipantMediaState = {
              ...localMediaRef.current,
              audioEnabled: false,
            };
            localMediaRef.current = mutedMedia;
            setLocalMedia(mutedMedia);
            setCallError("The host muted all participants.");
            void syncServerMedia(ev.callId, mutedMedia);
          }
          break;
        }
        case "call:room_locked": {
          if (activeCallRef.current?.callId === ev.callId) {
            setActiveCall((prev) =>
              prev && prev.callId === ev.callId
                ? { ...prev, isLocked: ev.isLocked }
                : prev
            );
          }
          break;
        }
        case "call:kicked": {
          if (activeCallRef.current?.callId === ev.callId) {
            setCallError(ev.reason || "You were removed from the call by the host.");
            setActiveCall(null);
            cleanupRtcResources();
          }
          break;
        }
        case "ai:incident_call": {
          setActiveIncidentCall(ev.incident);
          commRingtone.startIncidentRingtone();
          break;
        }
        case "ai:incident_resolved": {
          if (activeIncidentRef.current?.incidentId === ev.incidentId) {
            setActiveIncidentCall(null);
            commRingtone.stopAllTones();
          }
          break;
        }
        case "rtc:signal": {
          if (
            activeCallRef.current?.callId === ev.callId &&
            ev.targetUserId === currentUser.id
          ) {
            void rtcRef.current?.handleIncomingSignal(
              ev.fromUserId,
              ev.signalType,
              ev.payload
            );
          }
          break;
        }
      }
    });

    return () => {
      unsubscribe();
    };
  }, [cleanupRtcResources, currentUser.id, refreshUnreadCount, syncServerMedia]);

  // Guaranteed cleanup on tab close / unload / unmount
  useEffect(() => {
    const handleUnload = () => {
      const call = activeCallRef.current;
      if (call) {
        try {
          void fetch(`/api/comm/calls/${encodeURIComponent(call.callId)}`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ action: "leave" }),
            keepalive: true,
          });
        } catch {
          // Ignore unload error
        }
      }
      commRingtone.stopAllTones();
      rtcRef.current?.destroy();
    };

    window.addEventListener("pagehide", handleUnload);
    window.addEventListener("beforeunload", handleUnload);
    return () => {
      window.removeEventListener("pagehide", handleUnload);
      window.removeEventListener("beforeunload", handleUnload);
      handleUnload();
    };
  }, []);

  const enterCallRoom = useCallback(
    async (
      call: ActiveCallDTO,
      options?: {
        audioEnabled?: boolean;
        videoEnabled?: boolean;
        audioDeviceId?: string;
        videoDeviceId?: string;
        playOutgoingTone?: boolean;
      }
    ) => {
      // Update refs and UI stage SYNCHRONOUSLY before awaiting hardware permissions so
      // 1-click join opens the stage immediately and incoming WebRTC offers never drop.
      setCallError(null);
      incomingCallRef.current = null;
      setIncomingCall(null);
      setIsMinimized(false);
      activeCallRef.current = call;
      setActiveCall(call);

      const manager = createRtcManager(call.callId);
      const wantAudio = options?.audioEnabled ?? true;
      const wantVideo = options?.videoEnabled ?? call.mode === "video";

      const initialMedia: CallParticipantMediaState = {
        audioEnabled: wantAudio,
        videoEnabled: wantVideo,
        screenSharing: false,
        handRaised: false,
      };
      localMediaRef.current = initialMedia;
      setLocalMedia(initialMedia);

      if (options?.playOutgoingTone && call.participants.length <= 1 && call.invitedUserIds.length > 0) {
        commRingtone.startOutgoingRingtone();
      } else {
        commRingtone.stopAllTones();
      }

      const actual = await manager.initLocalMedia({
        audio: wantAudio,
        video: wantVideo,
        audioDeviceId: options?.audioDeviceId,
        videoDeviceId: options?.videoDeviceId,
      });

      // Bail out cleanly if user hung up while permission dialog was open
      if (!activeCallRef.current || activeCallRef.current.callId !== call.callId) {
        manager.destroy();
        return;
      }

      const nextMedia: CallParticipantMediaState = {
        audioEnabled: actual.audioEnabled,
        videoEnabled: actual.videoEnabled,
        screenSharing: false,
        handRaised: false,
      };
      localMediaRef.current = nextMedia;
      setLocalMedia(nextMedia);

      const latestParticipants = activeCallRef.current.participants || call.participants;
      manager.syncPeers(latestParticipants.map((p) => p.userId));
      void syncServerMedia(call.callId, nextMedia);
    },
    [createRtcManager, syncServerMedia]
  );

  const startConversationCall = useCallback(
    async (
      conversationId: string,
      mode: "audio" | "video",
      options?: {
        callCategory?: "direct" | "professional";
        agenda?: string;
        workspaceId?: string;
        title?: string;
      }
    ): Promise<ActiveCallDTO | null> => {
      if (activeCallRef.current || joiningCallRef.current) {
        setCallError("You are already in or joining an active call.");
        return null;
      }
      joiningCallRef.current = true;
      setIsJoiningCall(true);
      try {
        const res = await fetch("/api/comm/calls", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            conversationId,
            mode,
            callCategory: options?.callCategory,
            agenda: options?.agenda,
            workspaceId: options?.workspaceId,
            title: options?.title,
          }),
        });
        const data = (await res.json()) as {
          call?: ActiveCallDTO;
          reused?: boolean;
          error?: string;
        };
        if (!res.ok || !data.call) {
          setCallError(data.error || "Unable to start call");
          return null;
        }
        await enterCallRoom(data.call, {
          audioEnabled: true,
          videoEnabled: mode === "video",
          playOutgoingTone: !data.reused,
        });
        return data.call;
      } catch {
        setCallError("Network error while starting call.");
        return null;
      } finally {
        joiningCallRef.current = false;
        setIsJoiningCall(false);
      }
    },
    [enterCallRoom]
  );

  const startInstantMeet = useCallback(
    async (options?: {
      title?: string;
      agenda?: string;
      callCategory?: "direct" | "professional";
      workspaceId?: string;
      mode?: "audio" | "video";
      invitedUserIds?: string[];
      isLocked?: boolean;
    }): Promise<ActiveCallDTO | null> => {
      if (activeCallRef.current || joiningCallRef.current) {
        setCallError("Leave your current call before starting a new Meet.");
        return null;
      }
      joiningCallRef.current = true;
      setIsJoiningCall(true);
      try {
        const mode = options?.mode || "video";
        const res = await fetch("/api/comm/calls", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            isInstantMeet: true,
            mode,
            title: options?.title,
            agenda: options?.agenda,
            callCategory: options?.callCategory || "professional",
            workspaceId: options?.workspaceId,
            invitedUserIds: options?.invitedUserIds || [],
            isLocked: Boolean(options?.isLocked),
          }),
        });
        const data = (await res.json()) as { call?: ActiveCallDTO; error?: string };
        if (!res.ok || !data.call) {
          setCallError(data.error || "Failed to create Meet room");
          return null;
        }
        await enterCallRoom(data.call, {
          audioEnabled: true,
          videoEnabled: mode === "video",
          playOutgoingTone: false,
        });
        return data.call;
      } catch {
        setCallError("Network error creating Meet room.");
        return null;
      } finally {
        joiningCallRef.current = false;
        setIsJoiningCall(false);
      }
    },
    [enterCallRoom]
  );

  const createMeetLinkOnly = useCallback(
    async (options?: {
      title?: string;
      agenda?: string;
      callCategory?: "direct" | "professional";
      workspaceId?: string;
      mode?: "audio" | "video";
      isLocked?: boolean;
      conversationId?: string;
    }): Promise<{ call: ActiveCallDTO; meetPath: string } | null> => {
      try {
        const res = await fetch("/api/comm/calls", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            isInstantMeet: !options?.conversationId,
            conversationId: options?.conversationId,
            mode: options?.mode || "video",
            title: options?.title,
            agenda: options?.agenda,
            callCategory: options?.callCategory || "professional",
            workspaceId: options?.workspaceId,
            isLocked: Boolean(options?.isLocked),
            createLinkOnly: true,
          }),
        });
        const data = (await res.json()) as {
          call?: ActiveCallDTO;
          meetPath?: string;
          error?: string;
        };
        if (!res.ok || !data.call || !data.meetPath) {
          setCallError(data.error || "Failed to generate Meet link");
          return null;
        }
        return { call: data.call, meetPath: data.meetPath };
      } catch {
        setCallError("Network error generating Meet link.");
        return null;
      }
    },
    []
  );

  const toggleRoomLock = useCallback(async () => {
    const call = activeCallRef.current;
    if (!call || call.hostId !== currentUser.id) return;
    const nextLocked = !Boolean(call.isLocked);
    try {
      const res = await fetch(`/api/comm/calls/${encodeURIComponent(call.callId)}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "lock", locked: nextLocked }),
      });
      if (res.ok) {
        setActiveCall((prev) =>
          prev && prev.callId === call.callId ? { ...prev, isLocked: nextLocked } : prev
        );
      }
    } catch {
      // ignore
    }
  }, [currentUser.id]);

  const kickParticipant = useCallback(
    async (targetUserId: string) => {
      const call = activeCallRef.current;
      if (!call || call.hostId !== currentUser.id) return;
      try {
        const res = await fetch(`/api/comm/calls/${encodeURIComponent(call.callId)}`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action: "kick", targetUserId }),
        });
        if (res.ok) {
          const data = (await res.json()) as { call?: ActiveCallDTO | null };
          if (data.call) {
            setActiveCall(data.call);
            rtcRef.current?.syncPeers(data.call.participants.map((p) => p.userId));
          }
        }
      } catch {
        // ignore
      }
    },
    [currentUser.id]
  );

  const muteAllParticipants = useCallback(async () => {
    const call = activeCallRef.current;
    if (!call || call.hostId !== currentUser.id) return;
    try {
      const res = await fetch(`/api/comm/calls/${encodeURIComponent(call.callId)}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "mute_all" }),
      });
      if (res.ok) {
        const data = (await res.json()) as { call?: ActiveCallDTO | null };
        if (data.call) {
          setActiveCall(data.call);
        }
      }
    } catch {
      // ignore
    }
  }, [currentUser.id]);

  const setCommSettingsLocal = useCallback((next: CommSettingsDTO) => {
    const confirmed = commRingtone.setConfig(next);
    setCommSettings(confirmed);
  }, []);

  const updateCommSettings = useCallback(async (patch: Partial<CommSettingsDTO>) => {
    const merged = commRingtone.setConfig(patch);
    setCommSettings(merged);
    try {
      const res = await fetch("/api/comm/preferences", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(merged),
      });
      if (res.ok) {
        const data = (await res.json()) as { commSettings?: CommSettingsDTO };
        if (data.commSettings) {
          const confirmed = commRingtone.setConfig(data.commSettings);
          setCommSettings(confirmed);
        }
      }
    } catch {
      // LocalStorage config still retained
    }
  }, []);

  const acknowledgeIncident = useCallback(async (incidentId: string) => {
    commRingtone.stopAllTones();
    try {
      await fetch(`/api/incidents/${encodeURIComponent(incidentId)}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "acknowledge" }),
      });
    } catch {
      // ignore
    }
    setActiveIncidentCall(null);
  }, []);

  const resolveIncident = useCallback(async (incidentId: string) => {
    commRingtone.stopAllTones();
    try {
      await fetch(`/api/incidents/${encodeURIComponent(incidentId)}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "resolve" }),
      });
    } catch {
      // ignore
    }
    setActiveIncidentCall(null);
  }, []);

  const dismissIncidentCall = useCallback(() => {
    commRingtone.stopAllTones();
    setActiveIncidentCall(null);
  }, []);

  const joinCallRoomById = useCallback(
    async (
      callIdOrCode: string,
      options?: {
        audioEnabled?: boolean;
        videoEnabled?: boolean;
        audioDeviceId?: string;
        videoDeviceId?: string;
      }
    ): Promise<ActiveCallDTO | null> => {
      const cur = activeCallRef.current;
      if (cur && (cur.callId === callIdOrCode || cur.roomCode === callIdOrCode)) {
        setIsMinimized(false);
        return cur;
      }
      if (cur) {
        setCallError("Please leave your current call first.");
        return null;
      }
      if (joiningCallRef.current) return null;

      joiningCallRef.current = true;
      setIsJoiningCall(true);
      commRingtone.stopAllTones();

      try {
        const res = await fetch(`/api/comm/calls/${encodeURIComponent(callIdOrCode)}`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "join",
            media: {
              audioEnabled: options?.audioEnabled ?? true,
              videoEnabled: options?.videoEnabled ?? true,
            },
          }),
        });
        const data = (await res.json()) as { call?: ActiveCallDTO; error?: string };
        if (!res.ok || !data.call) {
          setCallError(data.error || "Unable to join call");
          return null;
        }
        await enterCallRoom(data.call, {
          audioEnabled: options?.audioEnabled ?? true,
          videoEnabled: options?.videoEnabled ?? data.call.mode === "video",
          audioDeviceId: options?.audioDeviceId,
          videoDeviceId: options?.videoDeviceId,
          playOutgoingTone: false,
        });
        return data.call;
      } catch {
        setCallError("Network error joining call.");
        return null;
      } finally {
        joiningCallRef.current = false;
        setIsJoiningCall(false);
      }
    },
    [enterCallRoom]
  );

  const acceptIncomingCall = useCallback(
    async (modeOverride?: "audio" | "video") => {
      const incoming = incomingCallRef.current;
      if (!incoming || joiningCallRef.current) return;

      joiningCallRef.current = true;
      setIsJoiningCall(true);
      commRingtone.stopAllTones();
      incomingCallRef.current = null;
      setIncomingCall(null);
      broadcastCrossTabCallControl({ type: "call:accepted", callId: incoming.callId });

      const wantVideo = modeOverride ? modeOverride === "video" : incoming.mode === "video";
      try {
        const res = await fetch(`/api/comm/calls/${encodeURIComponent(incoming.callId)}`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "accept",
            media: { audioEnabled: true, videoEnabled: wantVideo },
          }),
        });
        const data = (await res.json()) as { call?: ActiveCallDTO; error?: string };
        if (!res.ok || !data.call) {
          setCallError(data.error || "Call is no longer available.");
          return;
        }
        await enterCallRoom(data.call, {
          audioEnabled: true,
          videoEnabled: wantVideo,
          playOutgoingTone: false,
        });
      } catch {
        setCallError("Failed to accept call.");
      } finally {
        joiningCallRef.current = false;
        setIsJoiningCall(false);
      }
    },
    [enterCallRoom]
  );

  const declineIncomingCall = useCallback(async () => {
    const incoming = incomingCallRef.current;
    if (!incoming) return;
    commRingtone.stopAllTones();
    incomingCallRef.current = null;
    setIncomingCall(null);
    broadcastCrossTabCallControl({ type: "call:declined", callId: incoming.callId });
    try {
      await fetch(`/api/comm/calls/${encodeURIComponent(incoming.callId)}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "decline" }),
      });
    } catch {
      // Ignore
    }
  }, []);

  const leaveActiveCall = useCallback(async () => {
    const call = activeCallRef.current;
    activeCallRef.current = null;
    setActiveCall(null);
    commRingtone.stopAllTones();
    cleanupRtcResources();
    if (!call) {
      return;
    }

    broadcastCrossTabCallControl({ type: "call:ended", callId: call.callId });
    // If 1-on-1 call OR solo host canceling a ringing/empty room, end cleanly for all peers
    const action =
      !call.isGroup || (call.hostId === currentUser.id && call.participants.length <= 1)
        ? "end"
        : "leave";
    try {
      await fetch(`/api/comm/calls/${encodeURIComponent(call.callId)}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action }),
      });
    } catch {
      // Ignore
    }
  }, [cleanupRtcResources, currentUser.id]);

  const endActiveCallForEveryone = useCallback(async () => {
    const call = activeCallRef.current;
    activeCallRef.current = null;
    setActiveCall(null);
    commRingtone.stopAllTones();
    cleanupRtcResources();
    if (!call) {
      return;
    }
    broadcastCrossTabCallControl({ type: "call:ended", callId: call.callId });
    try {
      await fetch(`/api/comm/calls/${encodeURIComponent(call.callId)}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "end" }),
      });
    } catch {
      // Ignore
    }
  }, [cleanupRtcResources]);

  const toggleAudio = useCallback(async () => {
    const call = activeCallRef.current;
    const manager = rtcRef.current;
    if (!call || !manager) return;
    const desired = !localMediaRef.current.audioEnabled;
    const actual = await manager.toggleAudio(desired);
    const updated: CallParticipantMediaState = {
      ...localMediaRef.current,
      audioEnabled: actual,
    };
    setLocalMedia(updated);
    await syncServerMedia(call.callId, updated);
  }, [syncServerMedia]);

  const toggleVideo = useCallback(async () => {
    const call = activeCallRef.current;
    const manager = rtcRef.current;
    if (!call || !manager) return;
    const desired = !localMediaRef.current.videoEnabled;
    const actual = await manager.toggleVideo(desired);
    const updated: CallParticipantMediaState = {
      ...localMediaRef.current,
      videoEnabled: actual,
    };
    setLocalMedia(updated);
    await syncServerMedia(call.callId, updated);
  }, [syncServerMedia]);

  const toggleScreenShare = useCallback(async () => {
    const call = activeCallRef.current;
    const manager = rtcRef.current;
    if (!call || !manager) return;

    if (localMediaRef.current.screenSharing) {
      await manager.stopScreenShare(false);
      const updated: CallParticipantMediaState = {
        ...localMediaRef.current,
        screenSharing: false,
      };
      setLocalMedia(updated);
      await syncServerMedia(call.callId, updated);
    } else {
      const started = await manager.startScreenShare();
      if (started) {
        const updated: CallParticipantMediaState = {
          ...localMediaRef.current,
          screenSharing: true,
        };
        setLocalMedia(updated);
        await syncServerMedia(call.callId, updated);
      }
    }
  }, [syncServerMedia]);

  const toggleHandRaise = useCallback(async () => {
    const call = activeCallRef.current;
    if (!call) return;
    const updated: CallParticipantMediaState = {
      ...localMediaRef.current,
      handRaised: !localMediaRef.current.handRaised,
    };
    setLocalMedia(updated);
    await syncServerMedia(call.callId, updated);
  }, [syncServerMedia]);

  const sendCallReaction = useCallback(async (emoji: string) => {
    const call = activeCallRef.current;
    if (!call) return;
    try {
      await fetch(`/api/comm/calls/${encodeURIComponent(call.callId)}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "reaction", emoji }),
      });
    } catch {
      // Ignore
    }
  }, []);

  const switchAudioDevice = useCallback(async (deviceId: string) => {
    await rtcRef.current?.switchAudioDevice(deviceId);
  }, []);

  const switchVideoDevice = useCallback(async (deviceId: string) => {
    await rtcRef.current?.switchVideoDevice(deviceId);
  }, []);

  return (
    <CommContext.Provider
      value={{
        currentUser,
        incomingCall,
        activeCall,
        isMinimized,
        setIsMinimized,
        isJoiningCall,
        localStream,
        localScreenStream,
        remoteStreams,
        localMedia,
        callError,
        clearCallError,
        reactions,
        presenceOverrides,
        unreadMessagesCount,
        setUnreadMessagesCount,
        commSettings,
        updateCommSettings,
        setCommSettingsLocal,
        activeIncidentCall,
        acknowledgeIncident,
        resolveIncident,
        dismissIncidentCall,
        refreshUnreadCount,
        startConversationCall,
        startInstantMeet,
        createMeetLinkOnly,
        toggleRoomLock,
        kickParticipant,
        muteAllParticipants,
        joinCallRoomById,
        acceptIncomingCall,
        declineIncomingCall,
        leaveActiveCall,
        endActiveCallForEveryone,
        toggleAudio,
        toggleVideo,
        toggleScreenShare,
        toggleHandRaise,
        sendCallReaction,
        switchAudioDevice,
        switchVideoDevice,
      }}
    >
      {children}
    </CommContext.Provider>
  );
}

export function useComm(): CommContextValue {
  const ctx = useContext(CommContext);
  if (!ctx) {
    throw new Error("useComm must be used within CommProvider");
  }
  return ctx;
}
