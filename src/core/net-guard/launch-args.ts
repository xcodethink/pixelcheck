import { currentNetGuard } from "./scope.js";

/**
 * Chromium flags for a browser launched inside a guarded call. WebRTC sends
 * STUN and TURN over UDP, which no HTTP proxy carries, so a page could send
 * UDP to any address past the guard; this keeps WebRTC to what the proxy
 * carries. Empty outside a guard scope.
 */
export function guardLaunchArgs(): string[] {
  return currentNetGuard() ? ["--force-webrtc-ip-handling-policy=disable_non_proxied_udp"] : [];
}
