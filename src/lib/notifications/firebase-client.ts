import { getToken, Messaging } from "firebase/messaging";
import { getFirebaseMessaging } from "@/lib/firebase";
import { notifyNotificationsChanged } from "@/lib/notifications/notification-events";
import { sanitizeHref } from "@/lib/security-utils";

// Broadcast notification refresh to all tabs and local components
export const broadcastNotificationRefresh = () => {
  notifyNotificationsChanged();
};

export const syncSubscriptionToBackend = async (fcmToken: string) => {
  try {
    const userAgent = navigator.userAgent;
    const platform = navigator.platform;

    console.log('[Firebase] Syncing FCM token to backend');
    await fetch('/api/notifications/sync-subscription', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ fcmToken, userAgent, platform }),
    });
  } catch (err) {
    console.error('[Firebase] Failed to sync FCM token to backend:', err);
  }
};

export const initFirebasePush = async (_userId?: string) => {
  if (typeof window === 'undefined') return;

  try {
    const messaging = await getFirebaseMessaging();
    if (!messaging) return;

    if (typeof window !== "undefined" && "Notification" in window && Notification.permission === 'granted') {
      await registerFirebaseToken(messaging);
    }
  } catch (error) {
    console.error('[Firebase] Error initializing Firebase Push:', error);
  }
};

export const requestPushPermission = async (): Promise<boolean> => {
  if (typeof window === 'undefined') return false;
  
  try {
    const permission = await Notification.requestPermission();
    if (permission === 'granted') {
      const messaging = await getFirebaseMessaging();
      if (messaging) {
        await registerFirebaseToken(messaging);
        return true;
      }
    }
    return false;
  } catch (error) {
    console.error('Error requesting push permission:', error);
    return false;
  }
};

const registerFirebaseToken = async (messaging: Messaging) => {
  try {
    const vapidKey = process.env.NEXT_PUBLIC_FIREBASE_VAPID_KEY;
    
    // Check if service workers are supported in this browser
    if (typeof navigator === "undefined" || !("serviceWorker" in navigator)) {
      console.warn("[Firebase] Service Workers not supported");
      return;
    }

    // Wait up to 5s for serviceWorker.ready, fallback to getRegistrations or registering /sw.js
    let registration: ServiceWorkerRegistration | undefined;
    try {
      registration = await Promise.race([
        navigator.serviceWorker.ready,
        new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), 5000))
      ]);

      if (!registration) {
        const registrations = await navigator.serviceWorker.getRegistrations();
        if (registrations && registrations.length > 0) {
          registration = registrations[0];
        } else {
          registration = await navigator.serviceWorker.register("/sw.js").catch(() => undefined);
        }
      }
    } catch {
      // ignore
    }

    const tokenOptions: { vapidKey?: string; serviceWorkerRegistration?: ServiceWorkerRegistration } = {};
    if (vapidKey) tokenOptions.vapidKey = vapidKey;
    if (registration) tokenOptions.serviceWorkerRegistration = registration;

    const currentToken = await Promise.race([
      getToken(messaging, tokenOptions),
      new Promise<null>((resolve) => setTimeout(() => resolve(null), 8000))
    ]);

    if (currentToken) {
      console.log("[Firebase] Got FCM token:", currentToken.substring(0, 15) + "...");
      await syncSubscriptionToBackend(currentToken);
    } else {
      console.log("[Firebase] Registration token not returned within timeout.");
    }
  } catch (err) {
    console.log("[Firebase] An error occurred while retrieving token:", err);
  }
};

export const checkPushPermission = (): boolean => {
  if (typeof window === 'undefined' || !("Notification" in window)) return false;
  return Notification.permission === 'granted';
};

// Listen for foreground messages
if (typeof window !== 'undefined') {
  getFirebaseMessaging().then((messaging) => {
    if (!messaging) return;

    import('firebase/messaging').then(({ onMessage }) => {
      onMessage(messaging, async (payload) => {
        console.log('[Firebase] Message received in foreground: ', payload);

        // Extract notification data from payload
        const notification = payload.notification || {};
        const data = payload.data || {};

        const title = notification.title || data.title || 'New Notification';
        const body = notification.body || data.body || '';
        const url = data.url || '/dashboard';

        // 1. Show browser/system notification popup if permission granted & user is NOT actively focused on foreground comm
        const safeUrl = sanitizeHref(url) || "/dashboard";
        const isForegroundFocused =
          typeof document !== "undefined" && !document.hidden && document.hasFocus();
        const isCommPush = data.type === "comm_message" || data.type === "comm_call";
        if (
          typeof window !== "undefined" &&
          "Notification" in window &&
          Notification.permission === "granted" &&
          !(isForegroundFocused && isCommPush)
        ) {
          try {
            const notifTag = data.notificationId || data.entityId || "manageo-fg";
            const popup = new Notification(title, {
              body,
              icon: '/icon-192x192.png',
              badge: '/monochrome-icon.png',
              tag: notifTag,
              renotify: true,
              data: { url: safeUrl },
            } as NotificationOptions);
            popup.onclick = (event) => {
              event.preventDefault();
              window.focus();
              if (safeUrl.startsWith("/")) {
                window.location.href = safeUrl;
              } else {
                window.open(safeUrl, "_blank", "noopener,noreferrer");
              }
            };
            console.log('[Firebase] Browser notification shown');
          } catch {
            // Android Chrome PWA requires ServiceWorkerRegistration.showNotification
            if (typeof navigator !== "undefined" && navigator.serviceWorker?.getRegistration) {
              void navigator.serviceWorker
                .getRegistration()
                .then((reg) => {
                  if (!reg) return;
                  return reg.showNotification(title, {
                    body,
                    icon: '/icon-192x192.png',
                    badge: '/monochrome-icon.png',
                    tag: data.notificationId || data.entityId || 'manageo-fg',
                    renotify: true,
                    vibrate: [200, 100, 200],
                    data: { url: safeUrl },
                  } as NotificationOptions);
                })
                .catch((swErr) => {
                  console.error('[Firebase] SW notification fallback failed:', swErr);
                });
            }
          }
        }

        // 2. Trigger immediate real-time revalidation across panel components and tabs
        notifyNotificationsChanged();
      });
    });
  }).catch(console.error);
}
