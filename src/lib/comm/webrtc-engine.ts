"use client";

export interface PeerRTCState {
  pc: RTCPeerConnection;
  polite: boolean;
  makingOffer: boolean;
  ignoreOffer: boolean;
  isSettingRemoteAnswerPending: boolean;
  pendingCandidates: RTCIceCandidateInit[];
  remoteStream: MediaStream;
  signalQueue: Promise<void>;
  hasRemoteDescription: boolean;
  politeFallbackTriggered: boolean;
  politeFallbackTimer: ReturnType<typeof setTimeout> | null;
  connectWatchdogTimer: ReturnType<typeof setTimeout> | null;
  disconnectGraceTimer: ReturnType<typeof setTimeout> | null;
  iceRestartCount: number;
  lastIceRestartAt: number;
  lastReportedState: RTCPeerConnectionState | null;
}

export interface WebRTCMeshCallbacks {
  onSendSignal: (
    targetUserId: string,
    signalType: "offer" | "answer" | "ice",
    payload: unknown
  ) => Promise<void> | void;
  onLocalStreamChange: (stream: MediaStream | null) => void;
  onLocalScreenStreamChange: (stream: MediaStream | null) => void;
  onRemoteStreamChange: (userId: string, stream: MediaStream | null) => void;
  onPeerConnectionStateChange?: (userId: string, state: RTCPeerConnectionState) => void;
  onScreenShareStoppedByBrowser?: () => void;
  onError?: (message: string) => void;
}

export function getFreeIceServers(): RTCIceServer[] {
  const servers: RTCIceServer[] = [
    {
      urls: [
        "stun:stun.l.google.com:19302",
        "stun:stun.cloudflare.com:3478",
      ],
    },
  ];

  // Optional free self-hosted COTURN configuration if configured by deployment
  const rawTurnUrl = process.env.NEXT_PUBLIC_TURN_URL;
  const turnUsername = process.env.NEXT_PUBLIC_TURN_USERNAME;
  const turnCredential = process.env.NEXT_PUBLIC_TURN_CREDENTIAL;
  if (rawTurnUrl) {
    const parsedUrls = rawTurnUrl
      .split(",")
      .map((u) => u.trim())
      .filter(Boolean);
    if (parsedUrls.length > 0) {
      servers.push({
        urls: parsedUrls.length === 1 ? parsedUrls[0] : parsedUrls,
        ...(turnUsername ? { username: turnUsername } : {}),
        ...(turnCredential ? { credential: turnCredential } : {}),
      });
    }
  }

  return servers;
}

const MAX_AUTO_ICE_RESTARTS = 2;
const POLITE_OFFER_FALLBACK_MS = 2000;
const CONNECT_WATCHDOG_MS = 12000;
const DISCONNECT_GRACE_MS = 4000;
const ICE_RESTART_COOLDOWN_MS = 4000;
const MAX_PENDING_ICE_CANDIDATES = 100;

export class WebRTCMeshManager {
  private readonly myUserId: string;
  private readonly callbacks: WebRTCMeshCallbacks;
  private readonly peers = new Map<string, PeerRTCState>();
  private iceServers: RTCIceServer[];

  private localStream: MediaStream | null = null;
  private localScreenStream: MediaStream | null = null;
  private selectedAudioDeviceId: string | undefined;
  private selectedVideoDeviceId: string | undefined;
  private audioEnabled = true;
  private videoEnabled = false;
  private destroyed = false;

  constructor(
    myUserId: string,
    callbacks: WebRTCMeshCallbacks,
    iceServers?: RTCIceServer[]
  ) {
    this.myUserId = myUserId;
    this.callbacks = callbacks;
    this.iceServers =
      iceServers && iceServers.length > 0 ? iceServers : getFreeIceServers();
  }

  setIceServers(servers: RTCIceServer[]): void {
    if (!servers || servers.length === 0) return;
    this.iceServers = servers;
    for (const state of this.peers.values()) {
      try {
        if (
          state.pc.connectionState !== "closed" &&
          typeof state.pc.setConfiguration === "function"
        ) {
          state.pc.setConfiguration({ iceServers: servers });
        }
      } catch {
        // Ignore if browser rejects live setConfiguration
      }
    }
  }

