"use client";

import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useSearchParams } from "next/navigation";
import {
  ArrowLeft,
  Ban,
  Bell,
  BellOff,
  Check,
  CheckCheck,
  Copy,
  Edit3,
  FileText,
  Info,
  Link2,
  Loader2,
  Lock,
  MessageSquare,
  MessageSquarePlus,
  Paperclip,
  Phone,
  PhoneCall,
  PhoneIncoming,
  PhoneMissed,
  Pin,
  PinOff,
  Play,
  Reply,
  Search,
  Send,
  ShieldOff,
  SlidersHorizontal,
  SmilePlus,
  Sparkles,
  Trash2,
  UserCheck,
  UserMinus,
  UserPlus,
  Users,
  Video,
  X,
} from "lucide-react";
import { useComm } from "@/context/CommContext";
import { CommAvatar } from "@/components/comm/CommAvatar";
import { CommErrorBoundary } from "@/components/comm/CommErrorBoundary";
import { commRingtone, RINGTONE_PRESETS } from "@/lib/comm/ringtone";
import type {
  CallHistoryDTO,
  CommAttachment,
  CommConversationDTO,
  CommMessageDTO,
  CommRealtimeEvent,
  CommRingtonePreset,
  CommUserSummary,
} from "@/lib/comm/types";
import { subscribeToCommEvents } from "@/lib/notifications/notification-events";
import { AttachmentUpload, type Attachment } from "@/components/ui/AttachmentUpload";
import { FilePreviewModal, type PreviewableFile } from "@/components/ui/FilePreviewModal";
import { uploadFile } from "@/actions/cloudinary.actions";
import { buildAssetProxyUrl, isImageAsset } from "@/lib/media-utils";

const QUICK_REACTIONS = ["👍", "❤️", "😂", "🔥", "🎉", "🙏"];

function formatMessageTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  return date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

function formatDayLabel(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  const now = new Date();
  const todayKey = now.toDateString();
  const yest = new Date(now);
  yest.setDate(now.getDate() - 1);
  if (date.toDateString() === todayKey) return "Today";
  if (date.toDateString() === yest.toDateString()) return "Yesterday";
  return date.toLocaleDateString([], { month: "short", day: "numeric", year: "numeric" });
}

function formatCompactDuration(seconds: number): string {
  if (!seconds || seconds <= 0) return "0:00";
  const m = Math.floor(seconds / 60);
  const s = seconds % 60;
  return `${m}:${String(s).padStart(2, "0")}`;
}

function extractMeetRoomCode(text: string): string | null {
  const m = text.match(/\/dashboard\/messages\/meet\/([a-z0-9-]+)/i);
  return m?.[1]?.toLowerCase() || null;
}

