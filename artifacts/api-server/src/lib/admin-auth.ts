/**
 * Admin Authentication Middleware
 *
 * Protects administrative endpoints (ingest, backtest, walk-forward, etc.).
 * Accepts either:
 *   - the shared ADMIN_API_KEY (`x-admin-key` header or `Authorization: Bearer <key>`), or
 *   - a signed-in Supabase user whose `profiles.role` is `admin` (or who is
 *     listed in ADMIN_USER_IDS), verified against Supabase Auth.
 *
 * If ADMIN_API_KEY is NOT set (local development), requests are allowed and a
 * warning is logged once at startup.
 */

import type { Request, Response, NextFunction } from "express";
import { sql } from "drizzle-orm";
import { db } from "@workspace/db";
import { logger } from "./logger";

let warned = false;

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
const tokenCache = new Map<string, { isAdmin: boolean; expiresAt: number }>();

async function isAdminAccessToken(token: string): Promise<boolean> {
  const cached = tokenCache.get(token);
  if (cached && cached.expiresAt > Date.now()) return cached.isAdmin;

  let isAdmin = false;
  try {
    const response = await fetch(`${SUPABASE_URL}/auth/v1/user`, {
      headers: {
        apikey: SUPABASE_ANON_KEY,
        Authorization: `Bearer ${token}`,
      },
    });
    if (response.ok) {
      const user = (await response.json()) as { id?: string };
      if (user.id) {
        const adminIds = (process.env.ADMIN_USER_IDS ?? "")
          .split(",")
          .map((id) => id.trim())
          .filter(Boolean);
        if (adminIds.includes(user.id)) {
          isAdmin = true;
        } else {
          const result = await db.execute(
            sql`select role from profiles where id::text = ${user.id} limit 1`,
          );
          isAdmin = (result.rows as { role?: string }[])[0]?.role === "admin";
        }
      }
    }
  } catch (error) {
    logger.warn({ error }, "Failed to verify Supabase admin token");
  }

  if (tokenCache.size > 100) tokenCache.clear();
  tokenCache.set(token, { isAdmin, expiresAt: Date.now() + TOKEN_CACHE_TTL_MS });
  return isAdmin;
}

export async function requireAdmin(req: Request, res: Response, next: NextFunction): Promise<void> {
  const adminKey = process.env.ADMIN_API_KEY;

  if (!adminKey) {
    if (!warned) {
      logger.warn("ADMIN_API_KEY is not set — administrative endpoints are unprotected (development mode)");
      warned = true;
    }
    next();
    return;
  }

  const authHeader = req.headers.authorization;
  const bearer = authHeader?.startsWith("Bearer ") ? authHeader.slice(7) : undefined;
  const headerKey = req.headers["x-admin-key"];
  const keyCandidate = typeof headerKey === "string" ? headerKey : bearer;

  if (keyCandidate === adminKey || bearer === adminKey) {
    next();
    return;
  }

  if (bearer && (await isAdminAccessToken(bearer))) {
    next();
    return;
  }

  logger.warn({ url: req.url, method: req.method }, "Rejected unauthenticated admin request");
  res.status(401).json({ error: "Authentication required for administrative endpoints" });
}