  private getAdaptiveVideoConstraints(deviceId?: string): MediaTrackConstraints {
    const peerCount = this.peers.size;
    const isLargeGroup = peerCount >= 3;
    return {
      ...(deviceId ? { deviceId: { exact: deviceId } } : {}),
      width: isLargeGroup ? { ideal: 640, max: 960 } : { ideal: 1280, max: 1280 },
      height: isLargeGroup ? { ideal: 360, max: 540 } : { ideal: 720, max: 720 },
      frameRate: isLargeGroup ? { ideal: 24, max: 24 } : { ideal: 30, max: 30 },
    };
  }

  async initLocalMedia(options: {
    audio: boolean;
    video: boolean;
    audioDeviceId?: string;
    videoDeviceId?: string;
  }): Promise<{ audioEnabled: boolean; videoEnabled: boolean }> {
    if (this.destroyed) return { audioEnabled: false, videoEnabled: false };

    this.selectedAudioDeviceId = options.audioDeviceId;
    this.selectedVideoDeviceId = options.videoDeviceId;

    if (typeof navigator === "undefined" || !navigator.mediaDevices?.getUserMedia) {
      this.audioEnabled = false;
      this.videoEnabled = false;
      this.callbacks.onError?.("Media devices are unavailable in this browser context.");
      return { audioEnabled: false, videoEnabled: false };
    }

    const audioConstraint: boolean | MediaTrackConstraints = options.audio
      ? {
          ...(options.audioDeviceId ? { deviceId: { exact: options.audioDeviceId } } : {}),
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        }
      : false;

    const videoConstraint: boolean | MediaTrackConstraints = options.video
      ? this.getAdaptiveVideoConstraints(options.videoDeviceId)
      : false;

    if (!audioConstraint && !videoConstraint) {
      this.localStream = new MediaStream();
      this.audioEnabled = false;
      this.videoEnabled = false;
      this.callbacks.onLocalStreamChange(this.localStream);
      return { audioEnabled: false, videoEnabled: false };
    }

    try {
      let stream: MediaStream;
      try {
        stream = await navigator.mediaDevices.getUserMedia({
          audio: audioConstraint,
          video: videoConstraint,
        });
      } catch (primaryErr) {
        // If a specific deviceId failed (e.g. stale/unplugged device), retry with default devices
        if (options.audioDeviceId || options.videoDeviceId) {
          this.selectedAudioDeviceId = undefined;
          this.selectedVideoDeviceId = undefined;
          stream = await navigator.mediaDevices.getUserMedia({
            audio: options.audio
              ? {
                  echoCancellation: true,
                  noiseSuppression: true,
                  autoGainControl: true,
                }
              : false,
            video: options.video ? this.getAdaptiveVideoConstraints() : false,
          });
        } else {
          throw primaryErr;
        }
      }
      if (this.destroyed) {
        stream.getTracks().forEach((t) => t.stop());
        return { audioEnabled: false, videoEnabled: false };
      }
      this.stopStreamTracks(this.localStream);
      this.localStream = stream;
      this.audioEnabled = stream.getAudioTracks().some((t) => t.enabled);
      this.videoEnabled = stream.getVideoTracks().some((t) => t.enabled);
      this.callbacks.onLocalStreamChange(this.localStream);
      await this.syncLocalTracksToAllPeers();
      return { audioEnabled: this.audioEnabled, videoEnabled: this.videoEnabled };
    } catch {
      // Fallback: if video camera fails or is busy, try audio-only so call can still connect
      if (options.video && options.audio) {
        try {
          const fallbackAudioConstraint: boolean | MediaTrackConstraints = {
            ...(this.selectedAudioDeviceId
              ? { deviceId: { exact: this.selectedAudioDeviceId } }
              : {}),
            echoCancellation: true,
            noiseSuppression: true,
            autoGainControl: true,
          };
          const audioOnly = await navigator.mediaDevices.getUserMedia({
            audio: fallbackAudioConstraint,
            video: false,
          });
          if (this.destroyed) {
            audioOnly.getTracks().forEach((t) => t.stop());
            return { audioEnabled: false, videoEnabled: false };
          }
          this.stopStreamTracks(this.localStream);
          this.localStream = audioOnly;
          this.audioEnabled = audioOnly.getAudioTracks().length > 0;
          this.videoEnabled = false;
          this.callbacks.onLocalStreamChange(this.localStream);
          this.callbacks.onError?.(
            "Camera unavailable or permission denied — joined with audio only."
          );
          await this.syncLocalTracksToAllPeers();
          return { audioEnabled: this.audioEnabled, videoEnabled: false };
        } catch {
          // Audio also blocked
        }
      }

      this.localStream = new MediaStream();
      this.audioEnabled = false;
      this.videoEnabled = false;
      this.callbacks.onLocalStreamChange(this.localStream);
      this.callbacks.onError?.(
        "Microphone/camera permission denied — joined in listen-only mode."
      );
      return { audioEnabled: false, videoEnabled: false };
    }
  }

