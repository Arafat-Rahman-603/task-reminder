"use client";

import React, { useEffect, useRef } from "react";
import { Phone, PhoneOff, Video, Users, X } from "lucide-react";
import { useComm } from "@/context/CommContext";
import { CommAvatar } from "@/components/comm/CommAvatar";

export function IncomingCallModal() {
  const { incomingCall, acceptIncomingCall, declineIncomingCall } = useComm();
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

  return (
    <dialog
      ref={dialogRef}
      aria-label={`Incoming ${incomingCall.mode} call from ${incomingCall.hostName}`}
      onCancel={(e) => {
        e.preventDefault();
        void declineIncomingCall();
      }}
      className="m-auto w-[min(92vw,420px)] rounded-3xl border border-outline-variant/60 bg-surface-container-high p-0 text-on-surface shadow-2xl backdrop:bg-black/65 backdrop:backdrop-blur-md overscroll-contain"
    >
      <div className="relative flex flex-col items-center p-6 text-center">
        <button
          type="button"
          onClick={() => void declineIncomingCall()}
          aria-label="Close incoming call dialog"
          className="absolute right-4 top-4 rounded-full p-2 text-on-surface-variant transition hover:bg-surface-container-highest hover:text-on-surface"
        >
          <X className="h-4 w-4" />
        </button>

        <div className="mb-3 inline-flex items-center gap-1.5 rounded-full bg-primary-container/60 px-3 py-1 text-xs font-medium text-on-primary-container">
          {incomingCall.isGroup ? (
            <Users className="h-3.5 w-3.5" />
          ) : incomingCall.mode === "video" ? (
            <Video className="h-3.5 w-3.5" />
          ) : (
            <Phone className="h-3.5 w-3.5" />
          )}
          <span>
            Incoming {incomingCall.isGroup ? "Group " : ""}
            {incomingCall.mode === "video" ? "Video Call" : "Audio Call"}
          </span>
        </div>

        <div className="relative my-3 flex h-20 w-20 items-center justify-center">
          <span className="absolute inset-0 animate-ping rounded-full bg-stitch-primary/30" />
          <CommAvatar
            name={incomingCall.hostName}
            userId={incomingCall.hostId}
            avatarUrl={hostParticipant?.avatarUrl}
            size="lg"
            shape="squircle"
            className="relative"
          />
        </div>

        <h2 className="mt-2 text-lg font-semibold text-on-surface">
          {incomingCall.title}
        </h2>
        <p className="mt-1 text-sm text-on-surface-variant">
          {incomingCall.hostName} is calling you…
        </p>

        <div className="mt-6 flex w-full flex-wrap items-center justify-center gap-3">
          <button
            type="button"
            onClick={() => void declineIncomingCall()}
            className="flex min-w-[110px] flex-1 items-center justify-center gap-2 rounded-2xl bg-error px-4 py-3 text-sm font-semibold text-on-error transition hover:opacity-90"
          >
            <PhoneOff className="h-4 w-4" />
            <span>Decline</span>
          </button>

          {incomingCall.mode === "video" && (
            <button
              type="button"
              onClick={() => void acceptIncomingCall("audio")}
              className="flex min-w-[110px] items-center justify-center gap-2 rounded-2xl border border-outline-variant bg-surface-container px-4 py-3 text-sm font-semibold text-on-surface transition hover:bg-surface-container-highest"
              title="Accept with audio only"
            >
              <Phone className="h-4 w-4" />
              <span>Audio</span>
            </button>
          )}

          <button
            type="button"
            onClick={() => void acceptIncomingCall(incomingCall.mode)}
            className="flex min-w-[120px] flex-1 items-center justify-center gap-2 rounded-2xl bg-emerald-600 px-4 py-3 text-sm font-semibold text-white transition hover:bg-emerald-500"
          >
            {incomingCall.mode === "video" ? (
              <Video className="h-4 w-4" />
            ) : (
              <Phone className="h-4 w-4" />
            )}
            <span>Accept</span>
          </button>
        </div>
      </div>
    </dialog>
  );
}
