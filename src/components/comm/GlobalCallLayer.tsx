"use client";

import React from "react";
import { IncomingCallModal } from "./IncomingCallModal";
import { CallStageModal } from "./CallStageModal";

export function GlobalCallLayer() {
  return (
    <>
      <IncomingCallModal />
      <CallStageModal />
    </>
  );
}