  getLocalStream(): MediaStream | null {
    return this.localStream;
  }

  getLocalScreenStream(): MediaStream | null {
    return this.localScreenStream;
  }

  private ensureLocalStream(): MediaStream {
    if (!this.localStream) {
      this.localStream = new MediaStream();
    }
    return this.localStream;
  }

  async toggleAudio(nextEnabled: boolean): Promise<boolean> {
    if (this.destroyed) return false;
    const stream = this.ensureLocalStream();
    const audioTracks = stream.getAudioTracks();

    if (audioTracks.length > 0) {
      audioTracks.forEach((t) => {
        t.enabled = nextEnabled;
      });
      this.audioEnabled = nextEnabled;
      return nextEnabled;
    }

    if (nextEnabled && navigator.mediaDevices?.getUserMedia) {
      try {
        const captured = await navigator.mediaDevices.getUserMedia({
          audio: {
            ...(this.selectedAudioDeviceId
              ? { deviceId: { exact: this.selectedAudioDeviceId } }
              : {}),
            echoCancellation: true,
            noiseSuppression: true,
            autoGainControl: true,
          },
          video: false,
        });
        const track = captured.getAudioTracks()[0];
        if (track) {
          stream.addTrack(track);
          await this.replaceOrAddTrackForAllPeers("audio", track);
          this.audioEnabled = true;
          this.callbacks.onLocalStreamChange(this.cloneStreamRef(stream));
          return true;
        }
      } catch {
        this.callbacks.onError?.("Unable to access microphone.");
      }
    }

    this.audioEnabled = false;
    return false;
  }

  async toggleVideo(nextEnabled: boolean): Promise<boolean> {
    if (this.destroyed) return false;
    const stream = this.ensureLocalStream();

    if (!nextEnabled) {
      for (const track of stream.getVideoTracks()) {
        track.stop();
        stream.removeTrack(track);
      }
      this.videoEnabled = false;
      this.callbacks.onLocalStreamChange(this.cloneStreamRef(stream));
      if (!this.localScreenStream) {
        await this.replaceOrAddTrackForAllPeers("video", null);
      }
      return false;
    }

    if (!navigator.mediaDevices?.getUserMedia) {
      this.callbacks.onError?.("Camera is unavailable in this browser.");
      return false;
    }

    try {
      const captured = await navigator.mediaDevices.getUserMedia({
        video: this.getAdaptiveVideoConstraints(this.selectedVideoDeviceId),
        audio: false,
      });
      const track = captured.getVideoTracks()[0];
      if (!track) return false;

      if (this.destroyed) {
        track.stop();
        return false;
      }

      for (const old of stream.getVideoTracks()) {
        old.stop();
        stream.removeTrack(old);
      }
      stream.addTrack(track);
      this.videoEnabled = true;
      this.callbacks.onLocalStreamChange(this.cloneStreamRef(stream));

      if (!this.localScreenStream) {
        await this.replaceOrAddTrackForAllPeers("video", track);
      }
      return true;
    } catch {
      this.callbacks.onError?.("Unable to access camera.");
      this.videoEnabled = false;
      return false;
    }
  }

