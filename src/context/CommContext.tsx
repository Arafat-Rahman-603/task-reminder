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
  BufferedRtcSignal,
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
  subscribeToSseOpen,
} from "@/lib/notifications/notification-events";

export interface CommCurrentUser {
  id: string;
  name: string;
  email: string;
  avatarUrl?: string;
}

export interface IncomingMessageToastItem {
  id: string;
  conversationId: string;
  senderId: string;
  senderName: string;
  senderAvatarUrl?: string;
  preview: string;
  createdAt: string;
}

interface QueuedRtcSignal {
  signalId?: string;
  fromUserId: string;
  signalType: "offer" | "answer" | "ice";
  payload: unknown;
  receivedAt: number;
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
  peerConnectionStates: Record<string, RTCPeerConnectionState>;
  callConnectedAt: number | null;
  hasTurnConfigured: boolean;
  localMedia: CallParticipantMediaState;
  callError: string | null;
  clearCallError: () => void;
  reactions: CallReactionBurst[];
  presenceOverrides: Record<string, boolean>;
  unreadMessagesCount: number;
  setUnreadMessagesCount: React.Dispatch<React.SetStateAction<number>>;
  incomingMessageToasts: IncomingMessageToastItem[];
  dismissMessageToast: (id: string) => void;
  setActiveConversationId: (id: string | null) => void;
  browserNotificationPermission: NotificationPermission | "unsupported";
  requestBrowserNotificationPermission: () => Promise<NotificationPermission | "unsupported">;
  commSettings: CommSettingsDTO;
  updateCommSettings: (patch: Partial<CommSettingsDTO>) => Promise<void>;
  setCommSettingsLocal: (next: CommSettingsDTO) => void;
  floatingChatEnabled: boolean;
  setFloatingChatEnabled: (enabled: boolean) => void;
  floatingChatOpen: boolean;
  floatingChatConversationId: string | null;
  floatingChatSelectionNonce: number;
  openFloatingChat: (conversationId?: string) => void;
  closeFloatingChat: () => void;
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
  reconnectCallPeers: () => void;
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
  const [peerConnectionStates, setPeerConnectionStates] = useState<
    Record<string, RTCPeerConnectionState>
  >({});
  const [callConnectedAt, setCallConnectedAt] = useState<number | null>(null);
  const [hasTurnConfigured, setHasTurnConfigured] = useState(false);
  const [localMedia, setLocalMedia] = useState<CallParticipantMediaState>(DEFAULT_MEDIA);
  const [callError, setCallError] = useState<string | null>(null);
  const [reactions, setReactions] = useState<CallReactionBurst[]>([]);
  const [presenceOverrides, setPresenceOverrides] = useState<Record<string, boolean>>({});
  const [unreadMessagesCount, setUnreadMessagesCount] = useState(0);
  const [incomingMessageToasts, setIncomingMessageToasts] = useState<
    IncomingMessageToastItem[]
  >([]);
  const [browserNotificationPermission, setBrowserNotificationPermission] = useState<
    NotificationPermission | "unsupported"
  >("unsupported");
  const [commSettings, setCommSettings] = useState<CommSettingsDTO>({
    ringtone: "manageo_chime",
    ringtoneVolume: 0.9,
    muteMessageChime: false,
  });
  const [floatingChatEnabled, setFloatingChatEnabledState] = useState(true);
  const [floatingChatOpen, setFloatingChatOpen] = useState(false);
  const [floatingChatConversationId, setFloatingChatConversationId] = useState<
    string | null
  >(null);
  const [floatingChatSelectionNonce, setFloatingChatSelectionNonce] = useState(0);
  const toastTimersRef = useRef<Set<number>>(new Set());
  const [activeIncidentCall, setActiveIncidentCall] =
    useState<AiIncidentCallDTO | null>(null);

