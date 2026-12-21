/**
 * User authentication for API endpoints: verifies the caller's Supabase
 * access token against Supabase Auth and attaches the user id to the request.
 * The admin variant lives in admin-auth.ts (which additionally checks roles).
 */

import type { NextFunction, Request, Response } from "express";
import { logger } from "./logger";

const SUPABASE_URL = (
  process.env.SUPABASE_URL ?? "https://odklezlqnvhfifyuqxsg.supabase.co"
).replace(/\/$/, "");

// Publishable (anon) key — already shipped to the browser; used only to call
// Supabase Auth's /user endpoint to verify the caller's access token.
const SUPABASE_ANON_KEY =
  process.env.SUPABASE_ANON_KEY ??
  process.env.SUPABASE_PUBLISHABLE_KEY ??
  "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6Im9ka2xlemxxbnZoZmlmeXVxeHNnIiwicm9sZSI6ImFub24iLCJpYXQiOjE3OTc0Nzg3ODUsImV4cCI6MjExMzA1NDc4NX0.XDQ__tSGb8rKBfEwB_GeI-YYPD2EsgmozjAZBnjoo4o";

const TOKEN_CACHE_TTL_MS = 60_000;
const userCache = new Map<string, { userId: string | null; expiresAt: number }>();

export async function getUserIdFromToken(token: string): Promise<string | null> {
  const cached = userCache.get(token);
  if (cached && cached.expiresAt > Date.now()) return cached.userId;

  let userId: string | null = null;
  try {
    const response = await fetch(`${SUPABASE_URL}/auth/v1/user`, {
      headers: {
        apikey: SUPABASE_ANON_KEY,
        Authorization: `Bearer ${token}`,
      },
    });
    if (response.ok) {
      const user = (await response.json()) as { id?: string };
      if (typeof user.id === "string" && user.id) userId = user.id;
    }
  } catch (error) {
    logger.warn({ error }, "Failed to verify Supabase user token");
  }

  if (userCache.size > 100) userCache.clear();
  userCache.set(token, { userId, expiresAt: Date.now() + TOKEN_CACHE_TTL_MS });
  return userId;
}

export async function requireUser(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  const authHeader = req.headers.authorization;
  const bearer = authHeader?.startsWith("Bearer ") ? authHeader.slice(7) : undefined;

  if (!bearer) {
    res.status(401).json({ error: "Sign in required" });
    return;
  }

  const userId = await getUserIdFromToken(bearer);
  if (!userId) {
    res.status(401).json({ error: "Invalid or expired session" });
    return;
  }

  req.userId = userId;
  next();
}

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      userId?: string;
    }
  }
}