  async startScreenShare(): Promise<boolean> {
    if (this.destroyed) return false;
    if (typeof navigator === "undefined" || !navigator.mediaDevices?.getDisplayMedia) {
      this.callbacks.onError?.("Screen sharing is not supported in this browser.");
      return false;
    }

    try {
      const displayStream = await navigator.mediaDevices.getDisplayMedia({
        video: { frameRate: { ideal: 24, max: 30 } },
        audio: false,
      });

      if (this.destroyed) {
        displayStream.getTracks().forEach((t) => t.stop());
        return false;
      }

      const screenTrack = displayStream.getVideoTracks()[0];
      if (!screenTrack) {
        displayStream.getTracks().forEach((t) => t.stop());
        return false;
      }

      this.stopStreamTracks(this.localScreenStream);
      this.localScreenStream = displayStream;
      this.callbacks.onLocalScreenStreamChange(displayStream);

      screenTrack.onended = () => {
        if (!this.destroyed && this.localScreenStream === displayStream) {
          void this.stopScreenShare(true);
        }
      };

      await this.replaceOrAddTrackForAllPeers("video", screenTrack);
      return true;
    } catch {
      return false;
    }
  }

  async stopScreenShare(fromBrowserStopButton = false): Promise<void> {
    if (!this.localScreenStream) return;
    this.stopStreamTracks(this.localScreenStream);
    this.localScreenStream = null;
    this.callbacks.onLocalScreenStreamChange(null);

    const camTrack = this.videoEnabled
      ? this.localStream?.getVideoTracks()[0] || null
      : null;
    await this.replaceOrAddTrackForAllPeers("video", camTrack);

    if (fromBrowserStopButton) {
      this.callbacks.onScreenShareStoppedByBrowser?.();
    }
  }

  async switchAudioDevice(deviceId: string): Promise<void> {
    this.selectedAudioDeviceId = deviceId;
    if (!this.audioEnabled || !navigator.mediaDevices?.getUserMedia) return;
    try {
      const captured = await navigator.mediaDevices.getUserMedia({
        audio: {
          deviceId: { exact: deviceId },
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        },
        video: false,
      });
      const newTrack = captured.getAudioTracks()[0];
      if (!newTrack) return;
      const stream = this.ensureLocalStream();
      for (const old of stream.getAudioTracks()) {
        old.stop();
        stream.removeTrack(old);
      }
      stream.addTrack(newTrack);
      await this.replaceOrAddTrackForAllPeers("audio", newTrack);
      this.callbacks.onLocalStreamChange(this.cloneStreamRef(stream));
    } catch {
      this.callbacks.onError?.("Failed to switch microphone.");
    }
  }

  async switchVideoDevice(deviceId: string): Promise<void> {
    this.selectedVideoDeviceId = deviceId;
    if (!this.videoEnabled || !navigator.mediaDevices?.getUserMedia) return;
    try {
      const captured = await navigator.mediaDevices.getUserMedia({
        video: this.getAdaptiveVideoConstraints(deviceId),
        audio: false,
      });
      const newTrack = captured.getVideoTracks()[0];
      if (!newTrack) return;
      const stream = this.ensureLocalStream();
      for (const old of stream.getVideoTracks()) {
        old.stop();
        stream.removeTrack(old);
      }
      stream.addTrack(newTrack);
      if (!this.localScreenStream) {
        await this.replaceOrAddTrackForAllPeers("video", newTrack);
      }
      this.callbacks.onLocalStreamChange(this.cloneStreamRef(stream));
    } catch {
      this.callbacks.onError?.("Failed to switch camera.");
    }
  }

  private enqueuePeerTask(
    state: PeerRTCState,
    task: () => Promise<void>
  ): Promise<void> {
    const run = state.signalQueue.then(task, task);
    state.signalQueue = run.catch(() => {});
    return run;
  }

  private clearPeerTimers(state: PeerRTCState): void {
    if (state.politeFallbackTimer !== null) {
      clearTimeout(state.politeFallbackTimer);
      state.politeFallbackTimer = null;
    }
    if (state.connectWatchdogTimer !== null) {
      clearTimeout(state.connectWatchdogTimer);
      state.connectWatchdogTimer = null;
    }
    if (state.disconnectGraceTimer !== null) {
      clearTimeout(state.disconnectGraceTimer);
      state.disconnectGraceTimer = null;
    }
  }

