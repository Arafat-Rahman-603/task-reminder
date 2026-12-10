"use client";

class CommRingtoneManager {
  private audioCtx: AudioContext | null = null;
  private loopTimer: number | null = null;
  private activeMode: "incoming" | "outgoing" | null = null;

  private getContext(): AudioContext | null {
    if (typeof window === "undefined") return null;
    try {
      if (!this.audioCtx || this.audioCtx.state === "closed") {
        const Ctx =
          window.AudioContext ||
          (window as unknown as { webkitAudioContext?: typeof AudioContext })
            .webkitAudioContext;
        if (!Ctx) return null;
        this.audioCtx = new Ctx();
      }
      if (this.audioCtx.state === "suspended") {
        void this.audioCtx.resume().catch(() => {});
      }
      return this.audioCtx;
    } catch {
      return null;
    }
  }

  private playTone(
    freq: number,
    durationSec: number,
    delaySec = 0,
    peakGain = 0.08
  ): void {
    const ctx = this.getContext();
    if (!ctx) return;
    try {
      const now = ctx.currentTime + delaySec;
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = "sine";
      osc.frequency.setValueAtTime(freq, now);

      gain.gain.setValueAtTime(0.0001, now);
      gain.gain.exponentialRampToValueAtTime(peakGain, now + 0.03);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + durationSec);

      osc.connect(gain);
      gain.connect(ctx.destination);

      osc.start(now);
      osc.stop(now + durationSec + 0.02);
      osc.onended = () => {
        try {
          osc.disconnect();
          gain.disconnect();
        } catch {
          // Ignore already disconnected node
        }
      };
    } catch {
      // Autoplay blocked before user gesture; safe no-op
    }
  }

  startIncomingRingtone(): void {
    if (typeof window === "undefined") return;
    if (this.activeMode === "incoming") return;
    this.stopAllTones();
    this.activeMode = "incoming";

    const burst = () => {
      if (this.activeMode !== "incoming") return;
      this.playTone(587.33, 0.24, 0, 0.075);
      this.playTone(783.99, 0.34, 0.26, 0.075);
      this.playTone(587.33, 0.22, 0.78, 0.06);
      this.playTone(783.99, 0.34, 1.02, 0.06);
    };

    burst();
    this.loopTimer = window.setInterval(burst, 2900);
  }

  startOutgoingRingtone(): void {
    if (typeof window === "undefined") return;
    if (this.activeMode === "outgoing") return;
    this.stopAllTones();
    this.activeMode = "outgoing";

    const burst = () => {
      if (this.activeMode !== "outgoing") return;
      this.playTone(440, 0.55, 0, 0.045);
      this.playTone(480, 0.55, 0.02, 0.04);
    };

    burst();
    this.loopTimer = window.setInterval(burst, 3400);
  }

  playMessageChime(): void {
    if (typeof window === "undefined") return;
    this.playTone(659.25, 0.12, 0, 0.045);
    this.playTone(880, 0.18, 0.11, 0.04);
  }

  stopAllTones(): void {
    this.activeMode = null;
    if (this.loopTimer !== null && typeof window !== "undefined") {
      window.clearInterval(this.loopTimer);
      this.loopTimer = null;
    }
    if (this.audioCtx && this.audioCtx.state !== "closed") {
      const ctxToClose = this.audioCtx;
      this.audioCtx = null;
      void ctxToClose.close().catch(() => {});
    }
  }
}

export const commRingtone = new CommRingtoneManager();
