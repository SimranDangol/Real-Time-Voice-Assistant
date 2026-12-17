import jwt from "jsonwebtoken";
import type { Request, Response } from "express";
import { logger } from "./logger.js";
import { getConfig } from "./config.js";

const WS_TOKEN_EXPIRY_SECONDS = 600; // 10 minutes
const USER_SESSION_EXPIRY_SECONDS = 60 * 60 * 24 * 7; // 7 days
export const SESSION_COOKIE_NAME = "va_session";

/** JWT signing secret comes exclusively from validated config (JWT_SECRET). */
function getJwtSecret(): string {
  return getConfig().jwtSecret;
}

/** Fails fast at startup if JWT/auth configuration is invalid. */
export function validateAuthConfig(): void {
  const secret = getJwtSecret();
  if (secret.length < 32) {
    throw new Error("JWT_SECRET must be at least 32 characters");
  }
}

// ── WebSocket short-lived token (binds WS connection to a session) ────────────
export interface WsTokenPayload {
  sessionId: string;
  userId: string;
  ip: string;
  iat?: number;
  exp?: number;
}

export function issueWsToken(
  sessionId: string,
  userId: string,
  ip: string,
): { token: string; expiresIn: number } {
  const token = jwt.sign({ sessionId, userId, ip, kind: "ws" }, getJwtSecret(), {
    expiresIn: WS_TOKEN_EXPIRY_SECONDS,
  });
  return { token, expiresIn: WS_TOKEN_EXPIRY_SECONDS };
}

export function verifyWsToken(token: string): WsTokenPayload | null {
  try {
    const decoded = jwt.verify(token, getJwtSecret()) as WsTokenPayload & { kind?: string };
    if (decoded.kind !== "ws" || !decoded.sessionId || !decoded.userId) return null;
    return decoded;
  } catch (err) {
    logger.warn({ err: err instanceof Error ? err.message : String(err) }, "WS JWT verification failed");
    return null;
  }
}

// Backward-compatible aliases used by existing code paths.
export type TokenPayload = WsTokenPayload;
export function issueToken(sessionId: string, ip: string, userId = "anonymous"): { token: string; expiresIn: number } {
  return issueWsToken(sessionId, userId, ip);
}
export function verifyToken(token: string): WsTokenPayload | null {
  return verifyWsToken(token);
}

// ── User session cookie (login) ───────────────────────────────────────────────
export interface UserSessionPayload {
  userId: string;
  email: string;
  iat?: number;
  exp?: number;
}

export function issueUserSession(userId: string, email: string): string {
  return jwt.sign({ userId, email, kind: "user" }, getJwtSecret(), {
    expiresIn: USER_SESSION_EXPIRY_SECONDS,
  });
}

export function verifyUserSession(token: string): UserSessionPayload | null {
  try {
    const decoded = jwt.verify(token, getJwtSecret()) as UserSessionPayload & { kind?: string };
    if (decoded.kind !== "user" || !decoded.userId || !decoded.email) return null;
    return decoded;
  } catch {
    return null;
  }
}

function parseCookieHeader(header: string | undefined): Record<string, string> {
  if (!header) return {};
  const out: Record<string, string> = {};
  for (const part of header.split(";")) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const value = part.slice(idx + 1).trim();
    if (key) out[key] = decodeURIComponent(value);
  }
  return out;
}

export function readUserSession(req: Request): UserSessionPayload | null {
  const cookies = parseCookieHeader(req.headers.cookie);
  const token = cookies[SESSION_COOKIE_NAME];
  if (!token) return null;
  return verifyUserSession(token);
}

export function setUserSessionCookie(res: Response, token: string): void {
  const secure = getConfig().nodeEnv === "production";
  const sameSite: "none" | "lax" = secure ? "none" : "lax";
  res.cookie(SESSION_COOKIE_NAME, token, {
    httpOnly: true,
    sameSite,
    secure,
    path: "/",
    maxAge: USER_SESSION_EXPIRY_SECONDS * 1000,
  });
}

export function clearUserSessionCookie(res: Response): void {
  const secure = getConfig().nodeEnv === "production";
  const sameSite: "none" | "lax" = secure ? "none" : "lax";
  res.clearCookie(SESSION_COOKIE_NAME, {
    httpOnly: true,
    sameSite,
    secure,
    path: "/",
  });
}