  private computeEffectivePeerState(
    pc: RTCPeerConnection
  ): RTCPeerConnectionState {
    if (pc.connectionState === "closed" || pc.iceConnectionState === "closed") {
      return "closed";
    }
    if (pc.connectionState === "failed" || pc.iceConnectionState === "failed") {
      return "failed";
    }
    if (
      pc.connectionState === "disconnected" ||
      pc.iceConnectionState === "disconnected"
    ) {
      return "disconnected";
    }
    if (
      pc.connectionState === "connected" ||
      pc.iceConnectionState === "connected" ||
      pc.iceConnectionState === "completed"
    ) {
      return "connected";
    }
    return pc.connectionState || "connecting";
  }

  private reportPeerState(remoteUserId: string, state: PeerRTCState): void {
    if (this.destroyed || this.peers.get(remoteUserId) !== state) return;
    const next = this.computeEffectivePeerState(state.pc);

    if (next === "connected") {
      state.iceRestartCount = 0;
      state.lastIceRestartAt = 0;
      if (state.connectWatchdogTimer !== null) {
        clearTimeout(state.connectWatchdogTimer);
        state.connectWatchdogTimer = null;
      }
      if (state.disconnectGraceTimer !== null) {
        clearTimeout(state.disconnectGraceTimer);
        state.disconnectGraceTimer = null;
      }
    }

    if (state.lastReportedState === next) return;
    state.lastReportedState = next;
    this.callbacks.onPeerConnectionStateChange?.(remoteUserId, next);
  }

  private startConnectWatchdog(remoteUserId: string, state: PeerRTCState): void {
    if (state.polite && !state.hasRemoteDescription) {
      return;
    }
    if (state.connectWatchdogTimer !== null) {
      clearTimeout(state.connectWatchdogTimer);
    }
    state.connectWatchdogTimer = setTimeout(() => {
      state.connectWatchdogTimer = null;
      if (this.destroyed || this.peers.get(remoteUserId) !== state) return;
      const effective = this.computeEffectivePeerState(state.pc);
      if (effective !== "connected" && effective !== "closed") {
        this.triggerIceRestart(remoteUserId, false);
      }
    }, CONNECT_WATCHDOG_MS);
  }

  private async createAndSendOffer(
    remoteUserId: string,
    state: PeerRTCState,
    iceRestart: boolean
  ): Promise<void> {
    if (this.destroyed || this.peers.get(remoteUserId) !== state) return;
    const { pc } = state;
    if (pc.signalingState !== "stable") return;

    let localDesc: RTCSessionDescriptionInit | null = null;
    try {
      state.makingOffer = true;
      const offer = await pc.createOffer(
        iceRestart ? { iceRestart: true } : undefined
      );
      await pc.setLocalDescription(offer);
      localDesc = pc.localDescription
        ? {
            type: pc.localDescription.type,
            sdp: pc.localDescription.sdp,
          }
        : null;
    } catch (err) {
      console.error("WebRTC offer creation error:", err);
      return;
    } finally {
      state.makingOffer = false;
    }

    if (localDesc && !this.destroyed && this.peers.get(remoteUserId) === state) {
      await this.callbacks.onSendSignal(remoteUserId, "offer", localDesc);
    }
  }

  triggerIceRestart(remoteUserId: string, manual = false): void {
    if (this.destroyed) return;
    const state = this.peers.get(remoteUserId);
    if (!state || state.pc.connectionState === "closed") return;

    if (manual) {
      state.iceRestartCount = 0;
      state.lastIceRestartAt = 0;
    } else if (
      state.lastIceRestartAt > 0 &&
      Date.now() - state.lastIceRestartAt < ICE_RESTART_COOLDOWN_MS
    ) {
      return;
    }

    if (!manual && state.iceRestartCount >= MAX_AUTO_ICE_RESTARTS) {
      const effective = this.computeEffectivePeerState(state.pc);
      if (effective === "failed" || effective === "disconnected") {
        this.callbacks.onError?.(
          "Media connection failed on this network. Please hang up and try again or switch network."
        );
      }
      return;
    }

    state.lastIceRestartAt = Date.now();
    state.iceRestartCount += 1;
    this.startConnectWatchdog(remoteUserId, state);

    void this.enqueuePeerTask(state, async () => {
      if (this.destroyed || this.peers.get(remoteUserId) !== state) return;
      if (state.pc.signalingState !== "stable") return;
      const shouldIceRestart = state.hasRemoteDescription;
      await this.createAndSendOffer(remoteUserId, state, shouldIceRestart);
    });
  }