  const rtcRef = useRef<WebRTCMeshManager | null>(null);
  const pendingRtcRef = useRef<WebRTCMeshManager | null>(null);
  const activeCallRef = useRef<ActiveCallDTO | null>(null);
  const incomingCallRef = useRef<ActiveCallDTO | null>(null);
  const activeIncidentRef = useRef<AiIncidentCallDTO | null>(null);
  const localMediaRef = useRef<CallParticipantMediaState>(DEFAULT_MEDIA);
  const joiningCallRef = useRef(false);
  const reportedConnectedCallIdRef = useRef<string | null>(null);
  const activeConversationIdRef = useRef<string | null>(null);
  const pendingSignalsRef = useRef<Map<string, QueuedRtcSignal[]>>(new Map());
  const seenSignalIdsRef = useRef<Set<string>>(new Set());
  const iceServersRef = useRef<RTCIceServer[] | undefined>(undefined);
  const hasTurnRef = useRef<boolean>(false);
  const activeOsCallNotificationsRef = useRef<Map<string, Notification>>(new Map());

  const setActiveConversationId = useCallback((id: string | null) => {
    activeConversationIdRef.current = id;
  }, []);

  const setFloatingChatEnabled = useCallback((enabled: boolean) => {
    setFloatingChatEnabledState(enabled);
    if (!enabled) setFloatingChatOpen(false);
    if (typeof window !== "undefined") {
      try {
        window.localStorage.setItem("manageo_floating_chat_enabled", enabled ? "1" : "0");
      } catch {
        // ignore storage error
      }
    }
  }, []);

  const openFloatingChat = useCallback((conversationId?: string) => {
    if (conversationId) {
      setFloatingChatConversationId(conversationId);
      setFloatingChatSelectionNonce((n) => n + 1);
    }
    setFloatingChatOpen(true);
  }, []);

  const closeFloatingChat = useCallback(() => {
    setFloatingChatOpen(false);
  }, []);

  const dismissMessageToast = useCallback((id: string) => {
    setIncomingMessageToasts((prev) => prev.filter((item) => item.id !== id));
  }, []);

  const requestBrowserNotificationPermission = useCallback(async (): Promise<
    NotificationPermission | "unsupported"
  > => {
    if (typeof window === "undefined" || !("Notification" in window)) {
      setBrowserNotificationPermission("unsupported");
      return "unsupported";
    }
    try {
      const perm = await Notification.requestPermission();
      setBrowserNotificationPermission(perm);
      return perm;
    } catch {
      const fallback = Notification.permission;
      setBrowserNotificationPermission(fallback);
      return fallback;
    }
  }, []);

  const closeOsCallNotification = useCallback((callId: string) => {
    const existing = activeOsCallNotificationsRef.current.get(callId);
    if (existing) {
      try {
        existing.close();
      } catch {
        // Ignore already closed notification
      }
      activeOsCallNotificationsRef.current.delete(callId);
    }
    if (typeof navigator !== "undefined" && navigator.serviceWorker?.getRegistration) {
      void navigator.serviceWorker
        .getRegistration()
        .then((reg) => reg?.getNotifications({ tag: `comm-call-${callId}` }))
        .then((list) => {
          list?.forEach((n) => n.close());
        })
        .catch(() => {});
    }
  }, []);

  const showOsNotification = useCallback(
    (
      title: string,
      options: NotificationOptions & { url?: string },
      callIdKey?: string
    ) => {
      if (
        typeof window === "undefined" ||
        !("Notification" in window) ||
        Notification.permission !== "granted"
      ) {
        return;
      }
      const { url, ...restOptions } = options;
      const payload: NotificationOptions & { vibrate?: number[]; renotify?: boolean } = {
        icon: "/icon-192x192.png",
        badge: "/monochrome-icon.png",
        renotify: true,
        silent: false,
        vibrate: callIdKey ? [400, 200, 400, 200, 400] : [200, 100, 200],
        ...restOptions,
      };
      if (typeof navigator !== "undefined" && navigator.serviceWorker?.getRegistration) {
        void navigator.serviceWorker
          .getRegistration()
          .then((reg) => {
            if (reg) {
              return reg.showNotification(title, {
                ...payload,
                data: url ? { url } : undefined,
              } as NotificationOptions);
            }
            const notif = new Notification(title, payload);
            if (callIdKey) {
              closeOsCallNotification(callIdKey);
              activeOsCallNotificationsRef.current.set(callIdKey, notif);
              notif.onclose = () => {
                activeOsCallNotificationsRef.current.delete(callIdKey);
              };
            }
            notif.onclick = () => {
              try {
                window.focus();
                notif.close();
                if (url) {
                  window.location.assign(url);
                }
              } catch {
                // Ignore focus error
              }
            };
          })
          .catch(() => {
            try {
              const notif = new Notification(title, payload);
              notif.onclick = () => {
                window.focus();
                notif.close();
                if (url) window.location.assign(url);
              };
            } catch {
              // Ignore fallback error
            }
          });
        return;
      }
      try {
        const notif = new Notification(title, payload);
        if (callIdKey) {
          closeOsCallNotification(callIdKey);
          activeOsCallNotificationsRef.current.set(callIdKey, notif);
          notif.onclose = () => {
            activeOsCallNotificationsRef.current.delete(callIdKey);
          };
        }
        notif.onclick = () => {
          try {
            window.focus();
            notif.close();
            if (url) {
              window.location.assign(url);
            }
          } catch {
            // Ignore focus error
          }
        };
      } catch {
        // Notification API blocked
      }
    },
    [closeOsCallNotification]
  );

