"use client";

import React, { useEffect, useRef } from "react";
import { Briefcase, Loader2, Phone, PhoneOff, Users, Video, X } from "lucide-react";
import { useComm } from "@/context/CommContext";
import { CommAvatar } from "@/components/comm/CommAvatar";

export function IncomingCallModal() {
  const { incomingCall, isJoiningCall, acceptIncomingCall, declineIncomingCall } = useComm();
  const dialogRef = useRef<HTMLDialogElement | null>(null);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;

    if (incomingCall) {
      if (!dialog.open) {
        try {
          dialog.showModal();
        } catch {
          // Ignore if already open
        }
      }
    } else if (dialog.open) {
      dialog.close();
    }
  }, [incomingCall]);

  if (!incomingCall) {
    return <dialog ref={dialogRef} aria-label="Incoming call" className="hidden" />;
  }

  const hostParticipant = incomingCall.participants.find(
    (p) => p.userId === incomingCall.hostId
  );
  const isProMeeting =
    incomingCall.callCategory === "professional" || incomingCall.isGroup;

  return (
    <dialog
      ref={dialogRef}
      aria-label={`Incoming ${isProMeeting ? "meeting" : incomingCall.mode + " call"} from ${incomingCall.hostName}`}
      onCancel={(e) => {
        e.preventDefault();
        void declineIncomingCall();
      }}
      className="m-auto w-[min(92vw,440px)] overflow-hidden rounded-3xl border border-outline-variant/60 bg-surface-container-high p-0 text-on-surface shadow-2xl backdrop:bg-black/65 backdrop:backdrop-blur-md overscroll-contain"
    >
      {isProMeeting ? (
        <div className="flex flex-col">
          {/* Structured Professional Meeting Banner Header */}
          <div className="flex items-center justify-between border-b border-outline-variant/40 bg-primary-container/70 px-5 py-3 text-on-primary-container">
            <div className="inline-flex items-center gap-2 text-[11px] font-bold uppercase tracking-wider">
              <Briefcase className="h-3.5 w-3.5 text-stitch-primary" />
              <span>Professional Meeting Invite</span>
            </div>
            <button
              type="button"
              onClick={() => void declineIncomingCall()}
              aria-label="Close incoming meeting invite"
              className="rounded-full p-1 text-on-primary-container/80 transition hover:bg-surface-container-highest/50 hover:text-on-surface"
            >
              <X className="h-4 w-4" />
            </button>
          </div>

          <div className="p-6">
            <div className="flex items-start gap-3.5">
              <div className="relative shrink-0">
                <span className="absolute -inset-1 animate-pulse rounded-2xl bg-stitch-primary/20" />
                <CommAvatar
                  name={incomingCall.hostName}
                  userId={incomingCall.hostId}
                  avatarUrl={hostParticipant?.avatarUrl}
                  size="md"
                  shape="squircle"
                  className="relative"
                />
              </div>

              <div className="min-w-0 flex-1">
                <h2 className="truncate text-lg font-bold text-on-surface">
                  {incomingCall.title}
                </h2>
                <p className="mt-0.5 text-xs text-on-surface-variant">
                  Host: <span className="font-semibold text-on-surface">{incomingCall.hostName}</span>
                </p>

                <div className="mt-2.5 flex flex-wrap items-center gap-1.5">
                  <span className="inline-flex items-center gap-1 rounded-lg border border-outline-variant/60 bg-surface-container px-2 py-0.5 font-mono text-[11px] font-medium text-on-surface">
                    {incomingCall.roomCode}
                  </span>
                  <span className="inline-flex items-center gap-1 rounded-lg bg-surface-container px-2 py-0.5 text-[11px] font-medium text-on-surface-variant">
                    {incomingCall.mode === "video" ? (
                      <Video className="h-3 w-3 text-stitch-primary" />
                    ) : (
                      <Phone className="h-3 w-3 text-stitch-primary" />
                    )}
                    <span>{incomingCall.mode === "video" ? "Video Meet" : "Audio Meet"}</span>
                  </span>
                  {incomingCall.participants.length > 0 && (
                    <span className="inline-flex items-center gap-1 rounded-lg bg-surface-container px-2 py-0.5 text-[11px] font-medium text-on-surface-variant">
                      <Users className="h-3 w-3" />
                      <span>{incomingCall.participants.length} in room</span>
                    </span>
                  )}
                </div>
              </div>
            </div>

            {incomingCall.agenda && (
              <div className="mt-4 rounded-2xl border border-outline-variant/50 bg-surface-container p-3 text-xs">
                <p className="text-[10px] font-bold uppercase tracking-wider text-stitch-primary">
                  Agenda
                </p>
                <p className="mt-1 text-on-surface">{incomingCall.agenda}</p>
              </div>
            )}

            <div className="mt-6 flex w-full items-center gap-3">
              <button
                type="button"
                disabled={isJoiningCall}
                onClick={(ev) => {
                  ev.stopPropagation();
                  void declineIncomingCall();
                }}
                className="flex flex-1 items-center justify-center gap-2 rounded-2xl border border-outline-variant/60 bg-surface-container px-4 py-3 text-sm font-semibold text-error transition hover:bg-error-container/60 disabled:opacity-50"
              >
                <PhoneOff className="h-4 w-4" />
                <span>Decline</span>
              </button>

              <button
                type="button"
                disabled={isJoiningCall}
                onClick={(ev) => {
                  ev.stopPropagation();
                  void acceptIncomingCall(incomingCall.mode);
                }}
                className="flex flex-[1.4] items-center justify-center gap-2 rounded-2xl bg-stitch-primary px-4 py-3 text-sm font-semibold text-on-primary transition hover:opacity-90 disabled:opacity-50"
              >
                {isJoiningCall ? (
                  <Loader2 className="h-4 w-4 animate-spin" />
                ) : incomingCall.mode === "video" ? (
                  <Video className="h-4 w-4" />
                ) : (
                  <Phone className="h-4 w-4" />
                )}
                <span>{isJoiningCall ? "Joining..." : "Join Meeting"}</span>
              </button>
            </div>

            {incomingCall.mode === "video" && (
              <button
                type="button"
                disabled={isJoiningCall}
                onClick={(ev) => {
                  ev.stopPropagation();
                  void acceptIncomingCall("audio");
                }}
                className="mt-2.5 flex w-full items-center justify-center gap-1.5 rounded-xl py-1.5 text-xs font-medium text-on-surface-variant transition hover:bg-surface-container hover:text-on-surface disabled:opacity-50"
              >
                <Phone className="h-3.5 w-3.5" />
                <span>Join with audio only</span>
              </button>
            )}
          </div>
        </div>
      ) : (
        <div className="relative flex flex-col items-center px-6 py-7 text-center">
          <button
            type="button"
            onClick={() => void declineIncomingCall()}
            aria-label="Close incoming call dialog"
            className="absolute right-4 top-4 rounded-full p-2 text-on-surface-variant transition hover:bg-surface-container-highest hover:text-on-surface"
          >
            <X className="h-4 w-4" />
          </button>

          <span className="inline-flex items-center gap-1.5 rounded-full bg-surface-container px-3 py-1 text-xs font-medium text-on-surface-variant">
            {incomingCall.mode === "video" ? (
              <Video className="h-3.5 w-3.5 text-stitch-primary" />
            ) : (
              <Phone className="h-3.5 w-3.5 text-emerald-500" />
            )}
            <span>
              {incomingCall.mode === "video" ? "Incoming Video Call" : "Incoming Voice Call"}
            </span>
          </span>

          {/* Soft personal pulsing aura */}
          <div className="relative my-5 flex h-28 w-28 items-center justify-center">
            <span className="absolute inset-0 animate-ping rounded-full bg-emerald-500/20" />
            <span className="absolute inset-2 animate-pulse rounded-full bg-stitch-primary/15" />
            <CommAvatar
              name={incomingCall.hostName}
              userId={incomingCall.hostId}
              avatarUrl={hostParticipant?.avatarUrl}
              size="xl"
              shape="circle"
              className="relative"
            />
          </div>

          <h2 className="text-xl font-bold text-on-surface">
            {incomingCall.hostName}
          </h2>
          <p className="mt-1 text-xs text-on-surface-variant">
            {incomingCall.mode === "video"
              ? "Incoming Video Call…"
              : "Incoming Voice Call…"}
          </p>

          <div className="mt-7 flex w-full flex-wrap items-center justify-center gap-3">
            <button
              type="button"
              disabled={isJoiningCall}
              onClick={(ev) => {
                ev.stopPropagation();
                void declineIncomingCall();
              }}
              className="flex min-w-[100px] flex-1 items-center justify-center gap-2 rounded-2xl bg-error px-4 py-3 text-sm font-semibold text-on-error transition hover:opacity-90 disabled:opacity-50"
            >
              <PhoneOff className="h-4 w-4" />
              <span>Decline</span>
            </button>

            <button
              type="button"
              disabled={isJoiningCall}
              onClick={(ev) => {
                ev.stopPropagation();
                void acceptIncomingCall("audio");
              }}
              className={`flex min-w-[105px] flex-1 items-center justify-center gap-2 rounded-2xl px-4 py-3 text-sm font-semibold transition disabled:opacity-50 ${
                incomingCall.mode === "video"
                  ? "border border-outline-variant bg-surface-container text-on-surface hover:bg-surface-container-highest"
                  : "bg-emerald-600 text-white hover:bg-emerald-500"
              }`}
              title="Answer with audio"
            >
              {isJoiningCall && incomingCall.mode === "audio" ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : (
                <Phone className="h-4 w-4" />
              )}
              <span>{isJoiningCall && incomingCall.mode === "audio" ? "Joining..." : "Answer Audio"}</span>
            </button>

            {incomingCall.mode === "video" && (
              <button
                type="button"
                disabled={isJoiningCall}
                onClick={(ev) => {
                  ev.stopPropagation();
                  void acceptIncomingCall("video");
                }}
                className="flex min-w-[115px] flex-1 items-center justify-center gap-2 rounded-2xl bg-emerald-600 px-4 py-3 text-sm font-semibold text-white transition hover:bg-emerald-500 disabled:opacity-50"
              >
                {isJoiningCall ? (
                  <Loader2 className="h-4 w-4 animate-spin" />
                ) : (
                  <Video className="h-4 w-4" />
                )}
                <span>{isJoiningCall ? "Joining..." : "Answer Video"}</span>
              </button>
            )}
          </div>
        </div>
      )}
    </dialog>
  );
}