  reconnectAllPeers(): void {
    if (this.destroyed) return;
    for (const remoteUserId of this.peers.keys()) {
      this.triggerIceRestart(remoteUserId, true);
    }
  }

  ensurePeer(remoteUserId: string): PeerRTCState | null {
    if (this.destroyed || remoteUserId === this.myUserId) return null;
    const existing = this.peers.get(remoteUserId);
    if (existing) return existing;

    const pc = new RTCPeerConnection({
      iceServers: this.iceServers,
      iceCandidatePoolSize: 2,
      bundlePolicy: "max-bundle",
      rtcpMuxPolicy: "require",
    });

    const polite = this.myUserId < remoteUserId;
    const remoteStream = new MediaStream();
    const state: PeerRTCState = {
      pc,
      polite,
      makingOffer: false,
      ignoreOffer: false,
      isSettingRemoteAnswerPending: false,
      pendingCandidates: [],
      remoteStream,
      signalQueue: Promise.resolve(),
      hasRemoteDescription: false,
      politeFallbackTriggered: false,
      politeFallbackTimer: null,
      connectWatchdogTimer: null,
      disconnectGraceTimer: null,
      iceRestartCount: 0,
      lastIceRestartAt: 0,
      lastReportedState: null,
    };

    this.peers.set(remoteUserId, state);

    // Attach all RTCPeerConnection event handlers BEFORE adding tracks/transceivers
    pc.onicecandidate = (event) => {
      if (this.destroyed || !event.candidate) return;
      const candPayload =
        typeof event.candidate.toJSON === "function"
          ? event.candidate.toJSON()
          : {
              candidate: event.candidate.candidate,
              sdpMid: event.candidate.sdpMid,
              sdpMLineIndex: event.candidate.sdpMLineIndex,
            };
      void this.callbacks.onSendSignal(remoteUserId, "ice", candPayload);
    };

    pc.ontrack = (event) => {
      if (this.destroyed) return;
      const incomingTrack = event.track;
      const alreadyHas = state.remoteStream
        .getTracks()
        .some((t) => t.id === incomingTrack.id);
      if (!alreadyHas) {
        state.remoteStream.addTrack(incomingTrack);
      }

      incomingTrack.onended = () => {
        state.remoteStream.removeTrack(incomingTrack);
        this.callbacks.onRemoteStreamChange(
          remoteUserId,
          this.cloneStreamRef(state.remoteStream)
        );
      };

      incomingTrack.onunmute = () => {
        this.callbacks.onRemoteStreamChange(
          remoteUserId,
          this.cloneStreamRef(state.remoteStream)
        );
      };

      this.callbacks.onRemoteStreamChange(
        remoteUserId,
        this.cloneStreamRef(state.remoteStream)
      );
      this.reportPeerState(remoteUserId, state);
    };

    pc.onnegotiationneeded = () => {
      if (this.destroyed || this.peers.get(remoteUserId) !== state) return;
      if (
        state.polite &&
        !state.hasRemoteDescription &&
        !state.politeFallbackTriggered
      ) {
        return;
      }
      void this.enqueuePeerTask(state, async () => {
        await this.createAndSendOffer(remoteUserId, state, false);
      });
    };

    pc.oniceconnectionstatechange = () => {
      if (this.destroyed || this.peers.get(remoteUserId) !== state) return;
      this.reportPeerState(remoteUserId, state);
      const effective = this.computeEffectivePeerState(pc);

      if (effective === "disconnected") {
        if (state.disconnectGraceTimer === null) {
          state.disconnectGraceTimer = setTimeout(() => {
            state.disconnectGraceTimer = null;
            if (this.destroyed || this.peers.get(remoteUserId) !== state) return;
            if (this.computeEffectivePeerState(state.pc) === "disconnected") {
              this.triggerIceRestart(remoteUserId, false);
            }
          }, DISCONNECT_GRACE_MS);
        }
      } else if (state.disconnectGraceTimer !== null) {
        clearTimeout(state.disconnectGraceTimer);
        state.disconnectGraceTimer = null;
      }

      if (effective === "failed") {
        this.triggerIceRestart(remoteUserId, false);
      }
    };

    pc.onconnectionstatechange = () => {
      if (this.destroyed || this.peers.get(remoteUserId) !== state) return;
      this.reportPeerState(remoteUserId, state);
      if (this.computeEffectivePeerState(pc) === "failed") {
        this.triggerIceRestart(remoteUserId, false);
      }
    };

    // Attach current local audio & active video (screen share takes priority over camera)
    const audioTrack = this.localStream?.getAudioTracks()[0] || null;
    const activeVideoTrack =
      this.localScreenStream?.getVideoTracks()[0] ||
      (this.videoEnabled ? this.localStream?.getVideoTracks()[0] || null : null);

    if (audioTrack && this.localStream) {
      pc.addTrack(audioTrack, this.localStream);
    } else {
      pc.addTransceiver("audio", { direction: "sendrecv" });
    }

    if (activeVideoTrack) {
      const ownerStream = this.localScreenStream || this.localStream!;
      pc.addTrack(activeVideoTrack, ownerStream);
    } else {
      pc.addTransceiver("video", { direction: "sendrecv" });
    }

    if (state.polite) {
      state.politeFallbackTimer = setTimeout(() => {
        state.politeFallbackTimer = null;
        if (this.destroyed || this.peers.get(remoteUserId) !== state) return;
        if (!state.hasRemoteDescription && pc.signalingState === "stable") {
          state.politeFallbackTriggered = true;
          void this.enqueuePeerTask(state, async () => {
            await this.createAndSendOffer(remoteUserId, state, false);
          });
        }
      }, POLITE_OFFER_FALLBACK_MS);
    }

    this.startConnectWatchdog(remoteUserId, state);

    return state;
  }

