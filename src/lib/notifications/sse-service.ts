/**
 * Manageo SSE (Server-Sent Events) Service
 *
 * Manages active SSE connections for real-time notifications, chat messages,
 * presence updates, and WebRTC call signaling over ONE multiplexed stream per tab.
 */

const TEXT_ENCODER = new TextEncoder();
const MAX_TABS_PER_USER = 8;

// Global registry of SSE clients keyed by userId (string)
// Using globalThis ensures persistence across HMR during Next.js development
const globalSSE = globalThis as unknown as {
  sseClients?: Map<string, Set<ReadableStreamDefaultController>>;
};

if (!globalSSE.sseClients) {
  globalSSE.sseClients = new Map<string, Set<ReadableStreamDefaultController>>();
}

const clients = globalSSE.sseClients;

/**
 * Register an active SSE stream controller for a user.
 * Enforces a per-user connection cap (evicting the oldest stream) and returns a cleanup function.
 */
export function registerSSEClient(
  userId: string,
  controller: ReadableStreamDefaultController
): () => void {
  if (!clients.has(userId)) {
    clients.set(userId, new Set());
  }
  const userControllers = clients.get(userId)!;

  // Prevent unbounded controller accumulation across ghost/stale tabs
  while (userControllers.size >= MAX_TABS_PER_USER) {
    const oldest = userControllers.values().next().value;
    if (!oldest) break;
    userControllers.delete(oldest);
    try {
      oldest.close();
    } catch {
      // already closed
    }
  }

  userControllers.add(controller);

  // Send initial connection event
  try {
    controller.enqueue(
      TEXT_ENCODER.encode(
        `event: connected\ndata: ${JSON.stringify({ connected: true, timestamp: Date.now() })}\n\n`
      )
    );
  } catch {
    userControllers.delete(controller);
  }

  return () => {
    userControllers.delete(controller);
    if (userControllers.size === 0) {
      clients.delete(userId);
    }
  };
}

export function getActiveSSEConnectionCount(userId: string): number {
  return clients.get(userId.toString())?.size ?? 0;
}

export function isUserConnectedSSE(userId: string): boolean {
  return getActiveSSEConnectionCount(userId) > 0;
}

export function getConnectedSSEUserIds(): string[] {
  return Array.from(clients.keys());
}

export interface SSEEventPayload {
  type: string;
  notificationId?: string;
  all?: boolean;
  id?: string;
  read?: boolean;
  entityType?: string;
  entityId?: string;
  data?: unknown;
  [key: string]: unknown;
}

function enqueueToUser(
  userId: string,
  eventName: string,
  payloadObj: Record<string, unknown>
): boolean {
  const key = userId.toString();
  const userControllers = clients.get(key);
  if (!userControllers || userControllers.size === 0) {
    return false;
  }

  const raw = `event: ${eventName}\ndata: ${JSON.stringify(payloadObj)}\n\n`;
  const bytes = TEXT_ENCODER.encode(raw);
  const staleControllers: ReadableStreamDefaultController[] = [];
  let delivered = 0;

  for (const controller of userControllers) {
    try {
      controller.enqueue(bytes);
      delivered += 1;
    } catch {
      staleControllers.push(controller);
    }
  }

  for (const stale of staleControllers) {
    userControllers.delete(stale);
  }
  if (userControllers.size === 0) {
    clients.delete(key);
  }
  return delivered > 0;
}

/**
 * Send a real-time SSE notification event to all active connections of a specific user.
 */
export function notifyUserViaSSE(userId: string, event: SSEEventPayload) {
  enqueueToUser(userId, "notification", {
    ...event,
    timestamp: Date.now(),
  });
}

/**
 * Publish a real-time Messaging / Call / WebRTC signaling event to a single user.
 */
export function publishCommEvent(userId: string, event: Record<string, unknown>): boolean {
  return enqueueToUser(userId, "comm", event);
}

/**
 * Publish a real-time Messaging / Call / WebRTC signaling event to multiple users,
 * deduplicating userIds and optionally excluding the sender.
 */
export function publishCommEventToMany(
  userIds: string[],
  event: Record<string, unknown>,
  excludeUserId?: string
) {
  const unique = new Set(userIds.map((id) => id.toString()));
  for (const uid of unique) {
    if (excludeUserId && uid === excludeUserId.toString()) continue;
    enqueueToUser(uid, "comm", event);
  }
}

/**
 * Send heartbeat ping to keep connections alive through proxies and browsers.
 */
export function pingSSEUser(userId: string) {
  const key = userId.toString();
  const userControllers = clients.get(key);
  if (!userControllers || userControllers.size === 0) return;

  const bytes = TEXT_ENCODER.encode(`event: ping\ndata: {}\n\n`);
  const stale: ReadableStreamDefaultController[] = [];

  for (const controller of userControllers) {
    try {
      controller.enqueue(bytes);
    } catch {
      stale.push(controller);
    }
  }

  for (const ctrl of stale) {
    userControllers.delete(ctrl);
  }
  if (userControllers.size === 0) {
    clients.delete(key);
  }
}
