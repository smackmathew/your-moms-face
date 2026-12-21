import { describe, expect, it } from "vitest";
import { clientKey, countRequest } from "../src/ratelimit.js";

describe("countRequest", () => {
  const WINDOW = 600_000;

  it("allows up to the limit within a window, then refuses", () => {
    let w = countRequest(undefined, 1_000, 3, WINDOW);
    expect(w.allowed).toBe(true);
    w = countRequest(w.window, 2_000, 3, WINDOW);
    w = countRequest(w.window, 3_000, 3, WINDOW);
    expect(w).toEqual({ window: { start: 1_000, count: 3 }, allowed: true });
    expect(countRequest(w.window, 4_000, 3, WINDOW).allowed).toBe(false);
  });

  it("starts a new window once the old one has passed", () => {
    const full = { start: 0, count: 50 };
    expect(countRequest(full, WINDOW, 3, WINDOW)).toEqual({ window: { start: WINDOW, count: 1 }, allowed: true });
  });

  it("restarts a window stamped in the future", () => {
    expect(countRequest({ start: 9e12, count: 50 }, 1_000, 3, WINDOW).allowed).toBe(true);
  });
});

describe("clientKey", () => {
  it("hashes the first forwarded address, never storing it raw", () => {
    const k = clientKey("203.0.113.7, 10.0.0.1", "10.0.0.1");
    expect(k).toMatch(/^[0-9a-f]{64}$/);
    expect(k).toBe(clientKey("203.0.113.7", undefined));
    expect(k).not.toContain("203.0.113.7");
  });

  it("falls back to the socket address", () => {
    expect(clientKey(undefined, "198.51.100.2")).toBe(clientKey("198.51.100.2", undefined));
  });
});