  syncPeers(participantUserIds: string[]): void {
    if (this.destroyed) return;
    const targetIds = new Set(
      participantUserIds.filter((id) => id && id !== this.myUserId)
    );

    // Close peers that left
    for (const existingId of Array.from(this.peers.keys())) {
      if (!targetIds.has(existingId)) {
        this.removePeer(existingId);
      }
    }

    // Create connections for newly arrived peers
    for (const targetId of targetIds) {
      this.ensurePeer(targetId);
    }
  }

  async handleIncomingSignal(
    fromUserId: string,
    signalType: "offer" | "answer" | "ice",
    payload: unknown
  ): Promise<void> {
    if (this.destroyed || fromUserId === this.myUserId) return;
    const state = this.ensurePeer(fromUserId);
    if (!state) return;

    await this.enqueuePeerTask(state, async () => {
      if (this.destroyed || this.peers.get(fromUserId) !== state) return;
      const { pc } = state;

      try {
        if (signalType === "offer" || signalType === "answer") {
          const description = payload as RTCSessionDescriptionInit;
          if (!description || !description.type) return;

          if (
            description.type === "answer" &&
            pc.signalingState !== "have-local-offer"
          ) {
            return;
          }

          const readyForOffer =
            !state.makingOffer &&
            (pc.signalingState === "stable" || state.isSettingRemoteAnswerPending);
          const offerCollision = description.type === "offer" && !readyForOffer;

          state.ignoreOffer = !state.polite && offerCollision;
          if (state.ignoreOffer) return;

          if (
            offerCollision &&
            state.polite &&
            pc.signalingState === "have-local-offer"
          ) {
            await pc.setLocalDescription({ type: "rollback" });
          }

          state.isSettingRemoteAnswerPending = description.type === "answer";
          await pc.setRemoteDescription(description);
          state.isSettingRemoteAnswerPending = false;
          state.hasRemoteDescription = true;
          if (state.politeFallbackTimer !== null) {
            clearTimeout(state.politeFallbackTimer);
            state.politeFallbackTimer = null;
          }

          // Drain queued ICE candidates now that remoteDescription exists
          if (state.pendingCandidates.length > 0) {
            const queued = state.pendingCandidates.splice(0);
            for (const candidate of queued) {
              await pc.addIceCandidate(candidate).catch(() => {});
            }
          }

          if (description.type === "offer") {
            const answer =
              typeof pc.createAnswer === "function"
                ? await pc.createAnswer()
                : undefined;
            await pc.setLocalDescription(answer);
            const answerDesc = pc.localDescription
              ? {
                  type: pc.localDescription.type,
                  sdp: pc.localDescription.sdp,
                }
              : null;
            if (answerDesc) {
              await this.callbacks.onSendSignal(fromUserId, "answer", answerDesc);
            }
          }
        } else if (signalType === "ice") {
          const candidate = payload as RTCIceCandidateInit | null;
          if (
            !candidate ||
            (candidate.candidate === undefined && candidate.sdpMid === undefined)
          ) {
            return;
          }
          if (!pc.remoteDescription) {
            if (state.pendingCandidates.length < MAX_PENDING_ICE_CANDIDATES) {
              state.pendingCandidates.push(candidate);
            }
            return;
          }
          try {
            await pc.addIceCandidate(candidate);
          } catch (err) {
            if (!state.ignoreOffer) {
              console.warn("ICE candidate add failed:", err);
            }
          }
        }
      } catch (err) {
        state.isSettingRemoteAnswerPending = false;
        console.error("handleIncomingSignal error:", err);
      }
    });
  }

