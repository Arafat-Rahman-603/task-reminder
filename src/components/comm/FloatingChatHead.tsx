"use client";

import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import {
  ChevronLeft,
  ExternalLink,
  Loader2,
  Lock,
  MessageCircle,
  Minimize2,
  Phone,
  Send,
  Timer,
  Video,
} from "lucide-react";
import { useComm } from "@/context/CommContext";
import { CommAvatar } from "@/components/comm/CommAvatar";
import type { CommConversationDTO, CommMessageDTO } from "@/lib/comm/types";
import { subscribeToCommEvents } from "@/lib/notifications/notification-events";
import {
  decryptDmMessage,
  encryptDmMessage,
  ensureUserE2eeIdentity,
  type StoredE2eeIdentity,
} from "@/lib/comm/e2ee";

export function FloatingChatHead() {
  const router = useRouter();
  const {
    currentUser,
    unreadMessagesCount,
    floatingChatEnabled,
    floatingChatOpen,
    floatingChatConversationId,
    floatingChatSelectionNonce,
    setActiveConversationId,
    openFloatingChat,
    closeFloatingChat,
    startConversationCall,
    incomingMessageToasts,
  } = useComm();

  const [mounted, setMounted] = useState(false);
  const [onMessagesRoute, setOnMessagesRoute] = useState(false);
  const [conversations, setConversations] = useState<CommConversationDTO[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [messages, setMessages] = useState<CommMessageDTO[]>([]);
  const [loadingMsgs, setLoadingMsgs] = useState(false);
  const [draft, setDraft] = useState("");
  const [sending, setSending] = useState(false);
  const [dragOffset, setDragOffset] = useState<{ x: number; y: number }>({ x: 0, y: 0 });
  const dragStateRef = useRef<{
    startX: number;
    startY: number;
    origX: number;
    origY: number;
    moved: boolean;
  } | null>(null);
  const suppressNextClickRef = useRef(false);
  const e2eeRef = useRef<StoredE2eeIdentity | null>(null);
  const messagesEndRef = useRef<HTMLDivElement | null>(null);
  const loadReqIdRef = useRef(0);
  const conversationsRef = useRef<CommConversationDTO[]>(conversations);
  useEffect(() => {
    conversationsRef.current = conversations;
  }, [conversations]);

  useEffect(() => {
    setMounted(true);
    const checkPath = () => {
      if (typeof window === "undefined") return;
      setOnMessagesRoute(window.location.pathname.startsWith("/dashboard/messages"));
    };
    checkPath();
    window.addEventListener("popstate", checkPath);
    const timer = window.setInterval(checkPath, 500);
    return () => {
      window.removeEventListener("popstate", checkPath);
      window.clearInterval(timer);
    };
  }, []);

  useEffect(() => {
    if (!currentUser?.id) return;
    void ensureUserE2eeIdentity(currentUser.id).then((id) => {
      e2eeRef.current = id;
    });
  }, [currentUser?.id]);

  const loadConversations = useCallback(async () => {
    try {
      const res = await fetch("/api/comm/conversations", { cache: "no-store" });
      if (!res.ok) return;
      const data = (await res.json()) as { conversations?: CommConversationDTO[] };
      const list = (data.conversations || []).filter((c) => {
        const me = c.participants.find((p) => p.userId === currentUser.id);
        return !me?.archived && c.requestStatus !== "declined";
      });
      setConversations(list);
    } catch {
      // ignore transient errors
    }
  }, [currentUser.id]);

  useEffect(() => {
    if (!floatingChatEnabled || onMessagesRoute) return;
    void loadConversations();
  }, [floatingChatEnabled, onMessagesRoute, floatingChatOpen, loadConversations]);

  useEffect(() => {
    if (floatingChatConversationId) {
      setSelectedId(floatingChatConversationId);
    }
  }, [floatingChatConversationId, floatingChatSelectionNonce]);

  const activeConv = useMemo(
    () => conversations.find((c) => c.id === selectedId) || null,
    [conversations, selectedId]
  );

  useEffect(() => {
    if (onMessagesRoute) return;
    setActiveConversationId(floatingChatOpen && selectedId ? selectedId : null);
    return () => {
      if (!onMessagesRoute) setActiveConversationId(null);
    };
  }, [floatingChatOpen, onMessagesRoute, selectedId, setActiveConversationId]);

  const decodeMessageList = useCallback(
    async (raw: CommMessageDTO[], conv: CommConversationDTO | null): Promise<CommMessageDTO[]> => {
      const identity = e2eeRef.current || (await ensureUserE2eeIdentity(currentUser.id));
      e2eeRef.current = identity;
      if (!identity) return raw;
      const peerKey = conv?.otherUserPublicKey;
      return Promise.all(
        raw.map(async (m) => {
          if (m.encryptedContent && m.encryption && !m.isDeleted) {
            const dec = await decryptDmMessage(m.encryptedContent, m.encryption, identity, peerKey);
            return { ...m, content: dec.text };
          }
          return m;
        })
      );
    },
    [currentUser.id]
  );

  const loadMessages = useCallback(
    async (convId: string) => {
      const reqId = ++loadReqIdRef.current;
      setLoadingMsgs(true);
      try {
        const res = await fetch(
          `/api/comm/conversations/${encodeURIComponent(convId)}/messages?limit=30`,
          { cache: "no-store" }
        );
        if (!res.ok || loadReqIdRef.current !== reqId) return;
        const data = (await res.json()) as { messages?: CommMessageDTO[] };
        if (loadReqIdRef.current !== reqId) return;
        const conv = conversationsRef.current.find((c) => c.id === convId) || null;
        const decoded = await decodeMessageList(data.messages || [], conv);
        if (loadReqIdRef.current !== reqId) return;
        setMessages(decoded);
        void fetch(`/api/comm/conversations/${encodeURIComponent(convId)}/read`, {
          method: "POST",
        }).catch(() => {});
      } finally {
        if (loadReqIdRef.current === reqId) setLoadingMsgs(false);
      }
    },
    [decodeMessageList]
  );

  useEffect(() => {
    if (floatingChatOpen && selectedId) {
      void loadMessages(selectedId);
    }
  }, [floatingChatOpen, selectedId, loadMessages]);

  useEffect(() => {
    if (floatingChatOpen && activeConv) {
      messagesEndRef.current?.scrollIntoView({ behavior: "smooth" });
    }
  }, [messages.length, floatingChatOpen, activeConv]);

  useEffect(() => {
    const unsub = subscribeToCommEvents((ev) => {
      if (ev.type === "chat:message") {
        void loadConversations();
        if (floatingChatOpen && ev.conversationId === selectedId) {
          void (async () => {
            const [decoded] = await decodeMessageList([ev.message], activeConv);
            setMessages((prev) =>
              prev.some((m) => m.id === decoded.id) ? prev : [...prev, decoded]
            );
          })();
        }
      }
    });
    return () => unsub();
  }, [activeConv, decodeMessageList, floatingChatOpen, loadConversations, selectedId]);

  const handleSend = async (e: React.FormEvent) => {
    e.preventDefault();
    const text = draft.trim();
    if (!text || !activeConv || sending) return;
    setSending(true);
    try {
      let payload: Record<string, unknown> = { content: text };
      if (activeConv.isEncrypted && activeConv.type === "direct") {
        let peerKey = activeConv.otherUserPublicKey;
        const peerId = activeConv.participants.find((p) => p.userId !== currentUser.id)?.userId;
        if (!peerKey && peerId) {
          const kr = await fetch(`/api/comm/e2ee-key?userId=${encodeURIComponent(peerId)}`, {
            cache: "no-store",
          }).catch(() => null);
          if (kr?.ok) {
            const kd = (await kr.json()) as { publicKey?: string | null };
            if (kd.publicKey) peerKey = kd.publicKey;
          }
        }
        const identity = e2eeRef.current || (await ensureUserE2eeIdentity(currentUser.id));
        if (!identity || !peerKey) {
          return;
        }
        e2eeRef.current = identity;
        const cipher = await encryptDmMessage(text, identity, peerKey);
        payload = {
          content: "",
          encryptedContent: cipher.encryptedContent,
          encryption: cipher.encryption,
        };
      }

      const res = await fetch(
        `/api/comm/conversations/${encodeURIComponent(activeConv.id)}/messages`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
        }
      );
      if (res.ok) {
        const data = (await res.json()) as { message?: CommMessageDTO };
        setDraft("");
        if (data.message) {
          const [decoded] = await decodeMessageList([data.message], activeConv);
          setMessages((prev) =>
            prev.some((m) => m.id === decoded.id) ? prev : [...prev, decoded]
          );
        }
      }
    } finally {
      setSending(false);
    }
  };

  if (!mounted || !floatingChatEnabled || onMessagesRoute) {
    return null;
  }

  const latestToast = incomingMessageToasts[0];
  const headConv =
    conversations.find((c) => c.id === (selectedId || latestToast?.conversationId)) ||
    conversations[0];
  const headAvatar =
    latestToast?.senderAvatarUrl ||
    headConv?.participants.find((p) => p.userId !== currentUser.id)?.avatarUrl;
  const headName = latestToast?.senderName || headConv?.name || "Messenger";

  const onPointerDown = (e: React.PointerEvent<HTMLButtonElement>) => {
    dragStateRef.current = {
      startX: e.clientX,
      startY: e.clientY,
      origX: dragOffset.x,
      origY: dragOffset.y,
      moved: false,
    };
    e.currentTarget.setPointerCapture(e.pointerId);
  };

  const onPointerMove = (e: React.PointerEvent<HTMLButtonElement>) => {
    const st = dragStateRef.current;
    if (!st) return;
    const dx = e.clientX - st.startX;
    const dy = e.clientY - st.startY;
    if (Math.abs(dx) > 6 || Math.abs(dy) > 6) {
      st.moved = true;
    }
    if (!st.moved) return;
    const maxShiftX = Math.max(0, window.innerWidth - 96);
    const maxShiftY = Math.max(0, window.innerHeight - 160);
    setDragOffset({
      x: Math.max(-maxShiftX, Math.min(20, st.origX + dx)),
      y: Math.max(-maxShiftY, Math.min(20, st.origY + dy)),
    });
  };

  const onPointerUp = () => {
    const st = dragStateRef.current;
    dragStateRef.current = null;
    if (st?.moved) {
      suppressNextClickRef.current = true;
    }
  };

  return (
    <>
      {/* Draggable Floating Chat Head Bubble (stacked cleanly above AI Assistant button) */}
      <div
        className="fixed bottom-[138px] md:bottom-20 right-4 md:right-6 z-40 touch-none"
        style={{
          transform: `translate3d(${dragOffset.x}px, ${dragOffset.y}px, 0)`,
        }}
      >
        <button
          type="button"
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerUp}
          onPointerCancel={onPointerUp}
          onClick={() => {
            if (suppressNextClickRef.current) {
              suppressNextClickRef.current = false;
              return;
            }
            if (floatingChatOpen) {
              closeFloatingChat();
            } else {
              openFloatingChat(selectedId || latestToast?.conversationId || conversations[0]?.id);
            }
          }}
          aria-label="Toggle Floating Messenger"
          title="Floating Messenger Chat"
          className="relative w-12 h-12 rounded-full bg-surface-container border-2 border-stitch-primary/70 text-on-surface shadow-[0_8px_24px_rgba(0,0,0,0.35)] hover:scale-105 active:scale-95 transition-transform flex items-center justify-center"
        >
          {headAvatar ? (
            <CommAvatar
              avatarUrl={headAvatar}
              userId={headConv?.participants.find((p) => p.userId !== currentUser.id)?.userId}
              name={headName}
              size="md"
            />
          ) : (
            <MessageCircle className="w-5 h-5 text-stitch-primary" />
          )}
          {unreadMessagesCount > 0 && (
            <span className="absolute -top-1 -right-1 min-w-[20px] h-5 px-1 rounded-full bg-red-500 text-white text-[10px] font-bold flex items-center justify-center shadow">
              {unreadMessagesCount > 99 ? "99+" : unreadMessagesCount}
            </span>
          )}
        </button>
      </div>

      {/* Expandable Messenger Quick-Reply Window */}
      {floatingChatOpen && (
        <aside
          aria-label="Floating Messenger Window"
          className="fixed inset-x-2.5 bottom-20 sm:inset-auto sm:bottom-20 sm:right-20 z-50 w-auto sm:w-[360px] h-[min(470px,calc(100dvh-7.5rem))] rounded-2xl bg-surface-container border border-surface-container-high shadow-2xl flex flex-col overflow-hidden text-on-surface"
        >
          {/* Header */}
          <div className="h-12 shrink-0 px-3 border-b border-surface-container-high flex items-center justify-between gap-2 bg-surface-container-low/80">
            <div className="flex items-center gap-2 min-w-0">
              {activeConv && (
                <button
                  type="button"
                  onClick={() => setSelectedId(null)}
                  className="p-1.5 rounded-lg hover:bg-surface-container-high text-on-surface-variant"
                  aria-label="Back to chats"
                >
                  <ChevronLeft className="w-4 h-4" />
                </button>
              )}
              <span className="text-xs font-bold truncate">
                {activeConv ? activeConv.name : "Quick Messenger"}
              </span>
              {activeConv?.isEncrypted && (
                <span title="End-to-End Encrypted" className="text-emerald-500 shrink-0">
                  <Lock className="w-3.5 h-3.5" />
                </span>
              )}
              {Boolean(activeConv?.disappearingMessagesSeconds) && (
                <span title="24h disappearing messages" className="text-amber-500 shrink-0">
                  <Timer className="w-3.5 h-3.5" />
                </span>
              )}
            </div>

            <div className="flex items-center gap-1 shrink-0">
              {activeConv && (
                <>
                  <button
                    type="button"
                    onClick={() => void startConversationCall(activeConv.id, "audio")}
                    className="p-1.5 rounded-lg hover:bg-surface-container-high text-on-surface-variant"
                    title="Voice call"
                    aria-label="Voice call"
                  >
                    <Phone className="w-3.5 h-3.5" />
                  </button>
                  <button
                    type="button"
                    onClick={() => void startConversationCall(activeConv.id, "video")}
                    className="p-1.5 rounded-lg hover:bg-surface-container-high text-on-surface-variant"
                    title="Video call"
                    aria-label="Video call"
                  >
                    <Video className="w-3.5 h-3.5" />
                  </button>
                </>
              )}
              <button
                type="button"
                onClick={() => {
                  closeFloatingChat();
                  router.push(
                    activeConv
                      ? `/dashboard/messages?chat=${encodeURIComponent(activeConv.id)}`
                      : "/dashboard/messages"
                  );
                }}
                className="p-1.5 rounded-lg hover:bg-surface-container-high text-on-surface-variant"
                title="Open full Messenger"
                aria-label="Open full Messenger"
              >
                <ExternalLink className="w-3.5 h-3.5" />
              </button>
              <button
                type="button"
                onClick={closeFloatingChat}
                className="p-1.5 rounded-lg hover:bg-surface-container-high text-on-surface-variant"
                title="Minimize"
                aria-label="Minimize floating chat"
              >
                <Minimize2 className="w-3.5 h-3.5" />
              </button>
            </div>
          </div>

          {/* Body: Chat list OR active thread */}
          {!activeConv ? (
            <div className="flex-1 min-h-0 overflow-y-auto divide-y divide-surface-container-high/60">
              {conversations.length === 0 ? (
                <div className="h-full flex flex-col items-center justify-center p-6 text-center gap-2">
                  <MessageCircle className="w-8 h-8 text-on-surface-variant/60" />
                  <p className="text-xs text-on-surface-variant">
                    No active chats yet. Open Messenger to start one.
                  </p>
                </div>
              ) : (
                conversations.slice(0, 15).map((conv) => {
                  const other = conv.participants.find((p) => p.userId !== currentUser.id);
                  return (
                    <button
                      key={conv.id}
                      type="button"
                      onClick={() => setSelectedId(conv.id)}
                      className="w-full px-3.5 py-2.5 flex items-center gap-2.5 text-left hover:bg-surface-container-high/50 transition-colors"
                    >
                      <CommAvatar
                        avatarUrl={other?.avatarUrl}
                        userId={other?.userId || conv.id}
                        name={conv.name}
                        online={other?.online}
                        size="sm"
                      />
                      <div className="flex-1 min-w-0">
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-xs font-semibold truncate">{conv.name}</span>
                          {conv.unreadCount > 0 && (
                            <span className="px-1.5 py-0.5 rounded-full bg-stitch-primary text-on-primary text-[10px] font-bold">
                              {conv.unreadCount}
                            </span>
                          )}
                        </div>
                        <p className="text-[11px] text-on-surface-variant truncate">
                          {conv.lastMessage?.text || "Tap to open chat"}
                        </p>
                      </div>
                    </button>
                  );
                })
              )}
            </div>
          ) : (
            <>
              <div className="flex-1 min-h-0 overflow-y-auto px-3 py-3 space-y-2">
                {loadingMsgs ? (
                  <div className="h-full flex items-center justify-center">
                    <Loader2 className="w-5 h-5 animate-spin text-stitch-primary" />
                  </div>
                ) : messages.length === 0 ? (
                  <div className="h-full flex items-center justify-center text-xs text-on-surface-variant">
                    Say hi to {activeConv.name}!
                  </div>
                ) : (
                  messages.map((msg) => {
                    const isMine = msg.senderId === currentUser.id;
                    return (
                      <div
                        key={msg.id}
                        className={`flex ${isMine ? "justify-end" : "justify-start"}`}
                      >
                        <div
                          className={`max-w-[82%] rounded-2xl px-3 py-2 text-xs leading-relaxed break-words ${
                            isMine
                              ? "bg-stitch-primary text-on-primary rounded-br-sm"
                              : "bg-surface-container-high text-on-surface rounded-bl-sm"
                          }`}
                        >
                          {msg.isDeleted ? (
                            <span className="italic opacity-70">Message deleted</span>
                          ) : (
                            msg.content || (msg.attachments?.length ? "📎 Attachment" : "")
                          )}
                        </div>
                      </div>
                    );
                  })
                )}
                <div ref={messagesEndRef} />
              </div>

              <form
                onSubmit={(e) => void handleSend(e)}
                className="shrink-0 p-2.5 border-t border-surface-container-high flex items-center gap-2 bg-surface-container-low/70"
              >
                <input
                  type="text"
                  value={draft}
                  onChange={(e) => setDraft(e.target.value)}
                  placeholder="Write a reply..."
                  className="flex-1 min-w-0 h-10 px-3 rounded-xl bg-surface-container border border-surface-container-high text-[16px] sm:text-xs text-on-surface placeholder:text-on-surface-variant focus:outline-none focus:ring-2 focus:ring-stitch-primary/40"
                />
                <button
                  type="submit"
                  disabled={!draft.trim() || sending}
                  aria-label="Send message"
                  className="w-10 h-10 rounded-xl bg-stitch-primary text-on-primary flex items-center justify-center disabled:opacity-50 shrink-0"
                >
                  {sending ? (
                    <Loader2 className="w-4 h-4 animate-spin" />
                  ) : (
                    <Send className="w-4 h-4" />
                  )}
                </button>
              </form>
            </>
          )}
        </aside>
      )}
    </>
  );
}