function MessengerWorkspaceInner({
  initialConversations,
}: {
  initialConversations: CommConversationDTO[];
}) {
  const searchParams = useSearchParams();
  const {
    currentUser,
    activeCall,
    presenceOverrides,
    setUnreadMessagesCount,
    commSettings,
    updateCommSettings,
    startConversationCall,
    startInstantMeet,
    createMeetLinkOnly,
    joinCallRoomById,
  } = useComm();

  const initialChatParam = searchParams?.get("chat");
  const [conversations, setConversations] =
    useState<CommConversationDTO[]>(initialConversations);
  const [selectedId, setSelectedId] = useState<string | null>(() => {
    if (
      initialChatParam &&
      initialConversations.some((c) => c.id === initialChatParam)
    ) {
      return initialChatParam;
    }
    return initialConversations[0]?.id || null;
  });
  const [mobileShowThread, setMobileShowThread] = useState<boolean>(() =>
    Boolean(
      initialChatParam &&
        initialConversations.some((c) => c.id === initialChatParam)
    )
  );
  const handledUrlParamsRef = useRef(false);

  const [leftTab, setLeftTab] = useState<"all" | "requests" | "groups" | "calls">("all");
  const [searchQuery, setSearchQuery] = useState("");
  const [joinCodeInput, setJoinCodeInput] = useState("");

  // Active thread messages state
  const [messages, setMessages] = useState<CommMessageDTO[]>([]);
  const [loadingMessages, setLoadingMessages] = useState(false);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [hasMoreMessages, setHasMoreMessages] = useState(false);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [typingUsers, setTypingUsers] = useState<
    Record<string, { name: string; expiresAt: number }>
  >({});

  // Composer state
  const [draft, setDraft] = useState("");
  const [attachments, setAttachments] = useState<Attachment[]>([]);
  const [pastingImage, setPastingImage] = useState(false);
  const [showAttachmentBox, setShowAttachmentBox] = useState(false);
  const [replyTarget, setReplyTarget] = useState<CommMessageDTO | null>(null);
  const [editingMessage, setEditingMessage] = useState<CommMessageDTO | null>(null);
  const [sending, setSending] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [openReactionMsgId, setOpenReactionMsgId] = useState<string | null>(null);
  const [activeBubbleMenuId, setActiveBubbleMenuId] = useState<string | null>(null);

  // Calls tab state
  const [callHistory, setCallHistory] = useState<CallHistoryDTO[]>([]);
  const [loadingCalls, setLoadingCalls] = useState(false);

  // Preview modal state
  const [previewFile, setPreviewFile] = useState<PreviewableFile | null>(null);
  const [previewGallery, setPreviewGallery] = useState<PreviewableFile[] | undefined>(
    undefined
  );

  // Native <dialog> refs & states
  const dmDialogRef = useRef<HTMLDialogElement | null>(null);
  const groupDialogRef = useRef<HTMLDialogElement | null>(null);
  const groupInfoDialogRef = useRef<HTMLDialogElement | null>(null);
  const deleteDialogRef = useRef<HTMLDialogElement | null>(null);
  const settingsDialogRef = useRef<HTMLDialogElement | null>(null);
  const meetDialogRef = useRef<HTMLDialogElement | null>(null);

  const [dmModalOpen, setDmModalOpen] = useState(false);
  const [groupModalOpen, setGroupModalOpen] = useState(false);
  const [groupInfoOpen, setGroupInfoOpen] = useState(false);
  const [deleteDialogMsg, setDeleteDialogMsg] = useState<CommMessageDTO | null>(null);
  const [settingsModalOpen, setSettingsModalOpen] = useState(false);
  const [meetModalOpen, setMeetModalOpen] = useState(false);

  // Meet launch dialog state
  const [meetTitleInput, setMeetTitleInput] = useState("");
  const [meetLockInput, setMeetLockInput] = useState(false);
  const [generatedMeetUrl, setGeneratedMeetUrl] = useState<string | null>(null);
  const [copiedGeneratedMeet, setCopiedGeneratedMeet] = useState(false);

  // Directory & Requests/Blocks
  const [userDirectory, setUserDirectory] = useState<CommUserSummary[]>([]);
  const [userSearch, setUserSearch] = useState("");
  const [loadingUsers, setLoadingUsers] = useState(false);
  const [blockedUsers, setBlockedUsers] = useState<CommUserSummary[]>([]);

  const [newGroupName, setNewGroupName] = useState("");
  const [newGroupDesc, setNewGroupDesc] = useState("");
  const [selectedMemberIds, setSelectedMemberIds] = useState<string[]>([]);
  const [creatingChat, setCreatingChat] = useState(false);

  // Group edit state
  const [editGroupName, setEditGroupName] = useState("");
  const [savingGroup, setSavingGroup] = useState(false);
  const [copiedMeetBanner, setCopiedMeetBanner] = useState(false);

  const threadEndRef = useRef<HTMLDivElement | null>(null);
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const lastTypingSentAtRef = useRef(0);
  const selectedIdRef = useRef<string | null>(selectedId);

  useEffect(() => {
    selectedIdRef.current = selectedId;
  }, [selectedId]);

  const selectedConversation = useMemo(
    () => conversations.find((c) => c.id === selectedId) || null,
    [conversations, selectedId]
  );

  // Keep global unread count aligned with accepted conversation unread totals
  useEffect(() => {
    const total = conversations
      .filter((c) => c.requestStatus !== "declined" && !c.isBlockedByMe)
      .reduce((sum, c) => sum + (c.unreadCount || 0), 0);
    setUnreadMessagesCount(total);
  }, [conversations, setUnreadMessagesCount]);

  // Handle ?newMeet=1 once from Command Menu
  useEffect(() => {
    if (handledUrlParamsRef.current) return;
    handledUrlParamsRef.current = true;
    if (searchParams?.get("newMeet") === "1") {
      void startInstantMeet({ title: `${currentUser.name}'s Instant Meet`, mode: "video" });
    }
  }, [searchParams, currentUser.name, startInstantMeet]);

  const reloadConversations = useCallback(async () => {
    try {
      const res = await fetch("/api/comm/conversations", { cache: "no-store" });
      if (!res.ok) return;
      const data = (await res.json()) as { conversations?: CommConversationDTO[] };
      if (data.conversations) {
        setConversations(data.conversations);
      }
    } catch {
      // Ignore
    }
  }, []);

  const loadBlockedUsers = useCallback(async () => {
    try {
      const res = await fetch("/api/comm/blocks", { cache: "no-store" });
      if (!res.ok) return;
      const data = (await res.json()) as { blockedUsers?: CommUserSummary[] };
      if (data.blockedUsers) setBlockedUsers(data.blockedUsers);
    } catch {
      // Ignore
    }
  }, []);

  useEffect(() => {
    if (leftTab !== "calls") return;
    let cancelled = false;
    void fetch("/api/comm/calls", { cache: "no-store" })
      .then((res) => (res.ok ? res.json() : null))
      .then((data: { history?: CallHistoryDTO[] } | null) => {
        if (!cancelled && data?.history) setCallHistory(data.history);
      })
      .finally(() => {
        if (!cancelled) setLoadingCalls(false);
      });
    return () => {
      cancelled = true;
    };
  }, [leftTab]);

  const markConversationRead = useCallback(async (conversationId: string) => {
    setConversations((prev) =>
      prev.map((c) => (c.id === conversationId ? { ...c, unreadCount: 0 } : c))
    );
    try {
      await fetch(`/api/comm/conversations/${encodeURIComponent(conversationId)}/read`, {
        method: "POST",
      });
    } catch {
      // Ignore
    }
  }, []);

  // Load initial messages when selected conversation changes
  useEffect(() => {
    if (!selectedId) {
      const clearTimer = window.setTimeout(() => {
        setMessages([]);
        setHasMoreMessages(false);
        setNextCursor(null);
      }, 0);
      return () => window.clearTimeout(clearTimer);
    }

    let cancelled = false;
    const loadingTimer = window.setTimeout(() => {
      if (!cancelled) {
        setLoadingMessages(true);
        setTypingUsers({});
        setReplyTarget(null);
        setEditingMessage(null);
        setOpenReactionMsgId(null);
        setActiveBubbleMenuId(null);
        setActionError(null);
      }
    }, 0);

    void fetch(`/api/comm/conversations/${encodeURIComponent(selectedId)}/messages?limit=40`, {
      cache: "no-store",
    })
      .then((res) => (res.ok ? res.json() : null))
      .then(
        (
          data: {
            messages?: CommMessageDTO[];
            hasMore?: boolean;
            nextCursor?: string | null;
          } | null
        ) => {
          if (cancelled) return;
          if (data?.messages) {
            setMessages(data.messages);
            setHasMoreMessages(Boolean(data.hasMore));
            setNextCursor(data.nextCursor || null);
            void markConversationRead(selectedId);
            window.requestAnimationFrame(() => {
              threadEndRef.current?.scrollIntoView({ behavior: "auto" });
            });
          }
        }
      )
      .finally(() => {
        window.clearTimeout(loadingTimer);
        if (!cancelled) setLoadingMessages(false);
      });

    return () => {
      cancelled = true;
      window.clearTimeout(loadingTimer);
    };
  }, [selectedId, markConversationRead]);

  // Prune stale typing indicators
  useEffect(() => {
    if (Object.keys(typingUsers).length === 0) return;
    const timer = window.setInterval(() => {
      const now = Date.now();
      setTypingUsers((prev) => {
        let changed = false;
        const next: typeof prev = {};
        for (const [uid, info] of Object.entries(prev)) {
          if (info.expiresAt > now) {
            next[uid] = info;
          } else {
            changed = true;
          }
        }
        return changed ? next : prev;
      });
    }, 1500);
    return () => window.clearInterval(timer);
  }, [typingUsers]);

  // Real-time SSE subscription
  useEffect(() => {
    const unsub = subscribeToCommEvents((ev: CommRealtimeEvent) => {
      switch (ev.type) {
        case "chat:message": {
          const isCurrent = selectedIdRef.current === ev.conversationId;
          setConversations((prev) => {
            const exists = prev.some((c) => c.id === ev.conversationId);
            if (!exists) {
              void reloadConversations();
              return prev;
            }
            const updated = prev.map((c) => {
              if (c.id !== ev.conversationId) return c;
              return {
                ...c,
                lastMessageAt: ev.message.createdAt,
                lastMessage: {
                  messageId: ev.message.id,
                  senderId: ev.message.senderId,
                  senderName: ev.message.senderName,
                  text:
                    ev.message.content ||
                    (ev.message.attachments.length > 0 ? "📷 Photo / Attachment" : ""),
                  type: ev.message.type,
                  createdAt: ev.message.createdAt,
                },
                unreadCount:
                  isCurrent || ev.message.senderId === currentUser.id
                    ? 0
                    : (c.unreadCount || 0) + 1,
              };
            });
            return [...updated].sort((a, b) => {
              const aPinned = Boolean(
                a.participants.find((p) => p.userId === currentUser.id)?.pinned
              );
              const bPinned = Boolean(
                b.participants.find((p) => p.userId === currentUser.id)?.pinned
              );
              if (aPinned !== bPinned) return aPinned ? -1 : 1;
              return new Date(b.lastMessageAt).getTime() - new Date(a.lastMessageAt).getTime();
            });
          });

          if (isCurrent) {
            setMessages((prev) =>
              prev.some((m) => m.id === ev.message.id) ? prev : [...prev, ev.message]
            );
            setTypingUsers((prev) => {
              if (!(ev.message.senderId in prev)) return prev;
              const copy = { ...prev };
              delete copy[ev.message.senderId];
              return copy;
            });
            if (ev.message.senderId !== currentUser.id) {
              void markConversationRead(ev.conversationId);
            }
            window.requestAnimationFrame(() => {
              threadEndRef.current?.scrollIntoView({ behavior: "smooth" });
            });
          }
          break;
        }
        case "chat:message_updated": {
          if (selectedIdRef.current === ev.conversationId) {
            setMessages((prev) =>
              prev.map((m) => (m.id === ev.message.id ? ev.message : m))
            );
          }
          break;
        }
        case "chat:message_deleted": {
          if (selectedIdRef.current === ev.conversationId) {
            setMessages((prev) =>
              prev.map((m) =>
                m.id === ev.messageId
                  ? { ...m, isDeleted: true, content: "", attachments: [], reactions: [] }
                  : m
              )
            );
          }
          break;
        }
        case "chat:reaction": {
          if (selectedIdRef.current === ev.conversationId) {
            setMessages((prev) =>
              prev.map((m) =>
                m.id === ev.messageId ? { ...m, reactions: ev.reactions } : m
              )
            );
          }
          break;
        }
        case "chat:read": {
          if (selectedIdRef.current === ev.conversationId) {
            setMessages((prev) =>
              prev.map((m) => {
                if (m.readBy.some((r) => r.userId === ev.userId)) return m;
                return {
                  ...m,
                  readBy: [...m.readBy, { userId: ev.userId, readAt: ev.readAt }],
                };
              })
            );
          }
          break;
        }
        case "chat:typing": {
          if (
            selectedIdRef.current === ev.conversationId &&
            ev.userId !== currentUser.id
          ) {
            setTypingUsers((prev) => {
              const copy = { ...prev };
              if (ev.isTyping) {
                copy[ev.userId] = {
                  name: ev.userName,
                  expiresAt: Date.now() + 4500,
                };
              } else {
                delete copy[ev.userId];
              }
              return copy;
            });
          }
          break;
        }
        case "chat:request_updated": {
          setConversations((prev) =>
            prev.map((c) =>
              c.id === ev.conversationId
                ? { ...c, requestStatus: ev.requestStatus }
                : c
            )
          );
          break;
        }
        case "comm:block_updated": {
          void reloadConversations();
          void loadBlockedUsers();
          break;
        }
        case "chat:conversation_updated": {
          if (ev.removedUserId === currentUser.id || ev.deleted) {
            setConversations((prev) => prev.filter((c) => c.id !== ev.conversationId));
            if (selectedIdRef.current === ev.conversationId) {
              setSelectedId(null);
              setMobileShowThread(false);
            }
          } else {
            void reloadConversations();
          }
          break;
        }
        case "call:incoming":
        case "call:participant_joined":
        case "call:participant_left":
        case "call:accepted": {
          if (ev.call.conversationId) {
            setConversations((prev) =>
              prev.map((c) =>
                c.id === ev.call.conversationId ? { ...c, activeCall: ev.call } : c
              )
            );
          }
          break;
        }
        case "call:ended": {
          if (ev.conversationId) {
            setConversations((prev) =>
              prev.map((c) =>
                c.id === ev.conversationId ? { ...c, activeCall: null } : c
              )
            );
          }
          break;
        }
      }
    });

    return () => unsub();
  }, [currentUser.id, loadBlockedUsers, markConversationRead, reloadConversations]);

  // Native <dialog> open/close lifecycles
  useEffect(() => {
    const d = dmDialogRef.current;
    if (!d) return;
    if (dmModalOpen && !d.open) d.showModal();
    else if (!dmModalOpen && d.open) d.close();
  }, [dmModalOpen]);

  useEffect(() => {
    const d = groupDialogRef.current;
    if (!d) return;
    if (groupModalOpen && !d.open) d.showModal();
    else if (!groupModalOpen && d.open) d.close();
  }, [groupModalOpen]);

  useEffect(() => {
    const d = groupInfoDialogRef.current;
    if (!d) return;
    if (groupInfoOpen && !d.open) d.showModal();
    else if (!groupInfoOpen && d.open) d.close();
  }, [groupInfoOpen]);

  useEffect(() => {
    const d = deleteDialogRef.current;
    if (!d) return;
    if (deleteDialogMsg && !d.open) d.showModal();
    else if (!deleteDialogMsg && d.open) d.close();
  }, [deleteDialogMsg]);

  useEffect(() => {
    const d = settingsDialogRef.current;
    if (!d) return;
    if (settingsModalOpen && !d.open) d.showModal();
    else if (!settingsModalOpen && d.open) d.close();
  }, [settingsModalOpen]);

  useEffect(() => {
    const d = meetDialogRef.current;
    if (!d) return;
    if (meetModalOpen && !d.open) d.showModal();
    else if (!meetModalOpen && d.open) d.close();
  }, [meetModalOpen]);

  // Fetch user directory when picker modal opens
  useEffect(() => {
    if (!dmModalOpen && !groupModalOpen && !groupInfoOpen) return;
    let cancelled = false;
    const timer = window.setTimeout(() => {
      if (cancelled) return;
      setLoadingUsers(true);
      void fetch(`/api/comm/users?q=${encodeURIComponent(userSearch.trim())}`, {
        cache: "no-store",
      })
        .then((res) => (res.ok ? res.json() : null))
        .then((data: { users?: CommUserSummary[] } | null) => {
          if (!cancelled && data?.users) setUserDirectory(data.users);
        })
        .finally(() => {
          if (!cancelled) setLoadingUsers(false);
        });
    }, 180);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [dmModalOpen, groupModalOpen, groupInfoOpen, userSearch]);

  const handleLoadOlderMessages = async () => {
    if (!selectedId || !nextCursor || loadingOlder) return;
    const container = scrollContainerRef.current;
    const prevScrollHeight = container?.scrollHeight || 0;
    setLoadingOlder(true);
    try {
      const res = await fetch(
        `/api/comm/conversations/${encodeURIComponent(selectedId)}/messages?limit=40&cursor=${encodeURIComponent(nextCursor)}`,
        { cache: "no-store" }
      );
      if (!res.ok) return;
      const data = (await res.json()) as {
        messages?: CommMessageDTO[];
        hasMore?: boolean;
        nextCursor?: string | null;
      };
      if (data.messages && data.messages.length > 0) {
        setMessages((prev) => {
          const existingIds = new Set(prev.map((m) => m.id));
          const uniqueOlder = data.messages!.filter((m) => !existingIds.has(m.id));
          return [...uniqueOlder, ...prev];
        });
        setHasMoreMessages(Boolean(data.hasMore));
        setNextCursor(data.nextCursor || null);
        window.requestAnimationFrame(() => {
          if (container) {
            container.scrollTop = container.scrollHeight - prevScrollHeight;
          }
        });
      } else {
        setHasMoreMessages(false);
      }
    } finally {
      setLoadingOlder(false);
    }
  };

  const emitTypingStatus = useCallback((isTyping: boolean) => {
    const convId = selectedIdRef.current;
    if (!convId) return;
    const now = Date.now();
    if (isTyping && now - lastTypingSentAtRef.current < 1800) return;
    lastTypingSentAtRef.current = now;
    void fetch(`/api/comm/conversations/${encodeURIComponent(convId)}/typing`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ isTyping }),
    }).catch(() => {});
  }, []);

  // Clipboard image paste support directly in chat composer
  const handleComposerPaste = async (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
    const items = Array.from(e.clipboardData?.items || []);
    const imageItem = items.find((item) => item.type.startsWith("image/"));
    if (!imageItem) return;
    const file = imageItem.getAsFile();
    if (!file) return;
    e.preventDefault();
    setPastingImage(true);
    setActionError(null);
    try {
      const fd = new FormData();
      fd.append("file", file, file.name || `screenshot-${Date.now()}.png`);
      const uploaded = await uploadFile(fd, "manageo/chat");
      if (uploaded.success && uploaded.url && uploaded.publicId) {
        setAttachments((prev) => [
          ...prev,
          {
            url: uploaded.url!,
            publicId: uploaded.publicId!,
            resourceType: uploaded.resourceType || "image",
            originalFilename: uploaded.originalFilename || file.name || "Pasted image.png",
          },
        ]);
      } else {
        setActionError(uploaded.error || "Failed to upload pasted image.");
      }
    } catch {
      setActionError("Failed to upload pasted image.");
    } finally {
      setPastingImage(false);
    }
  };

  const handleSubmitComposer = async (e?: React.FormEvent) => {
    e?.preventDefault();
    if (!selectedId || sending) return;
    setActionError(null);

    const trimmed = draft.trim();

    if (editingMessage) {
      if (!trimmed) return;
      setSending(true);
      try {
        const res = await fetch(
          `/api/comm/conversations/${encodeURIComponent(selectedId)}/messages/${encodeURIComponent(editingMessage.id)}`,
          {
            method: "PATCH",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ content: trimmed }),
          }
        );
        if (res.ok) {
          const data = (await res.json()) as { message?: CommMessageDTO };
          if (data.message) {
            setMessages((prev) =>
              prev.map((m) => (m.id === data.message!.id ? data.message! : m))
            );
          }
          setEditingMessage(null);
          setDraft("");
        } else {
          const errData = (await res.json().catch(() => ({}))) as { error?: string };
          setActionError(errData.error || "Failed to edit message.");
        }
      } finally {
        setSending(false);
      }
      return;
    }

    if (!trimmed && attachments.length === 0) return;

    setSending(true);
    emitTypingStatus(false);
    try {
      const payload: {
        content: string;
        attachments: CommAttachment[];
        replyToMessageId?: string;
      } = {
        content: trimmed,
        attachments: attachments.map((a) => ({
          url: a.url,
          publicId: a.publicId,
          resourceType: a.resourceType,
          originalFilename: a.originalFilename,
        })),
        ...(replyTarget ? { replyToMessageId: replyTarget.id } : {}),
      };

      const res = await fetch(
        `/api/comm/conversations/${encodeURIComponent(selectedId)}/messages`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
        }
      );

      if (res.ok) {
        const data = (await res.json()) as { message?: CommMessageDTO };
        setDraft("");
        setAttachments([]);
        setShowAttachmentBox(false);
        setReplyTarget(null);
        if (data.message) {
          setMessages((prev) =>
            prev.some((m) => m.id === data.message!.id) ? prev : [...prev, data.message!]
          );
          window.requestAnimationFrame(() => {
            threadEndRef.current?.scrollIntoView({ behavior: "smooth" });
          });
        }
        await reloadConversations();
      } else {
        const errData = (await res.json().catch(() => ({}))) as { error?: string };
        setActionError(errData.error || "Unable to send message.");
      }
    } finally {
      setSending(false);
    }
  };

  const handleToggleReaction = async (messageId: string, emoji: string) => {
    if (!selectedId) return;
    setOpenReactionMsgId(null);
    setActiveBubbleMenuId(null);
    const res = await fetch(
      `/api/comm/conversations/${encodeURIComponent(selectedId)}/messages/${encodeURIComponent(messageId)}`,
      {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ emoji }),
      }
    );
    if (res.ok) {
      const data = (await res.json()) as {
        message?: CommMessageDTO;
        reactions?: CommMessageDTO["reactions"];
      };
      const nextReactions = data.message?.reactions || data.reactions;
      if (nextReactions) {
        setMessages((prev) =>
          prev.map((m) => (m.id === messageId ? { ...m, reactions: nextReactions } : m))
        );
      }
    }
  };

  const handleConfirmDeleteMessage = async (scope: "me" | "everyone") => {
    if (!selectedId || !deleteDialogMsg) return;
    const messageId = deleteDialogMsg.id;
    setDeleteDialogMsg(null);
    const res = await fetch(
      `/api/comm/conversations/${encodeURIComponent(selectedId)}/messages/${encodeURIComponent(messageId)}?scope=${scope}`,
      { method: "DELETE" }
    );
    if (res.ok) {
      if (scope === "me") {
        setMessages((prev) => prev.filter((m) => m.id !== messageId));
      } else {
        setMessages((prev) =>
          prev.map((m) =>
            m.id === messageId
              ? { ...m, isDeleted: true, content: "", attachments: [], reactions: [] }
              : m
          )
        );
      }
      void reloadConversations();
    } else {
      const err = (await res.json().catch(() => ({}))) as { error?: string };
      setActionError(err.error || "Failed to delete message.");
    }
  };

  const handleStartDirectChat = async (targetUserId: string) => {
    if (creatingChat) return;
    setCreatingChat(true);
    try {
      const res = await fetch("/api/comm/conversations", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ type: "direct", targetUserId }),
      });
      if (res.ok) {
        const data = (await res.json()) as { conversation?: CommConversationDTO };
        if (data.conversation) {
          setConversations((prev) => {
            const exists = prev.some((c) => c.id === data.conversation!.id);
            return exists
              ? prev.map((c) => (c.id === data.conversation!.id ? data.conversation! : c))
              : [data.conversation!, ...prev];
          });
          setLeftTab(data.conversation.requestStatus === "pending" ? "requests" : "all");
          setSelectedId(data.conversation.id);
          setMobileShowThread(true);
          setDmModalOpen(false);
          setUserSearch("");
        }
      } else {
        const err = (await res.json().catch(() => ({}))) as { error?: string };
        setActionError(err.error || "Could not start direct chat.");
      }
    } finally {
      setCreatingChat(false);
    }
  };

  const handleRespondToRequest = async (
    conversationId: string,
    requestAction: "accept" | "decline"
  ) => {
    const res = await fetch(
      `/api/comm/conversations/${encodeURIComponent(conversationId)}`,
      {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ requestAction }),
      }
    );
    if (res.ok) {
      await reloadConversations();
      if (requestAction === "accept") {
        setLeftTab("all");
      } else {
        setSelectedId(null);
        setMobileShowThread(false);
      }
    }
  };

  const handleBlockOrUnblockPeer = async (targetUserId: string, block: boolean) => {
    const res = await fetch(
      block
        ? "/api/comm/blocks"
        : `/api/comm/blocks?targetUserId=${encodeURIComponent(targetUserId)}`,
      {
        method: block ? "POST" : "DELETE",
        ...(block
          ? {
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ targetUserId }),
            }
          : {}),
      }
    );
    if (res.ok) {
      await Promise.all([reloadConversations(), loadBlockedUsers()]);
    }
  };

  const handleCreateGroup = async (e: React.FormEvent) => {
    e.preventDefault();
    if (creatingChat || !newGroupName.trim() || selectedMemberIds.length === 0) return;
    setCreatingChat(true);
    try {
      const res = await fetch("/api/comm/conversations", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          type: "group",
          name: newGroupName.trim(),
          description: newGroupDesc.trim() || undefined,
          memberIds: selectedMemberIds,
        }),
      });
      if (res.ok) {
        const data = (await res.json()) as { conversation?: CommConversationDTO };
        if (data.conversation) {
          setConversations((prev) => [data.conversation!, ...prev]);
          setLeftTab("all");
          setSelectedId(data.conversation.id);
          setMobileShowThread(true);
          setGroupModalOpen(false);
          setNewGroupName("");
          setNewGroupDesc("");
          setSelectedMemberIds([]);
          setUserSearch("");
        }
      }
    } finally {
      setCreatingChat(false);
    }
  };

  const handleTogglePinOrMute = async (
    conv: CommConversationDTO,
    patch: { pinned?: boolean; muted?: boolean }
  ) => {
    const res = await fetch(`/api/comm/conversations/${encodeURIComponent(conv.id)}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(patch),
    });
    if (res.ok) {
      await reloadConversations();
    }
  };

  const handleGroupUpdate = async (patch: Record<string, unknown>) => {
    if (!selectedConversation || savingGroup) return;
    setSavingGroup(true);
    try {
      const res = await fetch(
        `/api/comm/conversations/${encodeURIComponent(selectedConversation.id)}`,
        {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(patch),
        }
      );
      if (res.ok) {
        await reloadConversations();
        if (patch.leaveGroup) {
          setGroupInfoOpen(false);
          setSelectedId(null);
          setMobileShowThread(false);
        }
      }
    } finally {
      setSavingGroup(false);
    }
  };

  const handleDeleteGroup = async () => {
    if (!selectedConversation || savingGroup) return;
    setSavingGroup(true);
    try {
      const res = await fetch(
        `/api/comm/conversations/${encodeURIComponent(selectedConversation.id)}`,
        { method: "DELETE" }
      );
      if (res.ok) {
        setGroupInfoOpen(false);
        setConversations((prev) => prev.filter((c) => c.id !== selectedConversation.id));
        setSelectedId(null);
        setMobileShowThread(false);
      }
    } finally {
      setSavingGroup(false);
    }
  };

  const handleStartMeetNow = async (mode: "audio" | "video") => {
    setMeetModalOpen(false);
    const call = await startInstantMeet({
      title: meetTitleInput.trim() || `${currentUser.name}'s Meet`,
      mode,
      isLocked: meetLockInput,
    });
    if (call && typeof navigator !== "undefined" && navigator.clipboard) {
      const url = `${window.location.origin}/dashboard/messages/meet/${call.roomCode}`;
      void navigator.clipboard.writeText(url).catch(() => {});
    }
  };

  const handleGenerateShareLink = async () => {
    const res = await createMeetLinkOnly({
      title: meetTitleInput.trim() || `${currentUser.name}'s Scheduled Meet`,
      mode: "video",
      isLocked: meetLockInput,
    });
    if (res && typeof window !== "undefined") {
      const full = `${window.location.origin}${res.meetPath}`;
      setGeneratedMeetUrl(full);
    }
  };

  const handleJoinByCode = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleaned = joinCodeInput.trim().toLowerCase().replace(/^.*\/meet\//, "");
    if (!cleaned) return;
    await joinCallRoomById(cleaned);
    setJoinCodeInput("");
    setMeetModalOpen(false);
  };

  const isUserOnline = useCallback(
    (userId: string, fallbackOnline: boolean) => {
      if (userId in presenceOverrides) return presenceOverrides[userId];
      return fallbackOnline;
    },
    [presenceOverrides]
  );

  const pendingRequestCount = useMemo(
    () =>
      conversations.filter(
        (c) =>
          c.type === "direct" &&
          c.requestStatus === "pending" &&
          !c.isBlockedByMe &&
          !c.isBlockedByPeer
      ).length,
    [conversations]
  );

  const filteredConversations = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return conversations.filter((c) => {
      if (c.requestStatus === "declined") return false;
      if (leftTab === "requests") {
        if (c.requestStatus !== "pending") return false;
      } else if (leftTab === "groups") {
        if (c.type !== "group") return false;
      } else if (leftTab === "all") {
        // Show accepted chats + groups; pending chats are dedicated in Requests tab (unless selected directly)
        if (c.requestStatus === "pending" && c.id !== selectedId) return false;
      }

      if (!q) return true;
      return (
        c.name.toLowerCase().includes(q) ||
        (c.lastMessage?.text || "").toLowerCase().includes(q) ||
        c.participants.some((p) => p.name.toLowerCase().includes(q))
      );
    });
  }, [conversations, leftTab, searchQuery, selectedId]);

  const myParticipant = selectedConversation?.participants.find(
    (p) => p.userId === currentUser.id
  );
  const directPeer =
    selectedConversation?.type === "direct"
      ? selectedConversation.participants.find((p) => p.userId !== currentUser.id)
      : undefined;
  const directPeerOnline =
    directPeer &&
    !selectedConversation?.isBlockedByMe &&
    !selectedConversation?.isBlockedByPeer
      ? isUserOnline(directPeer.userId, directPeer.online)
      : false;
  const isGroupAdmin =
    selectedConversation?.type === "group" && myParticipant?.role === "admin";

  const isDirectPending =
    selectedConversation?.type === "direct" &&
    selectedConversation.requestStatus === "pending";
  const isIncomingRequest =
    Boolean(isDirectPending) && selectedConversation?.requestedBy !== currentUser.id;
  const isOutgoingLimitReached =
    Boolean(isDirectPending) &&
    selectedConversation?.requestedBy === currentUser.id &&
    (selectedConversation?.requestMessageCount || 0) >= 1;
  const isBlocked = Boolean(
    selectedConversation?.isBlockedByMe || selectedConversation?.isBlockedByPeer
  );
  const callsLockedForPending =
    selectedConversation?.type === "direct" &&
    selectedConversation.requestStatus !== "accepted";

  const activeTypingNames = Object.values(typingUsers).map((t) => t.name);

  return (
    <div className="flex h-[calc(100dvh-10.5rem)] min-h-[500px] w-full overflow-hidden rounded-3xl border border-outline-variant/50 bg-stitch-surface shadow-sm md:h-[calc(100dvh-4.5rem)]">
      {/* LEFT SIDEBAR: CHATS / REQUESTS / GROUPS / CALLS */}
      <aside
        className={`flex w-full shrink-0 flex-col border-r border-outline-variant/40 bg-surface-container-low md:w-80 lg:w-96 ${
          mobileShowThread ? "hidden md:flex" : "flex"
        }`}
      >
        {/* Top Toolbar */}
        <div className="border-b border-outline-variant/40 p-4">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2.5 min-w-0">
              <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-2xl border border-sky-400/25 bg-[#1b2940] text-sky-300 shadow-inner">
                <Sparkles className="h-5 w-5" />
              </div>
              <div className="min-w-0">
                <h1 className="truncate text-base font-bold text-on-surface">
                  Messages & Meet
                </h1>
                <p className="truncate text-[11px] text-on-surface-variant">
                  Chats, requests, HD calls & screen share
                </p>
              </div>
            </div>

            <div className="flex shrink-0 items-center gap-1">
              <button
                type="button"
                onClick={() => {
                  setGeneratedMeetUrl(null);
                  setMeetTitleInput("");
                  setMeetLockInput(false);
                  setMeetModalOpen(true);
                }}
                className="flex h-9 items-center gap-1 rounded-xl bg-stitch-primary px-2.5 text-xs font-semibold text-on-primary transition hover:opacity-90"
                title="Start or schedule Instant Meet"
              >
                <Video className="h-3.5 w-3.5" />
                <span className="hidden sm:inline">Meet</span>
              </button>

              <button
                type="button"
                onClick={() => {
                  setUserSearch("");
                  setDmModalOpen(true);
                }}
                className="flex h-9 w-9 items-center justify-center rounded-xl border border-outline-variant/60 bg-surface-container text-on-surface transition hover:bg-surface-container-high"
                title="New Direct Chat / Request"
              >
                <MessageSquarePlus className="h-4 w-4" />
              </button>

              <button
                type="button"
                onClick={() => {
                  setUserSearch("");
                  setSelectedMemberIds([]);
                  setNewGroupName("");
                  setNewGroupDesc("");
                  setGroupModalOpen(true);
                }}
                className="flex h-9 w-9 items-center justify-center rounded-xl border border-outline-variant/60 bg-surface-container text-on-surface transition hover:bg-surface-container-high"
                title="New Group Chat"
              >
                <Users className="h-4 w-4" />
              </button>

              <button
                type="button"
                onClick={() => {
                  void loadBlockedUsers();
                  setSettingsModalOpen(true);
                }}
                className="flex h-9 w-9 items-center justify-center rounded-xl border border-outline-variant/60 bg-surface-container text-on-surface transition hover:bg-surface-container-high"
                title="Ringtone & Privacy Settings"
              >
                <SlidersHorizontal className="h-4 w-4" />
              </button>
            </div>
          </div>

          {/* Search input */}
          <div className="relative mt-3">
            <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-on-surface-variant" />
            <input
              type="search"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Search people, groups, messages..."
              className="w-full rounded-xl border border-outline-variant/60 bg-surface-container py-2 pl-9 pr-3 text-xs text-on-surface placeholder:text-on-surface-variant focus:border-stitch-primary focus:outline-none"
            />
          </div>

          {/* 4 Filter Tabs */}
          <div className="mt-3 grid grid-cols-4 gap-1 rounded-xl bg-surface-container p-1">
            {(
              [
                { id: "all", label: "Chats" },
                { id: "requests", label: "Requests", badge: pendingRequestCount },
                { id: "groups", label: "Groups" },
                { id: "calls", label: "Calls" },
              ] as Array<{ id: typeof leftTab; label: string; badge?: number }>
            ).map((tab) => (
              <button
                key={tab.id}
                type="button"
                onClick={() => {
                  if (tab.id === "calls") setLoadingCalls(true);
                  setLeftTab(tab.id);
                }}
                className={`relative flex items-center justify-center gap-1 rounded-lg py-1.5 text-[11px] font-semibold transition ${
                  leftTab === tab.id
                    ? "bg-stitch-primary text-on-primary shadow-sm"
                    : "text-on-surface-variant hover:text-on-surface"
                }`}
              >
                <span>{tab.label}</span>
                {tab.badge && tab.badge > 0 ? (
                  <span
                    className={`inline-flex h-4 min-w-[16px] items-center justify-center rounded-full px-1 text-[10px] font-bold ${
                      leftTab === tab.id
                        ? "bg-white/25 text-white"
                        : "bg-amber-500 text-white"
                    }`}
                  >
                    {tab.badge}
                  </span>
                ) : null}
              </button>
            ))}
          </div>
        </div>

        {/* Conversations / Calls List */}
        <div className="flex-1 overflow-y-auto p-2">
          {leftTab === "calls" ? (
            <div className="space-y-3 p-1">
              <form
                onSubmit={handleJoinByCode}
                className="rounded-2xl border border-outline-variant/50 bg-surface-container p-3"
              >
                <label className="mb-1.5 block text-xs font-semibold text-on-surface">
                  Join Meeting by Code or Link
                </label>
                <div className="flex items-center gap-2">
                  <input
                    type="text"
                    value={joinCodeInput}
                    onChange={(e) => setJoinCodeInput(e.target.value)}
                    placeholder="e.g. mgo-a1b2-c3d4"
                    className="min-w-0 flex-1 rounded-xl border border-outline-variant/60 bg-stitch-surface px-3 py-1.5 text-xs text-on-surface placeholder:text-on-surface-variant focus:border-stitch-primary focus:outline-none"
                  />
                  <button
                    type="submit"
                    disabled={!joinCodeInput.trim()}
                    className="rounded-xl bg-stitch-primary px-3 py-1.5 text-xs font-semibold text-on-primary disabled:opacity-50"
                  >
                    Join
                  </button>
                </div>
              </form>

              {loadingCalls ? (
                <div className="flex items-center justify-center py-8 text-on-surface-variant">
                  <Loader2 className="h-5 w-5 animate-spin" />
                </div>
              ) : callHistory.length === 0 ? (
                <p className="py-8 text-center text-xs text-on-surface-variant">
                  No recent calls or meetings yet.
                </p>
              ) : (
                <div className="space-y-1.5">
                  {callHistory.map((item) => {
                    const isMissed =
                      item.status === "missed" || item.status === "declined";
                    return (
                      <div
                        key={item.id}
                        className="flex items-center justify-between gap-2 rounded-2xl border border-outline-variant/40 bg-surface-container px-3 py-2.5"
                      >
                        <div className="flex min-w-0 items-center gap-2.5">
                          <div
                            className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-xl ${
                              isMissed
                                ? "bg-error-container text-on-error-container"
                                : "bg-stitch-primary/15 text-stitch-primary"
                            }`}
                          >
                            {isMissed ? (
                              <PhoneMissed className="h-4 w-4" />
                            ) : item.mode === "video" ? (
                              <Video className="h-4 w-4" />
                            ) : (
                              <PhoneIncoming className="h-4 w-4" />
                            )}
                          </div>
                          <div className="min-w-0">
                            <p className="truncate text-xs font-semibold text-on-surface">
                              {item.title}
                            </p>
                            <p
                              suppressHydrationWarning
                              className="text-[11px] text-on-surface-variant"
                            >
                              {item.status === "active"
                                ? "Live now"
                                : item.durationSeconds > 0
                                  ? `${formatCompactDuration(item.durationSeconds)} · ${formatDayLabel(item.startedAt)}`
                                  : `${item.status} · ${formatDayLabel(item.startedAt)}`}
                            </p>
                          </div>
                        </div>

                        {item.status === "active" || item.status === "ringing" ? (
                          <button
                            type="button"
                            onClick={() => void joinCallRoomById(item.id)}
                            className="rounded-xl bg-emerald-600 px-2.5 py-1.5 text-xs font-semibold text-white hover:bg-emerald-500"
                          >
                            Join
                          </button>
                        ) : item.conversationId ? (
                          <button
                            type="button"
                            onClick={() =>
                              void startConversationCall(item.conversationId!, item.mode)
                            }
                            className="rounded-xl border border-outline-variant/60 bg-stitch-surface p-2 text-on-surface hover:bg-surface-container-high"
                            title="Call again"
                          >
                            <PhoneCall className="h-3.5 w-3.5" />
                          </button>
                        ) : (
                          <button
                            type="button"
                            onClick={() => void joinCallRoomById(item.roomCode)}
                            className="rounded-xl border border-outline-variant/60 bg-stitch-surface px-2.5 py-1.5 text-[11px] font-medium text-on-surface hover:bg-surface-container-high"
                          >
                            Reopen
                          </button>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          ) : filteredConversations.length === 0 ? (
            <div className="flex flex-col items-center justify-center px-4 py-12 text-center">
              <MessageSquare className="mb-2 h-8 w-8 text-on-surface-variant/60" />
              <p className="text-sm font-medium text-on-surface">
                {leftTab === "requests" ? "No pending requests" : "No conversations found"}
              </p>
              <p className="mt-1 text-xs text-on-surface-variant">
                {leftTab === "requests"
                  ? "New direct message requests from people outside your active chats appear here."
                  : "Send a chat request, create a group, or start an Instant Meet."}
              </p>
            </div>
          ) : (
            <div className="space-y-1">
              {filteredConversations.map((conv) => {
                const isSelected = conv.id === selectedId;
                const myEntry = conv.participants.find(
                  (p) => p.userId === currentUser.id
                );
                const peer =
                  conv.type === "direct"
                    ? conv.participants.find((p) => p.userId !== currentUser.id)
                    : undefined;
                const online =
                  peer && !conv.isBlockedByMe && !conv.isBlockedByPeer
                    ? isUserOnline(peer.userId, peer.online)
                    : false;

                return (
                  <button
                    key={conv.id}
                    type="button"
                    onClick={() => {
                      setSelectedId(conv.id);
                      setMobileShowThread(true);
                    }}
                    className={`flex w-full items-center gap-3 rounded-2xl px-3 py-2.5 text-left transition ${
                      isSelected
                        ? "bg-primary-container/60 text-on-surface"
                        : "text-on-surface hover:bg-surface-container"
                    }`}
                  >
                    <CommAvatar
                      name={conv.name}
                      userId={peer?.userId || conv.id}
                      avatarUrl={peer?.avatarUrl}
                      isGroup={conv.type === "group"}
                      online={online}
                      size="md"
                    />

                    <div className="min-w-0 flex-1">
                      <div className="flex items-center justify-between gap-2">
                        <span className="truncate text-sm font-semibold text-on-surface">
                          {conv.name}
                        </span>
                        <span
                          suppressHydrationWarning
                          className="shrink-0 text-[11px] text-on-surface-variant"
                        >
                          {formatMessageTime(conv.lastMessageAt)}
                        </span>
                      </div>

                      <div className="mt-0.5 flex items-center justify-between gap-2">
                        <p className="truncate text-xs text-on-surface-variant">
                          {conv.isBlockedByMe ? (
                            <span className="font-medium text-error">Blocked</span>
                          ) : conv.activeCall ? (
                            <span className="font-semibold text-emerald-500">
                              Live call ({conv.activeCall.participants.length})
                            </span>
                          ) : conv.requestStatus === "pending" ? (
                            <span className="font-medium text-amber-500">
                              {conv.requestedBy === currentUser.id
                                ? "Request sent · awaiting reply"
                                : "Incoming message request"}
                            </span>
                          ) : conv.lastMessage ? (
                            <>
                              {conv.type === "group" && conv.lastMessage.senderName
                                ? `${conv.lastMessage.senderName.split(" ")[0]}: `
                                : ""}
                              {conv.lastMessage.text}
                            </>
                          ) : (
                            "No messages yet"
                          )}
                        </p>

                        <div className="flex shrink-0 items-center gap-1">
                          {myEntry?.pinned && (
                            <Pin className="h-3 w-3 text-on-surface-variant" />
                          )}
                          {myEntry?.muted && (
                            <BellOff className="h-3 w-3 text-on-surface-variant" />
                          )}
                          {conv.unreadCount > 0 && (
                            <span className="inline-flex h-5 min-w-[20px] items-center justify-center rounded-full bg-stitch-primary px-1.5 text-[11px] font-bold text-on-primary">
                              {conv.unreadCount}
                            </span>
                          )}
                        </div>
                      </div>
                    </div>
                  </button>
                );
              })}
            </div>
          )}
        </div>
      </aside>

      {/* RIGHT THREAD PANE */}
      <section
        className={`flex min-w-0 flex-1 flex-col bg-stitch-surface ${
          mobileShowThread ? "flex" : "hidden md:flex"
        }`}
      >
        {!selectedConversation ? (
          <div className="flex flex-1 flex-col items-center justify-center p-6 text-center">
            <div className="mb-4 flex h-16 w-16 items-center justify-center rounded-3xl border border-sky-400/25 bg-[#1b2940] text-sky-300 shadow-lg">
              <Sparkles className="h-8 w-8" />
            </div>
            <h2 className="text-xl font-bold text-on-surface">Manageo Messages & Meet</h2>
            <p className="mt-2 max-w-md text-sm text-on-surface-variant">
              Send verified chat requests, paste screenshots directly, launch P2P audio/video calls, and share secure Meet links.
            </p>
            <div className="mt-6 flex flex-wrap items-center justify-center gap-3">
              <button
                type="button"
                onClick={() => {
                  setUserSearch("");
                  setDmModalOpen(true);
                }}
                className="inline-flex items-center gap-2 rounded-2xl bg-stitch-primary px-4 py-2.5 text-sm font-semibold text-on-primary transition hover:opacity-90"
              >
                <MessageSquarePlus className="h-4 w-4" />
                <span>Send Chat Request</span>
              </button>
              <button
                type="button"
                onClick={() => {
                  setUserSearch("");
                  setSelectedMemberIds([]);
                  setGroupModalOpen(true);
                }}
                className="inline-flex items-center gap-2 rounded-2xl border border-outline-variant bg-surface-container px-4 py-2.5 text-sm font-semibold text-on-surface transition hover:bg-surface-container-high"
              >
                <Users className="h-4 w-4" />
                <span>Create Group</span>
              </button>
              <button
                type="button"
                onClick={() => {
                  setGeneratedMeetUrl(null);
                  setMeetTitleInput("");
                  setMeetLockInput(false);
                  setMeetModalOpen(true);
                }}
                className="inline-flex items-center gap-2 rounded-2xl border border-outline-variant bg-surface-container px-4 py-2.5 text-sm font-semibold text-on-surface transition hover:bg-surface-container-high"
              >
                <Video className="h-4 w-4 text-stitch-primary" />
                <span>Meet & Link</span>
              </button>
            </div>
          </div>
        ) : (
          <>
            {/* Conversation Header */}
            <header className="flex shrink-0 items-center justify-between gap-3 border-b border-outline-variant/40 bg-surface-container-low/80 px-4 py-3 backdrop-blur-sm">
              <div className="flex min-w-0 items-center gap-3">
                <button
                  type="button"
                  onClick={() => setMobileShowThread(false)}
                  className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl text-on-surface hover:bg-surface-container md:hidden"
                  aria-label="Back to conversations"
                >
                  <ArrowLeft className="h-4 w-4" />
                </button>

                <CommAvatar
                  name={selectedConversation.name}
                  userId={directPeer?.userId || selectedConversation.id}
                  avatarUrl={directPeer?.avatarUrl}
                  isGroup={selectedConversation.type === "group"}
                  online={directPeerOnline}
                  size="md"
                />

                <div className="min-w-0">
                  <h2 className="truncate text-sm font-semibold text-on-surface md:text-base">
                    {selectedConversation.name}
                  </h2>
                  <p className="truncate text-xs text-on-surface-variant">
                    {selectedConversation.isBlockedByMe ? (
                      <span className="text-error">Blocked by you</span>
                    ) : selectedConversation.isBlockedByPeer ? (
                      <span className="text-error">Messaging unavailable</span>
                    ) : activeTypingNames.length > 0 ? (
                      <span className="font-medium text-stitch-primary">
                        {activeTypingNames.join(", ")} typing…
                      </span>
                    ) : isDirectPending ? (
                      <span className="text-amber-500">Message Request</span>
                    ) : selectedConversation.type === "group" ? (
                      `${selectedConversation.participants.length} members`
                    ) : directPeerOnline ? (
                      <span className="text-emerald-500">Online</span>
                    ) : (
                      "Offline"
                    )}
                  </p>
                </div>
              </div>

              <div className="flex shrink-0 items-center gap-1.5">
                <button
                  type="button"
                  onClick={() =>
                    void startConversationCall(selectedConversation.id, "audio")
                  }
                  disabled={Boolean(activeCall) || callsLockedForPending || isBlocked}
                  className="flex h-9 w-9 items-center justify-center rounded-xl border border-outline-variant/60 bg-surface-container text-on-surface transition hover:bg-surface-container-high disabled:opacity-40"
                  title={
                    callsLockedForPending
                      ? "Accept message request first to enable calling"
                      : "Start Audio Call"
                  }
                >
                  <Phone className="h-4 w-4" />
                </button>

                <button
                  type="button"
                  onClick={() =>
                    void startConversationCall(selectedConversation.id, "video")
                  }
                  disabled={Boolean(activeCall) || callsLockedForPending || isBlocked}
                  className="flex h-9 items-center gap-1.5 rounded-xl bg-stitch-primary px-3 text-xs font-semibold text-on-primary transition hover:opacity-90 disabled:opacity-40"
                  title={
                    callsLockedForPending
                      ? "Accept message request first to enable calling"
                      : "Start Video Call"
                  }
                >
                  <Video className="h-4 w-4" />
                  <span className="hidden sm:inline">Call</span>
                </button>

                {selectedConversation.type === "direct" && directPeer && (
                  <button
                    type="button"
                    onClick={() =>
                      void handleBlockOrUnblockPeer(
                        directPeer.userId,
                        !selectedConversation.isBlockedByMe
                      )
                    }
                    className={`flex h-9 w-9 items-center justify-center rounded-xl border transition ${
                      selectedConversation.isBlockedByMe
                        ? "border-emerald-500/50 bg-emerald-500/15 text-emerald-500"
                        : "border-outline-variant/60 bg-surface-container text-on-surface hover:bg-error-container hover:text-on-error-container"
                    }`}
                    title={
                      selectedConversation.isBlockedByMe ? "Unblock user" : "Block user"
                    }
                  >
                    {selectedConversation.isBlockedByMe ? (
                      <ShieldOff className="h-4 w-4" />
                    ) : (
                      <Ban className="h-4 w-4" />
                    )}
                  </button>
                )}

                <button
                  type="button"
                  onClick={() =>
                    void handleTogglePinOrMute(selectedConversation, {
                      pinned: !myParticipant?.pinned,
                    })
                  }
                  className="hidden h-9 w-9 items-center justify-center rounded-xl border border-outline-variant/60 bg-surface-container text-on-surface transition hover:bg-surface-container-high sm:flex"
                  title={myParticipant?.pinned ? "Unpin chat" : "Pin chat"}
                >
                  {myParticipant?.pinned ? (
                    <PinOff className="h-4 w-4" />
                  ) : (
                    <Pin className="h-4 w-4" />
                  )}
                </button>

                <button
                  type="button"
                  onClick={() =>
                    void handleTogglePinOrMute(selectedConversation, {
                      muted: !myParticipant?.muted,
                    })
                  }
                  className="hidden h-9 w-9 items-center justify-center rounded-xl border border-outline-variant/60 bg-surface-container text-on-surface transition hover:bg-surface-container-high sm:flex"
                  title={myParticipant?.muted ? "Unmute notifications" : "Mute notifications"}
                >
                  {myParticipant?.muted ? (
                    <BellOff className="h-4 w-4" />
                  ) : (
                    <Bell className="h-4 w-4" />
                  )}
                </button>

                {selectedConversation.type === "group" && (
                  <button
                    type="button"
                    onClick={() => {
                      setEditGroupName(selectedConversation.name);
                      setUserSearch("");
                      setGroupInfoOpen(true);
                    }}
                    className="flex h-9 w-9 items-center justify-center rounded-xl border border-outline-variant/60 bg-surface-container text-on-surface transition hover:bg-surface-container-high"
                    title="Group info & members"
                  >
                    <Info className="h-4 w-4" />
                  </button>
                )}
              </div>
            </header>

            {/* Incoming Request Banner */}
            {isIncomingRequest && !isBlocked && (
              <div className="flex flex-wrap items-center justify-between gap-3 border-b border-amber-500/30 bg-amber-500/10 px-4 py-3 text-xs">
                <div>
                  <p className="font-bold text-on-surface">
                    {selectedConversation.name} wants to message you
                  </p>
                  <p className="text-on-surface-variant">
                    Accept to reply freely and enable audio/video calls, or decline/block.
                  </p>
                </div>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() =>
                      void handleRespondToRequest(selectedConversation.id, "accept")
                    }
                    className="inline-flex items-center gap-1 rounded-xl bg-emerald-600 px-3.5 py-1.5 font-semibold text-white hover:bg-emerald-500"
                  >
                    <UserCheck className="h-3.5 w-3.5" />
                    <span>Accept</span>
                  </button>
                  <button
                    type="button"
                    onClick={() =>
                      void handleRespondToRequest(selectedConversation.id, "decline")
                    }
                    className="rounded-xl border border-outline-variant/60 bg-surface-container px-3 py-1.5 font-semibold text-on-surface hover:bg-surface-container-high"
                  >
                    Decline
                  </button>
                  {directPeer && (
                    <button
                      type="button"
                      onClick={() =>
                        void handleBlockOrUnblockPeer(directPeer.userId, true)
                      }
                      className="rounded-xl bg-error px-3 py-1.5 font-semibold text-on-error"
                    >
                      Block
                    </button>
                  )}
                </div>
              </div>
            )}

            {/* Active Ongoing Call Join Banner */}
            {selectedConversation.activeCall &&
              activeCall?.callId !== selectedConversation.activeCall.callId && (
                <div className="flex flex-wrap items-center justify-between gap-2 border-b border-emerald-500/30 bg-emerald-500/15 px-4 py-2 text-xs">
                  <div className="flex items-center gap-2 text-on-surface">
                    <span className="h-2 w-2 animate-pulse rounded-full bg-emerald-500" />
                    <span className="font-semibold">
                      Ongoing {selectedConversation.activeCall.mode} call (
                      {selectedConversation.activeCall.participants.length} joined)
                    </span>
                  </div>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={() => {
                        if (typeof navigator !== "undefined" && navigator.clipboard) {
                          void navigator.clipboard.writeText(
                            `${window.location.origin}/dashboard/messages/meet/${selectedConversation.activeCall!.roomCode}`
                          );
                          setCopiedMeetBanner(true);
                          window.setTimeout(() => setCopiedMeetBanner(false), 1800);
                        }
                      }}
                      className="inline-flex items-center gap-1 rounded-lg border border-outline-variant/60 bg-surface-container px-2.5 py-1 font-medium text-on-surface"
                    >
                      {copiedMeetBanner ? <Check className="h-3 w-3" /> : <Copy className="h-3 w-3" />}
                      <span>{copiedMeetBanner ? "Copied" : "Copy link"}</span>
                    </button>
                    <button
                      type="button"
                      onClick={() =>
                        void joinCallRoomById(selectedConversation.activeCall!.callId)
                      }
                      className="rounded-lg bg-emerald-600 px-3 py-1 font-semibold text-white hover:bg-emerald-500"
                    >
                      Join Call
                    </button>
                  </div>
                </div>
              )}

            {/* Message Thread */}
            <div
              ref={scrollContainerRef}
              className="flex-1 space-y-3 overflow-y-auto px-4 py-4"
            >
              {hasMoreMessages && (
                <div className="flex justify-center">
                  <button
                    type="button"
                    onClick={() => void handleLoadOlderMessages()}
                    disabled={loadingOlder}
                    className="rounded-full border border-outline-variant/60 bg-surface-container px-4 py-1.5 text-xs font-medium text-on-surface transition hover:bg-surface-container-high disabled:opacity-50"
                  >
                    {loadingOlder ? "Loading older messages..." : "Load older messages"}
                  </button>
                </div>
              )}

              {loadingMessages ? (
                <div className="flex flex-1 items-center justify-center py-12 text-on-surface-variant">
                  <Loader2 className="h-6 w-6 animate-spin" />
                </div>
              ) : messages.length === 0 ? (
                <div className="py-16 text-center text-xs text-on-surface-variant">
                  {isDirectPending && !isIncomingRequest
                    ? "Send 1 intro request message to connect with this person."
                    : "Say hello to start this conversation!"}
                </div>
              ) : (
                messages.map((msg, idx) => {
                  const prevMsg = idx > 0 ? messages[idx - 1] : null;
                  const showDay =
                    !prevMsg ||
                    formatDayLabel(prevMsg.createdAt) !== formatDayLabel(msg.createdAt);
                  const isMine = msg.senderId === currentUser.id;
                  const otherParticipantsCount = Math.max(
                    1,
                    selectedConversation.participants.length - 1
                  );
                  const readCountByOthers = msg.readBy.filter(
                    (r) => r.userId !== currentUser.id
                  ).length;

                  const imageAtts = msg.attachments.filter((a) => isImageAsset(a));
                  const fileAtts = msg.attachments.filter((a) => !isImageAsset(a));
                  const isPhotoOnly =
                    !msg.isDeleted &&
                    imageAtts.length > 0 &&
                    fileAtts.length === 0 &&
                    !msg.content &&
                    !msg.replyTo;
                  const msgMeetCode =
                    !msg.isDeleted && msg.content ? extractMeetRoomCode(msg.content) : null;
                  const menuVisible = activeBubbleMenuId === msg.id;

                  return (
                    <React.Fragment key={msg.id}>
                      {showDay && (
                        <div className="my-2 flex justify-center">
                          <span
                            suppressHydrationWarning
                            className="rounded-full bg-surface-container px-3 py-1 text-[11px] font-medium text-on-surface-variant"
                          >
                            {formatDayLabel(msg.createdAt)}
                          </span>
                        </div>
                      )}

                      {msg.type === "system" ? (
                        <div className="flex justify-center">
                          <span className="rounded-full bg-surface-container-low px-3 py-1 text-[11px] text-on-surface-variant">
                            {msg.content}
                          </span>
                        </div>
                      ) : msg.type === "call" && msg.callMetadata ? (
                        <div className="flex justify-center">
                          <div className="flex items-center gap-3 rounded-2xl border border-outline-variant/50 bg-surface-container px-4 py-2.5 text-xs">
                            <div className="flex h-9 w-9 items-center justify-center rounded-xl border border-sky-400/20 bg-[#1b2940] text-sky-300">
                              {msg.callMetadata.mode === "video" ? (
                                <Video className="h-4 w-4" />
                              ) : (
                                <Phone className="h-4 w-4" />
                              )}
                            </div>
                            <div>
                              <p className="font-semibold text-on-surface">
                                {msg.senderName} ·{" "}
                                {msg.callMetadata.mode === "video"
                                  ? "Video Call"
                                  : "Audio Call"}
                              </p>
                              <p className="text-[11px] text-on-surface-variant">
                                {msg.callMetadata.status === "ended" &&
                                msg.callMetadata.durationSeconds
                                  ? `Ended · ${formatCompactDuration(msg.callMetadata.durationSeconds)}`
                                  : msg.callMetadata.status === "missed"
                                    ? "Missed call"
                                    : msg.callMetadata.status === "declined"
                                      ? "Declined"
                                      : msg.callMetadata.status === "ringing" ||
                                          msg.callMetadata.status === "active"
                                        ? "Active now"
                                        : msg.callMetadata.status}
                              </p>
                            </div>
                            {(msg.callMetadata.status === "ringing" ||
                              msg.callMetadata.status === "active") && (
                              <button
                                type="button"
                                onClick={() =>
                                  void joinCallRoomById(msg.callMetadata!.callId)
                                }
                                className="rounded-xl bg-emerald-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-emerald-500"
                              >
                                Join
                              </button>
                            )}
                          </div>
                        </div>
                      ) : (
                        <div
                          className={`group flex flex-col ${
                            isMine ? "items-end" : "items-start"
                          }`}
                        >
                          {selectedConversation.type === "group" && !isMine && (
                            <div className="mb-1 ml-1 flex items-center gap-1.5">
                              <CommAvatar
                                name={msg.senderName}
                                userId={msg.senderId}
                                avatarUrl={msg.senderAvatarUrl}
                                size="xs"
                              />
                              <span className="text-[11px] font-medium text-on-surface-variant">
                                {msg.senderName}
                              </span>
                            </div>
                          )}

                          <div
                            onClick={() =>
                              setActiveBubbleMenuId((cur) =>
                                cur === msg.id ? null : msg.id
                              )
                            }
                            className={`relative max-w-[85%] shadow-sm sm:max-w-[70%] ${
                              isPhotoOnly
                                ? "overflow-hidden rounded-2xl p-1 bg-surface-container"
                                : isMine
                                  ? "rounded-2xl rounded-br-md bg-stitch-primary px-3.5 py-2.5 text-on-primary"
                                  : "rounded-2xl rounded-bl-md border border-outline-variant/40 bg-surface-container px-3.5 py-2.5 text-on-surface"
                            }`}
                          >
                            {msg.replyTo && (
                              <div
                                className={`mb-2 rounded-xl border-l-2 px-2.5 py-1.5 text-[11px] ${
                                  isMine
                                    ? "border-on-primary/70 bg-black/15 text-on-primary/90"
                                    : "border-stitch-primary bg-surface-container-high text-on-surface-variant"
                                }`}
                              >
                                <p className="font-semibold">{msg.replyTo.senderName}</p>
                                <p className="truncate">{msg.replyTo.preview}</p>
                              </div>
                            )}

                            {msg.isDeleted ? (
                              <p className="text-xs italic opacity-75">
                                This message was deleted
                              </p>
                            ) : (
                              <>
                                {/* WhatsApp / Messenger Style Large Photo Gallery */}
                                {imageAtts.length > 0 && (
                                  <div
                                    className={`${msg.content || fileAtts.length > 0 ? "mb-2" : ""} ${
                                      imageAtts.length > 1
                                        ? "grid grid-cols-2 gap-1.5 w-[min(72vw,320px)]"
                                        : "w-[min(72vw,300px)]"
                                    }`}
                                  >
                                    {imageAtts.map((att, aIdx) => {
                                      const proxyUrl = buildAssetProxyUrl(att.publicId, att.url, {
                                        resourceType: att.resourceType,
                                        filename: att.originalFilename || att.url,
                                      });
                                      const previewGalleryItems: PreviewableFile[] = imageAtts.map((ia) => ({
                                        title: ia.originalFilename || "Photo",
                                        url: buildAssetProxyUrl(ia.publicId, ia.url, {
                                          resourceType: ia.resourceType,
                                          filename: ia.originalFilename || ia.url,
                                        }),
                                        fallbackUrl: ia.url,
                                        originalFilename: ia.originalFilename,
                                        resourceType: ia.resourceType,
                                      }));
                                      return (
                                        <button
                                          key={`${att.publicId}-${aIdx}`}
                                          type="button"
                                          onClick={(ev) => {
                                            ev.stopPropagation();
                                            setPreviewGallery(previewGalleryItems);
                                            setPreviewFile(previewGalleryItems[aIdx]);
                                          }}
                                          className="group/img relative block w-full overflow-hidden rounded-xl bg-black/15 focus:outline-none"
                                        >
                                          {/* eslint-disable-next-line @next/next/no-img-element */}
                                          <img
                                            src={proxyUrl}
                                            alt={att.originalFilename || "Photo attachment"}
                                            className={`w-full object-cover transition-transform duration-200 group-hover/img:scale-[1.03] ${
                                              imageAtts.length > 1
                                                ? "h-32 sm:h-36"
                                                : "max-h-[320px] min-h-[140px]"
                                            }`}
                                          />
                                        </button>
                                      );
                                    })}
                                  </div>
                                )}

                                {/* Non-image Document Cards */}
                                {fileAtts.length > 0 && (
                                  <div className="mb-2 space-y-1.5">
                                    {fileAtts.map((att, aIdx) => {
                                      const proxyUrl = buildAssetProxyUrl(att.publicId, att.url, {
                                        resourceType: att.resourceType,
                                        filename: att.originalFilename || att.url,
                                      });
                                      return (
                                        <button
                                          key={`${att.publicId}-${aIdx}`}
                                          type="button"
                                          onClick={(ev) => {
                                            ev.stopPropagation();
                                            setPreviewGallery(undefined);
                                            setPreviewFile({
                                              title: att.originalFilename || "Attachment",
                                              url: proxyUrl,
                                              fallbackUrl: att.url,
                                              originalFilename: att.originalFilename,
                                              resourceType: att.resourceType,
                                            });
                                          }}
                                          className={`flex w-full items-center gap-2.5 rounded-xl p-2.5 text-left text-xs transition ${
                                            isMine
                                              ? "bg-black/15 text-on-primary hover:bg-black/25"
                                              : "bg-surface-container-high text-on-surface hover:bg-surface-container-highest"
                                          }`}
                                        >
                                          <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-white/15">
                                            <FileText className="h-4 w-4" />
                                          </div>
                                          <span className="truncate font-medium">
                                            {att.originalFilename || "Open file"}
                                          </span>
                                        </button>
                                      );
                                    })}
                                  </div>
                                )}

                                {msg.content && (
                                  <p className="whitespace-pre-wrap break-words text-sm leading-relaxed">
                                    {msg.content}
                                  </p>
                                )}

                                {/* Rich Interactive Meet Join Card when link is shared */}
                                {msgMeetCode && (
                                  <div
                                    onClick={(ev) => ev.stopPropagation()}
                                    className="mt-2 flex items-center justify-between gap-2 rounded-xl border border-outline-variant/40 bg-surface-container-high/90 px-3 py-2 text-xs text-on-surface"
                                  >
                                    <div className="flex min-w-0 items-center gap-2">
                                      <Video className="h-4 w-4 shrink-0 text-stitch-primary" />
                                      <span className="truncate font-mono text-[11px]">
                                        {msgMeetCode}
                                      </span>
                                    </div>
                                    <button
                                      type="button"
                                      onClick={() => void joinCallRoomById(msgMeetCode)}
                                      className="shrink-0 rounded-lg bg-emerald-600 px-2.5 py-1 text-[11px] font-semibold text-white hover:bg-emerald-500"
                                    >
                                      Join Meet
                                    </button>
                                  </div>
                                )}
                              </>
                            )}

                            {/* Timestamp & Read Receipt Overlay for photo-only vs standard bubble */}
                            <div
                              className={
                                isPhotoOnly
                                  ? "absolute bottom-2.5 right-2.5 flex items-center gap-1 rounded-full bg-black/65 px-2 py-0.5 text-[10px] text-white backdrop-blur-sm"
                                  : `mt-1 flex items-center justify-end gap-1.5 text-[10px] ${
                                      isMine ? "text-on-primary/75" : "text-on-surface-variant"
                                    }`
                              }
                            >
                              {msg.editedAt && !msg.isDeleted && <span>edited</span>}
                              <span suppressHydrationWarning>{formatMessageTime(msg.createdAt)}</span>
                              {isMine && !msg.isDeleted && (
                                readCountByOthers >= otherParticipantsCount ? (
                                  <CheckCheck className="h-3.5 w-3.5" />
                                ) : readCountByOthers > 0 ? (
                                  <CheckCheck className="h-3.5 w-3.5 opacity-75" />
                                ) : (
                                  <Check className="h-3.5 w-3.5 opacity-75" />
                                )
                              )}
                            </div>

                            {/* Hover / Tap Actions Menu */}
                            {!msg.isDeleted && (
                              <div
                                onClick={(ev) => ev.stopPropagation()}
                                className={`absolute top-1/2 z-10 -translate-y-1/2 items-center gap-0.5 rounded-xl border border-outline-variant/60 bg-surface-container-high p-0.5 text-on-surface shadow-md ${
                                  menuVisible ? "flex" : "hidden group-hover:flex"
                                } ${
                                  isMine ? "-left-2 -translate-x-full" : "-right-2 translate-x-full"
                                }`}
                              >
                                <button
                                  type="button"
                                  onClick={() => {
                                    setReplyTarget(msg);
                                    setActiveBubbleMenuId(null);
                                  }}
                                  className="rounded-lg p-1.5 hover:bg-surface-container-highest"
                                  title="Reply"
                                >
                                  <Reply className="h-3.5 w-3.5" />
                                </button>
                                <button
                                  type="button"
                                  onClick={() =>
                                    setOpenReactionMsgId((cur) =>
                                      cur === msg.id ? null : msg.id
                                    )
                                  }
                                  className="rounded-lg p-1.5 hover:bg-surface-container-highest"
                                  title="React"
                                >
                                  <SmilePlus className="h-3.5 w-3.5" />
                                </button>
                                {isMine && msg.type !== "call" && msg.content && (
                                  <button
                                    type="button"
                                    onClick={() => {
                                      setEditingMessage(msg);
                                      setDraft(msg.content);
                                      setReplyTarget(null);
                                      setActiveBubbleMenuId(null);
                                    }}
                                    className="rounded-lg p-1.5 hover:bg-surface-container-highest"
                                    title="Edit"
                                  >
                                    <Edit3 className="h-3.5 w-3.5" />
                                  </button>
                                )}
                                <button
                                  type="button"
                                  onClick={() => {
                                    setDeleteDialogMsg(msg);
                                    setActiveBubbleMenuId(null);
                                  }}
                                  className="rounded-lg p-1.5 text-error hover:bg-surface-container-highest"
                                  title="Delete message (Me / Everyone)"
                                >
                                  <Trash2 className="h-3.5 w-3.5" />
                                </button>
                              </div>
                            )}
                          </div>

                          {/* Reaction Picker Popup */}
                          {openReactionMsgId === msg.id && (
                            <div className="mt-1 flex items-center gap-1 rounded-full border border-outline-variant/60 bg-surface-container-high px-2.5 py-1 shadow-lg">
                              {QUICK_REACTIONS.map((emoji) => (
                                <button
                                  key={emoji}
                                  type="button"
                                  onClick={() => void handleToggleReaction(msg.id, emoji)}
                                  className="rounded-full p-1 text-base transition hover:scale-125"
                                >
                                  {emoji}
                                </button>
                              ))}
                            </div>
                          )}

                          {/* Existing Reactions Bar */}
                          {msg.reactions.length > 0 && !msg.isDeleted && (
                            <div className="mt-1 flex flex-wrap gap-1">
                              {msg.reactions.map((r) => {
                                const reactedByMe = r.userIds.includes(currentUser.id);
                                return (
                                  <button
                                    key={r.emoji}
                                    type="button"
                                    onClick={() => void handleToggleReaction(msg.id, r.emoji)}
                                    className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] transition ${
                                      reactedByMe
                                        ? "border-stitch-primary bg-primary-container/60 text-on-primary-container"
                                        : "border-outline-variant/50 bg-surface-container text-on-surface"
                                    }`}
                                  >
                                    <span>{r.emoji}</span>
                                    <span>{r.userIds.length}</span>
                                  </button>
                                );
                              })}
                            </div>
                          )}
                        </div>
                      )}
                    </React.Fragment>
                  );
                })
              )}
              <div ref={threadEndRef} />
            </div>

            {actionError && (
              <div className="flex items-center justify-between gap-2 border-t border-error/30 bg-error-container px-4 py-2 text-xs text-on-error-container">
                <span>{actionError}</span>
                <button
                  type="button"
                  onClick={() => setActionError(null)}
                  className="rounded p-0.5 hover:bg-black/10"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              </div>
            )}

            {/* Reply / Edit Strip */}
            {(replyTarget || editingMessage) && (
              <div className="flex items-center justify-between gap-2 border-t border-outline-variant/40 bg-surface-container px-4 py-2 text-xs">
                <div className="min-w-0">
                  <p className="font-semibold text-stitch-primary">
                    {editingMessage
                      ? "Editing message"
                      : `Replying to ${replyTarget?.senderName}`}
                  </p>
                  <p className="truncate text-on-surface-variant">
                    {editingMessage?.content || replyTarget?.content || "Attachment"}
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => {
                    setReplyTarget(null);
                    setEditingMessage(null);
                    if (editingMessage) setDraft("");
                  }}
                  className="rounded-lg p-1 text-on-surface-variant hover:bg-surface-container-high"
                  aria-label="Cancel reply or edit"
                >
                  <X className="h-4 w-4" />
                </button>
              </div>
            )}

            {/* Attachment Upload Tray */}
            {showAttachmentBox && (
              <div className="border-t border-outline-variant/40 bg-surface-container-low px-4 py-3">
                <div className="mb-2 flex items-center justify-between">
                  <span className="text-xs font-semibold text-on-surface">
                    Attach photos or documents (or paste screenshot with Ctrl+V)
                  </span>
                  <button
                    type="button"
                    onClick={() => {
                      setShowAttachmentBox(false);
                      setAttachments([]);
                    }}
                    className="text-xs text-on-surface-variant hover:text-on-surface"
                  >
                    Hide
                  </button>
                </div>
                <AttachmentUpload
                  attachments={attachments}
                  onChange={setAttachments}
                  multiple={true}
                  folder="manageo/chat"
                />
              </div>
            )}

            {/* Pasted / Queued Photos Strip */}
            {!showAttachmentBox && attachments.length > 0 && (
              <div className="flex flex-wrap items-center gap-2 border-t border-outline-variant/40 bg-surface-container-low px-4 py-2">
                {attachments.map((att, idx) => (
                  <div
                    key={`${att.publicId}-${idx}`}
                    className="relative flex items-center gap-2 rounded-xl border border-outline-variant/60 bg-surface-container px-2.5 py-1.5 text-xs"
                  >
                    <span className="max-w-[140px] truncate font-medium">
                      {att.originalFilename || "Photo"}
                    </span>
                    <button
                      type="button"
                      onClick={() =>
                        setAttachments((prev) => prev.filter((_, i) => i !== idx))
                      }
                      className="rounded-full p-0.5 text-on-surface-variant hover:bg-surface-container-highest"
                    >
                      <X className="h-3 w-3" />
                    </button>
                  </div>
                ))}
              </div>
            )}

            {/* Composer or Blocked/Request Gate */}
            {isBlocked ? (
              <div className="flex items-center justify-between gap-3 border-t border-outline-variant/40 bg-surface-container-low px-4 py-3 text-xs text-on-surface-variant">
                <span>
                  {selectedConversation.isBlockedByMe
                    ? `You blocked ${selectedConversation.name}. Unblock to send messages or call.`
                    : `You cannot reply to this conversation right now.`}
                </span>
                {selectedConversation.isBlockedByMe && directPeer && (
                  <button
                    type="button"
                    onClick={() =>
                      void handleBlockOrUnblockPeer(directPeer.userId, false)
                    }
                    className="shrink-0 rounded-xl bg-stitch-primary px-3 py-1.5 font-semibold text-on-primary"
                  >
                    Unblock
                  </button>
                )}
              </div>
            ) : isIncomingRequest ? (
              <div className="border-t border-outline-variant/40 bg-surface-container-low px-4 py-3 text-center text-xs text-on-surface-variant">
                Accept the message request above to send a reply or start a call.
              </div>
            ) : isOutgoingLimitReached ? (
              <div className="border-t border-outline-variant/40 bg-surface-container-low px-4 py-3 text-center text-xs text-amber-500">
                Request message sent. You can send more messages and call once {selectedConversation.name} accepts.
              </div>
            ) : (
              <form
                onSubmit={handleSubmitComposer}
                className="flex shrink-0 items-end gap-2 border-t border-outline-variant/40 bg-surface-container-low p-3"
              >
                {!editingMessage && (
                  <button
                    type="button"
                    onClick={() => setShowAttachmentBox((v) => !v)}
                    className={`flex h-10 w-10 shrink-0 items-center justify-center rounded-2xl border transition ${
                      showAttachmentBox || attachments.length > 0
                        ? "border-stitch-primary bg-primary-container/50 text-stitch-primary"
                        : "border-outline-variant/60 bg-surface-container text-on-surface-variant hover:text-on-surface"
                    }`}
                    title="Attach photos or files"
                  >
                    {pastingImage ? (
                      <Loader2 className="h-4 w-4 animate-spin" />
                    ) : (
                      <Paperclip className="h-4 w-4" />
                    )}
                  </button>
                )}

                <textarea
                  rows={1}
                  value={draft}
                  onChange={(e) => {
                    setDraft(e.target.value);
                    if (e.target.value.trim()) emitTypingStatus(true);
                  }}
                  onPaste={(e) => void handleComposerPaste(e)}
                  onBlur={() => emitTypingStatus(false)}
                  onKeyDown={(e) => {
                    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                    if (e.key === "Enter" && !e.shiftKey) {
                      e.preventDefault();
                      e.currentTarget.form?.requestSubmit();
                    }
                  }}
                  placeholder={
                    editingMessage
                      ? "Edit your message..."
                      : isDirectPending
                        ? "Write 1 intro message request… (Enter to send)"
                        : "Write a message or paste an image (Ctrl+V)…"
                  }
                  className="max-h-32 min-h-[40px] flex-1 resize-none rounded-2xl border border-outline-variant/60 bg-surface-container px-3.5 py-2.5 text-sm text-on-surface placeholder:text-on-surface-variant focus:border-stitch-primary focus:outline-none"
                />

                <button
                  type="submit"
                  disabled={sending || pastingImage || (!draft.trim() && attachments.length === 0)}
                  className="flex h-10 w-10 shrink-0 items-center justify-center rounded-2xl bg-stitch-primary text-on-primary transition hover:opacity-90 disabled:opacity-40"
                  aria-label={editingMessage ? "Save message edit" : "Send message"}
                >
                  {sending ? (
                    <Loader2 className="h-4 w-4 animate-spin" />
                  ) : (
                    <Send className="h-4 w-4" />
                  )}
                </button>
              </form>
            )}
          </>
        )}
      </section>

      {/* DIALOG 1: NEW DIRECT CHAT / MESSAGE REQUEST */}
      <dialog
        ref={dmDialogRef}
        aria-label="Send Message Request"
        onCancel={(e) => {
          e.preventDefault();
          setDmModalOpen(false);
        }}
        className="m-auto w-[min(92vw,450px)] rounded-3xl border border-outline-variant/60 bg-surface-container-high p-0 text-on-surface shadow-2xl backdrop:bg-black/60 backdrop:backdrop-blur-sm overscroll-contain"
      >
        <div className="p-5">
          <div className="flex items-center justify-between pb-3">
            <h3 className="text-base font-bold text-on-surface">
              Find People & Send Request
            </h3>
            <button
              type="button"
              onClick={() => setDmModalOpen(false)}
              className="rounded-full p-1.5 text-on-surface-variant hover:bg-surface-container-highest"
              aria-label="Close dialog"
            >
              <X className="h-4 w-4" />
            </button>
          </div>

          <input
            type="search"
            value={userSearch}
            onChange={(e) => setUserSearch(e.target.value)}
            placeholder="Search by name or email..."
            className="w-full rounded-xl border border-outline-variant/60 bg-surface-container px-3 py-2 text-sm text-on-surface placeholder:text-on-surface-variant focus:border-stitch-primary focus:outline-none"
          />

          <div className="mt-3 max-h-72 space-y-1.5 overflow-y-auto">
            {loadingUsers ? (
              <div className="flex justify-center py-8 text-on-surface-variant">
                <Loader2 className="h-5 w-5 animate-spin" />
              </div>
            ) : userDirectory.length === 0 ? (
              <p className="py-6 text-center text-xs text-on-surface-variant">
                No users matched your search.
              </p>
            ) : (
              userDirectory.map((u) => {
                const online = isUserOnline(u.id, u.online);
                const statusBadge =
                  u.connectionStatus === "accepted"
                    ? { label: "Connected", cls: "bg-emerald-500/15 text-emerald-500" }
                    : u.connectionStatus === "pending_sent"
                      ? { label: "Request Sent", cls: "bg-amber-500/15 text-amber-500" }
                      : u.connectionStatus === "pending_received"
                        ? { label: "Respond", cls: "bg-stitch-primary/15 text-stitch-primary" }
                        : u.connectionStatus === "blocked"
                          ? { label: "Blocked", cls: "bg-error-container text-on-error-container" }
                          : { label: "Send Request", cls: "bg-primary-container/60 text-on-primary-container" };

                return (
                  <button
                    key={u.id}
                    type="button"
                    disabled={creatingChat || u.connectionStatus === "blocked"}
                    onClick={() => void handleStartDirectChat(u.id)}
                    className="flex w-full items-center justify-between gap-2 rounded-2xl border border-outline-variant/40 bg-surface-container px-3 py-2.5 text-left transition hover:bg-surface-container-highest disabled:opacity-50"
                  >
                    <div className="flex min-w-0 items-center gap-3">
                      <CommAvatar
                        name={u.name}
                        userId={u.id}
                        avatarUrl={u.avatarUrl}
                        online={online}
                        size="sm"
                      />
                      <div className="min-w-0">
                        <p className="truncate text-sm font-semibold text-on-surface">
                          {u.name}
                        </p>
                        <p className="truncate text-xs text-on-surface-variant">
                          {u.email}
                        </p>
                      </div>
                    </div>
                    <span
                      className={`shrink-0 rounded-full px-2.5 py-0.5 text-[10px] font-semibold ${statusBadge.cls}`}
                    >
                      {statusBadge.label}
                    </span>
                  </button>
                );
              })
            )}
          </div>
        </div>
      </dialog>

      {/* DIALOG 2: NEW GROUP CHAT */}
      <dialog
        ref={groupDialogRef}
        aria-label="Create Group Chat"
        onCancel={(e) => {
          e.preventDefault();
          setGroupModalOpen(false);
        }}
        className="m-auto w-[min(92vw,460px)] rounded-3xl border border-outline-variant/60 bg-surface-container-high p-0 text-on-surface shadow-2xl backdrop:bg-black/60 backdrop:backdrop-blur-sm overscroll-contain"
      >
        <form onSubmit={handleCreateGroup} className="space-y-3 p-5">
          <div className="flex items-center justify-between">
            <h3 className="text-base font-bold text-on-surface">Create Group Chat</h3>
            <button
              type="button"
              onClick={() => setGroupModalOpen(false)}
              className="rounded-full p-1.5 text-on-surface-variant hover:bg-surface-container-highest"
              aria-label="Close dialog"
            >
              <X className="h-4 w-4" />
            </button>
          </div>

          <input
            type="text"
            required
            value={newGroupName}
            onChange={(e) => setNewGroupName(e.target.value)}
            placeholder="Group name (e.g. Product Launch)"
            className="w-full rounded-xl border border-outline-variant/60 bg-surface-container px-3 py-2 text-sm text-on-surface placeholder:text-on-surface-variant focus:border-stitch-primary focus:outline-none"
          />

          <input
            type="text"
            value={newGroupDesc}
            onChange={(e) => setNewGroupDesc(e.target.value)}
            placeholder="Topic or description (optional)"
            className="w-full rounded-xl border border-outline-variant/60 bg-surface-container px-3 py-2 text-xs text-on-surface placeholder:text-on-surface-variant focus:border-stitch-primary focus:outline-none"
          />

          <div>
            <p className="mb-1.5 text-xs font-semibold text-on-surface-variant">
              Select members ({selectedMemberIds.length} selected)
            </p>
            <input
              type="search"
              value={userSearch}
              onChange={(e) => setUserSearch(e.target.value)}
              placeholder="Search people..."
              className="mb-2 w-full rounded-xl border border-outline-variant/60 bg-surface-container px-3 py-1.5 text-xs text-on-surface"
            />
            <div className="max-h-52 space-y-1 overflow-y-auto">
              {userDirectory
                .filter((u) => u.connectionStatus !== "blocked")
                .map((u) => {
                  const checked = selectedMemberIds.includes(u.id);
                  return (
                    <button
                      key={u.id}
                      type="button"
                      onClick={() =>
                        setSelectedMemberIds((prev) =>
                          checked ? prev.filter((id) => id !== u.id) : [...prev, u.id]
                        )
                      }
                      className={`flex w-full items-center justify-between gap-2 rounded-xl px-3 py-2 text-left text-xs transition ${
                        checked
                          ? "bg-primary-container/60 text-on-surface"
                          : "bg-surface-container text-on-surface hover:bg-surface-container-highest"
                      }`}
                    >
                      <div className="flex min-w-0 items-center gap-2">
                        <CommAvatar
                          name={u.name}
                          userId={u.id}
                          avatarUrl={u.avatarUrl}
                          size="xs"
                        />
                        <span className="truncate font-medium">
                          {u.name} ({u.email})
                        </span>
                      </div>
                      {checked && <Check className="h-4 w-4 shrink-0 text-stitch-primary" />}
                    </button>
                  );
                })}
            </div>
          </div>

          <div className="flex justify-end gap-2 pt-2">
            <button
              type="button"
              onClick={() => setGroupModalOpen(false)}
              className="rounded-xl border border-outline-variant/60 px-4 py-2 text-xs font-semibold text-on-surface"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={creatingChat || !newGroupName.trim() || selectedMemberIds.length === 0}
              className="rounded-xl bg-stitch-primary px-4 py-2 text-xs font-semibold text-on-primary disabled:opacity-50"
            >
              {creatingChat ? "Creating..." : "Create Group"}
            </button>
          </div>
        </form>
      </dialog>

      {/* DIALOG 3: GROUP INFO & MANAGE MEMBERS */}
      <dialog
        ref={groupInfoDialogRef}
        aria-label="Group Information"
        onCancel={(e) => {
          e.preventDefault();
          setGroupInfoOpen(false);
        }}
        className="m-auto w-[min(92vw,460px)] rounded-3xl border border-outline-variant/60 bg-surface-container-high p-0 text-on-surface shadow-2xl backdrop:bg-black/60 backdrop:backdrop-blur-sm overscroll-contain"
      >
        {selectedConversation && (
          <div className="space-y-4 p-5">
            <div className="flex items-center justify-between">
              <h3 className="text-base font-bold text-on-surface">Group Settings</h3>
              <button
                type="button"
                onClick={() => setGroupInfoOpen(false)}
                className="rounded-full p-1.5 text-on-surface-variant hover:bg-surface-container-highest"
                aria-label="Close group info"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            {isGroupAdmin && (
              <div className="flex items-center gap-2">
                <input
                  type="text"
                  value={editGroupName}
                  onChange={(e) => setEditGroupName(e.target.value)}
                  className="flex-1 rounded-xl border border-outline-variant/60 bg-surface-container px-3 py-2 text-sm text-on-surface"
                />
                <button
                  type="button"
                  disabled={savingGroup || !editGroupName.trim()}
                  onClick={() => void handleGroupUpdate({ name: editGroupName.trim() })}
                  className="rounded-xl bg-stitch-primary px-3 py-2 text-xs font-semibold text-on-primary disabled:opacity-50"
                >
                  Rename
                </button>
              </div>
            )}

            <div>
              <p className="mb-2 text-xs font-semibold text-on-surface-variant">
                Members ({selectedConversation.participants.length})
              </p>
              <div className="max-h-44 space-y-1.5 overflow-y-auto">
                {selectedConversation.participants.map((p) => (
                  <div
                    key={p.userId}
                    className="flex items-center justify-between rounded-xl bg-surface-container px-3 py-2 text-xs"
                  >
                    <div className="flex min-w-0 items-center gap-2.5">
                      <CommAvatar
                        name={p.name}
                        userId={p.userId}
                        avatarUrl={p.avatarUrl}
                        online={isUserOnline(p.userId, p.online)}
                        size="xs"
                      />
                      <div className="min-w-0">
                        <p className="truncate font-semibold text-on-surface">
                          {p.name} {p.userId === currentUser.id ? "(You)" : ""}
                        </p>
                        <p className="text-[11px] text-on-surface-variant">
                          {p.role} · {isUserOnline(p.userId, p.online) ? "Online" : "Offline"}
                        </p>
                      </div>
                    </div>
                    {isGroupAdmin && p.userId !== currentUser.id && (
                      <button
                        type="button"
                        onClick={() =>
                          void handleGroupUpdate({ removeMemberId: p.userId })
                        }
                        className="rounded-lg p-1.5 text-error hover:bg-surface-container-highest"
                        title="Remove member"
                      >
                        <UserMinus className="h-3.5 w-3.5" />
                      </button>
                    )}
                  </div>
                ))}
              </div>
            </div>

            {isGroupAdmin && (
              <div>
                <p className="mb-1.5 text-xs font-semibold text-on-surface-variant">
                  Add Member
                </p>
                <div className="max-h-32 space-y-1 overflow-y-auto">
                  {userDirectory
                    .filter(
                      (u) =>
                        u.connectionStatus !== "blocked" &&
                        !selectedConversation.participants.some((p) => p.userId === u.id)
                    )
                    .map((u) => (
                      <button
                        key={u.id}
                        type="button"
                        onClick={() =>
                          void handleGroupUpdate({ addMemberIds: [u.id] })
                        }
                        className="flex w-full items-center justify-between rounded-xl bg-surface-container px-3 py-1.5 text-xs hover:bg-surface-container-highest"
                      >
                        <span className="truncate">{u.name}</span>
                        <UserPlus className="h-3.5 w-3.5 text-stitch-primary" />
                      </button>
                    ))}
                </div>
              </div>
            )}

            <div className="flex flex-wrap justify-between gap-2 border-t border-outline-variant/40 pt-3">
              <button
                type="button"
                disabled={savingGroup}
                onClick={() => void handleGroupUpdate({ leaveGroup: true })}
                className="rounded-xl border border-error/50 px-3 py-2 text-xs font-semibold text-error hover:bg-error-container"
              >
                Leave Group
              </button>

              {isGroupAdmin && (
                <button
                  type="button"
                  disabled={savingGroup}
                  onClick={() => void handleDeleteGroup()}
                  className="rounded-xl bg-error px-3 py-2 text-xs font-semibold text-on-error"
                >
                  Delete Group
                </button>
              )}
            </div>
          </div>
        )}
      </dialog>

      {/* DIALOG 4: DELETE MESSAGE (FOR ME VS FOR EVERYONE) */}
      <dialog
        ref={deleteDialogRef}
        aria-label="Delete Message"
        onCancel={(e) => {
          e.preventDefault();
          setDeleteDialogMsg(null);
        }}
        className="m-auto w-[min(90vw,380px)] rounded-3xl border border-outline-variant/60 bg-surface-container-high p-0 text-on-surface shadow-2xl backdrop:bg-black/60 backdrop:backdrop-blur-sm overscroll-contain"
      >
        {deleteDialogMsg && (
          <div className="space-y-4 p-5">
            <div className="flex items-center justify-between">
              <h3 className="text-base font-bold text-on-surface">Delete message?</h3>
              <button
                type="button"
                onClick={() => setDeleteDialogMsg(null)}
                className="rounded-full p-1 text-on-surface-variant hover:bg-surface-container-highest"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <p className="text-xs text-on-surface-variant">
              Choose whether to hide this message only for your account or delete it permanently for everyone.
            </p>
            <div className="flex flex-col gap-2">
              <button
                type="button"
                onClick={() => void handleConfirmDeleteMessage("me")}
                className="w-full rounded-2xl border border-outline-variant/60 bg-surface-container px-4 py-2.5 text-xs font-semibold text-on-surface hover:bg-surface-container-highest"
              >
                Delete for me
              </button>
              {(deleteDialogMsg.senderId === currentUser.id || isGroupAdmin) && (
                <button
                  type="button"
                  onClick={() => void handleConfirmDeleteMessage("everyone")}
                  className="w-full rounded-2xl bg-error px-4 py-2.5 text-xs font-semibold text-on-error hover:opacity-90"
                >
                  Delete for everyone
                </button>
              )}
              <button
                type="button"
                onClick={() => setDeleteDialogMsg(null)}
                className="w-full rounded-2xl py-2 text-xs font-medium text-on-surface-variant hover:text-on-surface"
              >
                Cancel
              </button>
            </div>
          </div>
        )}
      </dialog>

      {/* DIALOG 5: RINGTONE, SOUND & BLOCKED USERS SETTINGS */}
      <dialog
        ref={settingsDialogRef}
        aria-label="Call Ringtone & Privacy Settings"
        onCancel={(e) => {
          e.preventDefault();
          setSettingsModalOpen(false);
        }}
        className="m-auto w-[min(92vw,460px)] rounded-3xl border border-outline-variant/60 bg-surface-container-high p-0 text-on-surface shadow-2xl backdrop:bg-black/60 backdrop:backdrop-blur-sm overscroll-contain"
      >
        <div className="space-y-4 p-5">
          <div className="flex items-center justify-between">
            <h3 className="text-base font-bold text-on-surface">
              Ringtone & Privacy Settings
            </h3>
            <button
              type="button"
              onClick={() => setSettingsModalOpen(false)}
              className="rounded-full p-1.5 text-on-surface-variant hover:bg-surface-container-highest"
            >
              <X className="h-4 w-4" />
            </button>
          </div>

          <div>
            <p className="mb-2 text-xs font-bold uppercase tracking-wider text-on-surface-variant">
              Incoming Call Ringtone
            </p>
            <div className="space-y-1.5">
              {RINGTONE_PRESETS.map((preset) => {
                const selected = commSettings.ringtone === preset.id;
                return (
                  <div
                    key={preset.id}
                    className={`flex items-center justify-between gap-2 rounded-2xl border px-3 py-2 text-xs transition ${
                      selected
                        ? "border-stitch-primary bg-primary-container/50"
                        : "border-outline-variant/40 bg-surface-container"
                    }`}
                  >
                    <button
                      type="button"
                      onClick={() =>
                        void updateCommSettings({ ringtone: preset.id as CommRingtonePreset })
                      }
                      className="min-w-0 flex-1 text-left"
                    >
                      <p className="font-semibold text-on-surface">{preset.label}</p>
                      <p className="text-[11px] text-on-surface-variant">
                        {preset.description}
                      </p>
                    </button>
                    {preset.id !== "silent" && (
                      <button
                        type="button"
                        onClick={() =>
                          commRingtone.previewRingtone(
                            preset.id,
                            commSettings.ringtoneVolume
                          )
                        }
                        className="inline-flex shrink-0 items-center gap-1 rounded-xl border border-outline-variant/60 bg-surface-container-high px-2.5 py-1 text-[11px] font-semibold text-on-surface hover:bg-surface-container-highest"
                      >
                        <Play className="h-3 w-3" />
                        <span>Preview</span>
                      </button>
                    )}
                  </div>
                );
              })}
            </div>
          </div>

          <div className="space-y-2 rounded-2xl border border-outline-variant/40 bg-surface-container p-3 text-xs">
            <div className="flex items-center justify-between">
              <span className="font-medium text-on-surface">
                Ringtone Volume ({Math.round(commSettings.ringtoneVolume * 100)}%)
              </span>
              <input
                type="range"
                min={0}
                max={100}
                value={Math.round(commSettings.ringtoneVolume * 100)}
                onChange={(e) =>
                  void updateCommSettings({
                    ringtoneVolume: Number(e.target.value) / 100,
                  })
                }
                className="w-32 accent-stitch-primary"
              />
            </div>
            <label className="flex items-center justify-between">
              <span className="font-medium text-on-surface">Mute background message chime</span>
              <input
                type="checkbox"
                checked={commSettings.muteMessageChime}
                onChange={(e) =>
                  void updateCommSettings({ muteMessageChime: e.target.checked })
                }
                className="h-4 w-4 accent-stitch-primary"
              />
            </label>
          </div>

          <div>
            <p className="mb-2 text-xs font-bold uppercase tracking-wider text-on-surface-variant">
              Blocked Users ({blockedUsers.length})
            </p>
            {blockedUsers.length === 0 ? (
              <p className="rounded-2xl border border-outline-variant/40 bg-surface-container px-3 py-2.5 text-xs text-on-surface-variant">
                No blocked users.
              </p>
            ) : (
              <div className="max-h-36 space-y-1.5 overflow-y-auto">
                {blockedUsers.map((bu) => (
                  <div
                    key={bu.id}
                    className="flex items-center justify-between rounded-2xl bg-surface-container px-3 py-2 text-xs"
                  >
                    <div className="flex min-w-0 items-center gap-2">
                      <CommAvatar
                        name={bu.name}
                        userId={bu.id}
                        avatarUrl={bu.avatarUrl}
                        size="xs"
                      />
                      <span className="truncate font-semibold text-on-surface">
                        {bu.name}
                      </span>
                    </div>
                    <button
                      type="button"
                      onClick={() => void handleBlockOrUnblockPeer(bu.id, false)}
                      className="rounded-xl bg-stitch-primary px-2.5 py-1 text-[11px] font-semibold text-on-primary"
                    >
                      Unblock
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      </dialog>

      {/* DIALOG 6: INSTANT MEET LAUNCHER & SHAREABLE LINK GENERATOR */}
      <dialog
        ref={meetDialogRef}
        aria-label="Start or Share Meeting"
        onCancel={(e) => {
          e.preventDefault();
          setMeetModalOpen(false);
        }}
        className="m-auto w-[min(92vw,440px)] rounded-3xl border border-outline-variant/60 bg-surface-container-high p-0 text-on-surface shadow-2xl backdrop:bg-black/60 backdrop:backdrop-blur-sm overscroll-contain"
      >
        <div className="space-y-4 p-5">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2.5">
              <div className="flex h-9 w-9 items-center justify-center rounded-xl border border-sky-400/25 bg-[#1b2940] text-sky-300">
                <Video className="h-4 w-4" />
              </div>
              <h3 className="text-base font-bold text-on-surface">Instant Meet & Links</h3>
            </div>
            <button
              type="button"
              onClick={() => setMeetModalOpen(false)}
              className="rounded-full p-1.5 text-on-surface-variant hover:bg-surface-container-highest"
            >
              <X className="h-4 w-4" />
            </button>
          </div>

          <input
            type="text"
            value={meetTitleInput}
            onChange={(e) => setMeetTitleInput(e.target.value)}
            placeholder={`Meeting title (default: ${currentUser.name}'s Meet)`}
            className="w-full rounded-xl border border-outline-variant/60 bg-surface-container px-3 py-2 text-xs text-on-surface"
          />

          <label className="flex items-center justify-between rounded-xl bg-surface-container px-3 py-2 text-xs">
            <span className="flex items-center gap-1.5 font-medium text-on-surface">
              <Lock className="h-3.5 w-3.5 text-amber-500" />
              <span>Lock room to invited participants only</span>
            </span>
            <input
              type="checkbox"
              checked={meetLockInput}
              onChange={(e) => setMeetLockInput(e.target.checked)}
              className="h-4 w-4 accent-stitch-primary"
            />
          </label>

          <div className="grid grid-cols-2 gap-2">
            <button
              type="button"
              onClick={() => void handleStartMeetNow("video")}
              className="flex items-center justify-center gap-1.5 rounded-2xl bg-stitch-primary py-2.5 text-xs font-semibold text-on-primary hover:opacity-90"
            >
              <Video className="h-4 w-4" />
              <span>Start Video Meet</span>
            </button>
            <button
              type="button"
              onClick={() => void handleGenerateShareLink()}
              className="flex items-center justify-center gap-1.5 rounded-2xl border border-outline-variant/60 bg-surface-container py-2.5 text-xs font-semibold text-on-surface hover:bg-surface-container-highest"
            >
              <Link2 className="h-4 w-4" />
              <span>Create Link Only</span>
            </button>
          </div>

          {generatedMeetUrl && (
            <div className="flex items-center gap-2 rounded-xl border border-emerald-500/40 bg-emerald-500/10 px-3 py-2 text-xs">
              <span className="min-w-0 flex-1 truncate font-mono text-[11px] text-on-surface">
                {generatedMeetUrl}
              </span>
              <button
                type="button"
                onClick={() => {
                  if (typeof navigator !== "undefined" && navigator.clipboard) {
                    void navigator.clipboard.writeText(generatedMeetUrl).then(() => {
                      setCopiedGeneratedMeet(true);
                      window.setTimeout(() => setCopiedGeneratedMeet(false), 1800);
                    });
                  }
                }}
                className="rounded-lg bg-emerald-600 px-2.5 py-1 text-[11px] font-semibold text-white"
              >
                {copiedGeneratedMeet ? "Copied" : "Copy"}
              </button>
            </div>
          )}

          <form
            onSubmit={handleJoinByCode}
            className="flex items-center gap-2 border-t border-outline-variant/40 pt-3"
          >
            <input
              type="text"
              value={joinCodeInput}
              onChange={(e) => setJoinCodeInput(e.target.value)}
              placeholder="Or enter Meet room code..."
              className="min-w-0 flex-1 rounded-xl border border-outline-variant/60 bg-surface-container px-3 py-2 text-xs text-on-surface"
            />
            <button
              type="submit"
              disabled={!joinCodeInput.trim()}
              className="rounded-xl bg-surface-container-highest px-3 py-2 text-xs font-semibold text-on-surface disabled:opacity-50"
            >
              Join
            </button>
          </form>
        </div>
      </dialog>

      {/* File Preview Modal */}
      <FilePreviewModal
        isOpen={Boolean(previewFile)}
        onClose={() => {
          setPreviewFile(null);
          setPreviewGallery(undefined);
        }}
        file={previewFile}
        files={previewGallery}
      />
    </div>
  );
}

export function MessengerWorkspace({
  initialConversations,
}: {
  initialConversations: CommConversationDTO[];
}) {
  return (
    <CommErrorBoundary contextLabel="Messages & Meet">
      <MessengerWorkspaceInner initialConversations={initialConversations} />
    </CommErrorBoundary>
  );
}