  removePeer(remoteUserId: string): void {
    const state = this.peers.get(remoteUserId);
    if (!state) return;
    this.peers.delete(remoteUserId);

    this.clearPeerTimers(state);
    state.pendingCandidates.length = 0;
    state.remoteStream.getTracks().forEach((t) => t.stop());

    const { pc } = state;
    pc.onicecandidate = null;
    pc.ontrack = null;
    pc.onnegotiationneeded = null;
    pc.oniceconnectionstatechange = null;
    pc.onconnectionstatechange = null;
    try {
      pc.close();
    } catch {
      // Already closed
    }

    this.callbacks.onPeerConnectionStateChange?.(remoteUserId, "closed");
    this.callbacks.onRemoteStreamChange(remoteUserId, null);
  }

  private async syncLocalTracksToAllPeers(): Promise<void> {
    const audioTrack = this.localStream?.getAudioTracks()[0] || null;
    const videoTrack =
      this.localScreenStream?.getVideoTracks()[0] ||
      (this.videoEnabled ? this.localStream?.getVideoTracks()[0] || null : null);

    await this.replaceOrAddTrackForAllPeers("audio", audioTrack);
    await this.replaceOrAddTrackForAllPeers("video", videoTrack);
  }

  private async replaceOrAddTrackForAllPeers(
    kind: "audio" | "video",
    track: MediaStreamTrack | null
  ): Promise<void> {
    for (const state of this.peers.values()) {
      const { pc } = state;
      const transceivers = pc.getTransceivers();
      const targetTransceiver = transceivers.find(
        (tr) => tr.receiver.track?.kind === kind || tr.sender.track?.kind === kind
      );

      if (targetTransceiver) {
        await targetTransceiver.sender.replaceTrack(track).catch(() => {});
      } else if (track) {
        const stream =
          kind === "video" && this.localScreenStream
            ? this.localScreenStream
            : this.ensureLocalStream();
        pc.addTrack(track, stream);
      }
    }
  }

  private cloneStreamRef(stream: MediaStream): MediaStream {
    return new MediaStream(stream.getTracks());
  }

  private stopStreamTracks(stream: MediaStream | null): void {
    if (!stream) return;
    for (const track of stream.getTracks()) {
      try {
        track.onended = null;
        track.stop();
      } catch {
        // Ignore already stopped
      }
    }
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;

    for (const userId of Array.from(this.peers.keys())) {
      this.removePeer(userId);
    }
    this.peers.clear();

    this.stopStreamTracks(this.localScreenStream);
    this.localScreenStream = null;
    this.callbacks.onLocalScreenStreamChange(null);

    this.stopStreamTracks(this.localStream);
    this.localStream = null;
    this.callbacks.onLocalStreamChange(null);
  }
}