  const markSignalSeen = useCallback((signalId?: string) => {
    if (!signalId) return true;
    const seen = seenSignalIdsRef.current;
    if (seen.has(signalId)) return false;
    if (seen.size >= 500) {
      const first = seen.values().next().value;
      if (first) seen.delete(first);
    }
    seen.add(signalId);
    return true;
  }, []);

  const flushPendingSignals = useCallback(
    (callId: string, manager: WebRTCMeshManager) => {
      const queued = pendingSignalsRef.current.get(callId);
      if (!queued || queued.length === 0) return;
      pendingSignalsRef.current.delete(callId);

      const now = Date.now();
      const fresh = queued.filter((s) => now - s.receivedAt <= 25_000);
      // Apply SDP offers/answers before buffered ICE candidates while preserving relative order
      const sdpSignals = fresh.filter((s) => s.signalType !== "ice");
      const iceSignals = fresh.filter((s) => s.signalType === "ice");
      for (const sig of [...sdpSignals, ...iceSignals]) {
        if (sig.signalId && !markSignalSeen(sig.signalId)) continue;
        void manager.handleIncomingSignal(sig.fromUserId, sig.signalType, sig.payload);
      }
    },
    [markSignalSeen]
  );

  const drainServerSignals = useCallback(
    async (callId: string, manager: WebRTCMeshManager) => {
      try {
        const res = await fetch(
          `/api/comm/calls/${encodeURIComponent(callId)}/signal`,
          { cache: "no-store" }
        );
        if (!res.ok) return;
        const data = (await res.json()) as { signals?: BufferedRtcSignal[] };
        const signals = data.signals || [];
        if (signals.length === 0) return;
        if (activeCallRef.current?.callId !== callId) return;

        const unseen = signals.filter((s) => markSignalSeen(s.signalId));
        if (unseen.length === 0) return;

        const sdpSignals = unseen.filter((s) => s.signalType !== "ice");
        const iceSignals = unseen.filter((s) => s.signalType === "ice");
        for (const sig of [...sdpSignals, ...iceSignals]) {
          void manager.handleIncomingSignal(
            sig.fromUserId,
            sig.signalType,
            sig.payload
          );
        }
      } catch {
        // Ignore transient signal replay failure
      }
    },
    [markSignalSeen]
  );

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
    if (pendingRtcRef.current) {
      pendingRtcRef.current.destroy();
      pendingRtcRef.current = null;
    }
    if (rtcRef.current) {
      rtcRef.current.destroy();
      rtcRef.current = null;
    }
    setLocalStream(null);
    setLocalScreenStream(null);
    setRemoteStreams({});
    setPeerConnectionStates({});
    setCallConnectedAt(null);
    reportedConnectedCallIdRef.current = null;
    pendingSignalsRef.current.clear();
    seenSignalIdsRef.current.clear();
    setLocalMedia(DEFAULT_MEDIA);
    setIsMinimized(false);
    setReactions([]);
  }, []);

  const createRtcManager = useCallback(
    (callId: string, options?: { attachImmediately?: boolean }) => {
      if (pendingRtcRef.current) {
        pendingRtcRef.current.destroy();
        pendingRtcRef.current = null;
      }
      if (rtcRef.current) {
        rtcRef.current.destroy();
        rtcRef.current = null;
      }

      const manager = new WebRTCMeshManager(
        currentUser.id,
        {
          onSendSignal: async (targetUserId, signalType, payload) => {
            const maxAttempts = signalType === "ice" ? 2 : 3;
            const retryDelaysMs = [250, 650];

            for (let attempt = 0; attempt < maxAttempts; attempt++) {
              try {
                const res = await fetch(
                  `/api/comm/calls/${encodeURIComponent(callId)}/signal`,
                  {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({ targetUserId, signalType, payload }),
                  }
                );
                if (res.ok) {
                  return;
                }
                const shouldRetry =
                  attempt < maxAttempts - 1 &&
                  (res.status >= 500 || res.status === 403 || res.status === 429);
                if (!shouldRetry) {
                  return;
                }
              } catch (err) {
                if (attempt >= maxAttempts - 1) {
                  console.warn("Signal send failed:", err);
                  return;
                }
              }

              await new Promise<void>((resolve) =>
                setTimeout(resolve, retryDelaysMs[attempt] ?? 650)
              );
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
          onPeerConnectionStateChange: (remoteUserId, state) => {
            setPeerConnectionStates((prev) => {
              if (state === "closed") {
                if (!(remoteUserId in prev)) return prev;
                const copy = { ...prev };
                delete copy[remoteUserId];
                return copy;
              }
              if (prev[remoteUserId] === state) return prev;
              return { ...prev, [remoteUserId]: state };
            });

            if (state === "connected" && activeCallRef.current?.callId === callId) {
              setCallConnectedAt((prev) => prev ?? Date.now());
              if (reportedConnectedCallIdRef.current !== callId) {
                reportedConnectedCallIdRef.current = callId;
                void fetch(`/api/comm/calls/${encodeURIComponent(callId)}`, {
                  method: "POST",
                  headers: { "Content-Type": "application/json" },
                  body: JSON.stringify({ action: "connected" }),
                })
                  .then((res) => (res.ok ? res.json() : null))
                  .then((data: { call?: ActiveCallDTO; connectedAt?: number } | null) => {
                    if (data?.call && activeCallRef.current?.callId === callId) {
                      activeCallRef.current = data.call;
                      setActiveCall(data.call);
                      if (typeof data.call.connectedAt === "number") {
                        setCallConnectedAt(data.call.connectedAt);
                      }
                    }
                  })
                  .catch(() => {});
              }
            }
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
            if (msg.includes("Media connection failed")) {
              if (!hasTurnRef.current) {
                setCallError(
                  "Direct P2P connection failed on this network (symmetric NAT/firewall). Configure a TURN relay server or switch network."
                );
              } else {
                setCallError(
                  "Media connection failed on this network. Please hang up and try again or switch network."
                );
              }
              return;
            }
            setCallError(msg);
          },
        },
        iceServersRef.current
      );

      if (options?.attachImmediately === false) {
        pendingRtcRef.current = manager;
      } else {
        rtcRef.current = manager;
      }
      return manager;
    },
    [currentUser.id, syncServerMedia]
  );

  // Hydrate browser-only notification permission, local ringtone config, floating chat preference, and unlock audio on first gesture
  useEffect(() => {
    if (typeof window !== "undefined" && "Notification" in window) {
      setBrowserNotificationPermission(Notification.permission);
    }
    setCommSettings(commRingtone.getConfig());
    commRingtone.installUnlockListeners();
    if (typeof window !== "undefined") {
      try {
        const stored = window.localStorage.getItem("manageo_floating_chat_enabled");
        if (stored === "0") setFloatingChatEnabledState(false);
      } catch {
        // ignore
      }
    }
  }, []);

  // Initial unread count, comm preferences & ICE/TURN config prefetch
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

    void fetch("/api/comm/ice-config", { cache: "no-store" })
      .then((res) => (res.ok ? res.json() : null))
      .then((data: { iceServers?: RTCIceServer[]; hasTurn?: boolean } | null) => {
        if (cancelled || !data?.iceServers?.length) return;
        iceServersRef.current = data.iceServers;
        const turnEnabled = Boolean(data.hasTurn);
        hasTurnRef.current = turnEnabled;
        setHasTurnConfigured(turnEnabled);
        rtcRef.current?.setIceServers(data.iceServers);
        pendingRtcRef.current?.setIceServers(data.iceServers);
      })
      .catch(() => {});

    return () => {
      cancelled = true;
      for (const t of toastTimersRef.current) {
        window.clearTimeout(t);
      }
      toastTimersRef.current.clear();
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
            const isTabHidden =
              typeof document !== "undefined" ? document.hidden : false;
            const isViewingThisThread =
              !isTabHidden && activeConversationIdRef.current === ev.conversationId;

            if (!isViewingThisThread) {
              if (!activeCallRef.current) {
                commRingtone.playMessageChime();
              }
              const previewText =
                ev.message.content ||
                (ev.message.encryptedContent
                  ? "🔒 Encrypted message"
                  : ev.message.viewOnce
                    ? "Sent a view-once photo"
                    : ev.message.attachments?.length
                      ? "Sent an attachment"
                      : "New message");

              const toastItem: IncomingMessageToastItem = {
                id: ev.message.id,
                conversationId: ev.conversationId,
                senderId: ev.message.senderId,
                senderName: ev.message.senderName,
                senderAvatarUrl: ev.message.senderAvatarUrl,
                preview: previewText,
                createdAt: ev.message.createdAt,
              };
              setIncomingMessageToasts((prev) => {
                const withoutDup = prev.filter((t) => t.id !== toastItem.id);
                return [toastItem, ...withoutDup].slice(0, 3);
              });
              setFloatingChatConversationId((prev) => prev || ev.conversationId);
              const timerId = window.setTimeout(() => {
                toastTimersRef.current.delete(timerId);
                setIncomingMessageToasts((prev) =>
                  prev.filter((t) => t.id !== toastItem.id)
                );
              }, 7000);
              toastTimersRef.current.add(timerId);

              const isUnfocused =
                typeof document !== "undefined" &&
                (document.hidden || !document.hasFocus());
              if (isUnfocused) {
                showOsNotification(ev.message.senderName, {
                  body: previewText,
                  tag: `comm-msg-${ev.conversationId}`,
                  url: `/dashboard/messages?chat=${encodeURIComponent(ev.conversationId)}`,
                });
              }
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
          if (
            typeof document !== "undefined" &&
            (document.hidden || !document.hasFocus())
          ) {
            showOsNotification(
              `Incoming ${ev.call.mode === "video" ? "Video" : "Voice"} Call`,
              {
                body: `${ev.call.hostName} is calling you on Manageo`,
                tag: `comm-call-${ev.call.callId}`,
                requireInteraction: true,
                url: "/dashboard/messages",
              },
              ev.call.callId
            );
          }
          break;
        }
        case "call:accepted": {
          closeOsCallNotification(ev.callId);
          if (incomingCallRef.current?.callId === ev.callId) {
            // Accepted from another tab or accepted by host's view
            incomingCallRef.current = null;
            setIncomingCall(null);
            if (!activeCallRef.current || activeCallRef.current.callId !== ev.callId) {
              commRingtone.stopAllTones();
            }
          }
          if (!ev.call) break;
          if (activeCallRef.current?.callId === ev.callId) {
            commRingtone.stopAllTones();
            activeCallRef.current = ev.call;
            setActiveCall(ev.call);
            if (typeof ev.call.connectedAt === "number") {
              setCallConnectedAt((prev) => prev ?? ev.call.connectedAt!);
            }
            rtcRef.current?.syncPeers(ev.call.participants.map((p) => p.userId));
          }
          break;
        }
        case "call:connected": {
          if (activeCallRef.current?.callId === ev.callId) {
            commRingtone.stopAllTones();
            activeCallRef.current = ev.call;
            setActiveCall(ev.call);
            setCallConnectedAt((prev) => prev ?? ev.connectedAt);
          }
          break;
        }
        case "call:declined": {
          closeOsCallNotification(ev.callId);
          if (incomingCallRef.current?.callId === ev.callId) {
            incomingCallRef.current = null;
            setIncomingCall(null);
            commRingtone.stopAllTones();
          }
          if (activeCallRef.current?.callId === ev.callId && ev.ended) {
            setCallError("Call was declined.");
            activeCallRef.current = null;
            setActiveCall(null);
            cleanupRtcResources();
          }
          break;
        }
        case "call:participant_joined": {
          if (activeCallRef.current?.callId === ev.callId) {
            commRingtone.stopAllTones();
            activeCallRef.current = ev.call;
            setActiveCall(ev.call);
            if (typeof ev.call.connectedAt === "number") {
              setCallConnectedAt((prev) => prev ?? ev.call.connectedAt!);
            }
            rtcRef.current?.syncPeers(ev.call.participants.map((p) => p.userId));
          }
          break;
        }
        case "call:participant_left": {
          if (activeCallRef.current?.callId === ev.callId) {
            activeCallRef.current = ev.call;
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
          closeOsCallNotification(ev.callId);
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
            activeCallRef.current = null;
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
          if (ev.targetUserId === currentUser.id) {
            if (
              activeCallRef.current?.callId === ev.callId &&
              rtcRef.current
            ) {
              if (ev.signalId && !markSignalSeen(ev.signalId)) break;
              void rtcRef.current.handleIncomingSignal(
                ev.fromUserId,
                ev.signalType,
                ev.payload
              );
            } else {
              if (ev.signalId && seenSignalIdsRef.current.has(ev.signalId)) break;
              const now = Date.now();
              const existing = (pendingSignalsRef.current.get(ev.callId) || []).filter(
                (s) => now - s.receivedAt <= 25_000
              );
              if (
                ev.signalId &&
                existing.some((s) => s.signalId === ev.signalId)
              ) {
                break;
              }
              existing.push({
                signalId: ev.signalId,
                fromUserId: ev.fromUserId,
                signalType: ev.signalType,
                payload: ev.payload,
                receivedAt: now,
              });
              pendingSignalsRef.current.set(ev.callId, existing.slice(-60));
            }
          }
          break;
        }
      }
    });

    const unsubscribeSseOpen = subscribeToSseOpen(() => {
      const call = activeCallRef.current;
      const manager = rtcRef.current;
      if (!call || !manager) return;

      void drainServerSignals(call.callId, manager);
      void fetch(`/api/comm/calls/${encodeURIComponent(call.callId)}`, {
        cache: "no-store",
      })
        .then((res) => (res.ok ? res.json() : null))
        .then(
          (
            data: {
              call?: ActiveCallDTO | null;
              session?: { status?: string } | null;
            } | null
          ) => {
            if (!data || activeCallRef.current?.callId !== call.callId) return;
            if (
              data.session?.status &&
              ["ended", "missed", "declined"].includes(data.session.status)
            ) {
              activeCallRef.current = null;
              setActiveCall(null);
              cleanupRtcResources();
              return;
            }
            if (data.call) {
              activeCallRef.current = data.call;
              setActiveCall(data.call);
              rtcRef.current?.syncPeers(data.call.participants.map((p) => p.userId));
            }
          }
        )
        .catch(() => {});
    });

    return () => {
      unsubscribe();
      unsubscribeSseOpen();
    };
  }, [
    cleanupRtcResources,
    closeOsCallNotification,
    currentUser.id,
    drainServerSignals,
    markSignalSeen,
    refreshUnreadCount,
    showOsNotification,
    syncServerMedia,
  ]);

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
      setCallConnectedAt(call.connectedAt ?? null);
      activeCallRef.current = call;
      setActiveCall(call);

      const manager = createRtcManager(call.callId, { attachImmediately: false });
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
        if (pendingRtcRef.current === manager) {
          pendingRtcRef.current = null;
        }
        manager.destroy();
        return;
      }

      pendingRtcRef.current = null;
      rtcRef.current = manager;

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
      flushPendingSignals(call.callId, manager);
      void drainServerSignals(call.callId, manager);
      void syncServerMedia(call.callId, nextMedia);
    },
    [createRtcManager, drainServerSignals, flushPendingSignals, syncServerMedia]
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
      setCallError(null);
      commRingtone.stopAllTones();
      closeOsCallNotification(incoming.callId);
      incomingCallRef.current = null;
      setIncomingCall(null);
      broadcastCrossTabCallControl({ type: "call:accepted", callId: incoming.callId });

      const wantVideo = modeOverride ? modeOverride === "video" : incoming.mode === "video";
      const initialMedia: CallParticipantMediaState = {
        audioEnabled: true,
        videoEnabled: wantVideo,
        screenSharing: false,
        handRaised: false,
      };

      // Open stage and start hardware acquisition in parallel with POST /accept so WebRTC connects fast
      setIsMinimized(false);
      setCallConnectedAt(incoming.connectedAt ?? null);
      activeCallRef.current = incoming;
      setActiveCall(incoming);
      localMediaRef.current = initialMedia;
      setLocalMedia(initialMedia);
      const manager = createRtcManager(incoming.callId, { attachImmediately: false });

      try {
        const [acceptOutcome, actualMedia] = await Promise.all([
          fetch(`/api/comm/calls/${encodeURIComponent(incoming.callId)}`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              action: "accept",
              media: { audioEnabled: true, videoEnabled: wantVideo },
            }),
          })
            .then(async (res) => {
              const data = (await res.json().catch(() => ({}))) as {
                call?: ActiveCallDTO;
                error?: string;
              };
              return { ok: res.ok, data };
            })
            .catch(() => ({ ok: false, data: { error: "Failed to accept call." } as { call?: ActiveCallDTO; error?: string } })),
          manager.initLocalMedia({ audio: true, video: wantVideo }),
        ]);

        if (!activeCallRef.current || activeCallRef.current.callId !== incoming.callId) {
          if (pendingRtcRef.current === manager) {
            pendingRtcRef.current = null;
          }
          manager.destroy();
          return;
        }

        if (!acceptOutcome.ok || !acceptOutcome.data.call) {
          activeCallRef.current = null;
          setActiveCall(null);
          cleanupRtcResources();
          setCallError(acceptOutcome.data.error || "Call is no longer available.");
          return;
        }

        pendingRtcRef.current = null;
        rtcRef.current = manager;

        const confirmedCall = acceptOutcome.data.call;
        activeCallRef.current = confirmedCall;
        setActiveCall(confirmedCall);
        if (typeof confirmedCall.connectedAt === "number") {
          setCallConnectedAt((prev) => prev ?? confirmedCall.connectedAt!);
        }

        const nextMedia: CallParticipantMediaState = {
          audioEnabled: actualMedia.audioEnabled,
          videoEnabled: actualMedia.videoEnabled,
          screenSharing: false,
          handRaised: false,
        };
        localMediaRef.current = nextMedia;
        setLocalMedia(nextMedia);

        manager.syncPeers(confirmedCall.participants.map((p) => p.userId));
        flushPendingSignals(confirmedCall.callId, manager);
        void drainServerSignals(confirmedCall.callId, manager);
        void syncServerMedia(confirmedCall.callId, nextMedia);
      } catch {
        activeCallRef.current = null;
        setActiveCall(null);
        cleanupRtcResources();
        setCallError("Failed to accept call.");
      } finally {
        joiningCallRef.current = false;
        setIsJoiningCall(false);
      }
    },
    [
      cleanupRtcResources,
      closeOsCallNotification,
      createRtcManager,
      drainServerSignals,
      flushPendingSignals,
      syncServerMedia,
    ]
  );

  const declineIncomingCall = useCallback(async () => {
    const incoming = incomingCallRef.current;
    if (!incoming) return;
    commRingtone.stopAllTones();
    closeOsCallNotification(incoming.callId);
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
  }, [closeOsCallNotification]);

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

  const reconnectCallPeers = useCallback(() => {
    setCallError(null);
    const call = activeCallRef.current;
    const manager = rtcRef.current;
    if (call && manager) {
      void drainServerSignals(call.callId, manager);
      manager.reconnectAllPeers();
    }
  }, [drainServerSignals]);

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
        peerConnectionStates,
        callConnectedAt,
        hasTurnConfigured,
        localMedia,
        callError,
        clearCallError,
        reactions,
        presenceOverrides,
        unreadMessagesCount,
        setUnreadMessagesCount,
        incomingMessageToasts,
        dismissMessageToast,
        setActiveConversationId,
        browserNotificationPermission,
        requestBrowserNotificationPermission,
        commSettings,
        updateCommSettings,
        setCommSettingsLocal,
        floatingChatEnabled,
        setFloatingChatEnabled,
        floatingChatOpen,
        floatingChatConversationId,
        floatingChatSelectionNonce,
        openFloatingChat,
        closeFloatingChat,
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
        reconnectCallPeers,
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
