import { createHash } from "node:crypto";

/** One visitor's request count in the current fixed window. */
export interface Window {
  start: number; // ms since epoch
  count: number;
}

/**
 * Counts one more request against a fixed window. Returns the window to store and whether the
 * request is allowed. A window older than `windowMs` starts over.
 */
export function countRequest(
  current: Window | undefined,
  now: number,
  limit: number,
  windowMs: number,
): { window: Window; allowed: boolean } {
  const fresh = !current || now - current.start >= windowMs || now < current.start;
  const window = fresh ? { start: now, count: 1 } : { start: current.start, count: current.count + 1 };
  return { window, allowed: window.count <= limit };
}

/**
 * The client's address as Firebase Hosting reports it: the first entry of X-Forwarded-For.
 * Stored only as a hash, so the database never holds raw IP addresses.
 */
export function clientKey(forwardedFor: string | undefined, fallbackIp: string | undefined): string {
  const ip = (forwardedFor?.split(",")[0] ?? "").trim() || fallbackIp || "unknown";
  return createHash("sha256").update(ip).digest("hex");
}
