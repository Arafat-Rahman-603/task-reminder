"use client";

import React from "react";
import { CommErrorBoundary } from "./CommErrorBoundary";
import { IncomingCallModal } from "./IncomingCallModal";
import { CallStageModal } from "./CallStageModal";
import { AiIncidentCallModal } from "./AiIncidentCallModal";

export function GlobalCallLayer() {
  return (
    <CommErrorBoundary contextLabel="Call & AI Alert Overlay">
      <IncomingCallModal />
      <CallStageModal />
      <AiIncidentCallModal />
    </CommErrorBoundary>
  );
}
