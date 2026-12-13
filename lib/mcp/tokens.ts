import { createHash, randomBytes } from "node:crypto";

import { createServiceClient } from "@/lib/supabase/admin";
import type { Profile } from "@/lib/types/database";

export const TOKEN_PREFIX = "spl_";

/** Nový token: `spl_` + 32 náhodných bajtů (base64url). */
export function generateApiToken(): {
  token: string;
  hash: string;
  prefix: string;
} {
  const token = TOKEN_PREFIX + randomBytes(32).toString("base64url");
  return { token, hash: hashApiToken(token), prefix: token.slice(0, 10) };
}

export function hashApiToken(token: string): string {
  return createHash("sha256").update(token.trim()).digest("hex");
}

export type McpAuth = {
  tokenId: string;
  profile: Profile;
};

/**
 * Token z hlavičky `Authorization: Bearer …` nebo z `?token=` (pro klienty,
 * kteří neumí vlastní hlavičky — např. vlastní konektor v Claude aplikaci).
 */
export function readTokenFromRequest(request: Request): string | null {
  const header = request.headers.get("authorization") ?? "";
  const m = header.match(/^Bearer\s+(.+)$/i);
  if (m?.[1]?.trim()) return m[1].trim();

  const fromQuery = new URL(request.url).searchParams.get("token");
  return fromQuery?.trim() || null;
}

export async function authenticateApiToken(
  token: string
): Promise<McpAuth | null> {
  if (!token.startsWith(TOKEN_PREFIX)) return null;

  const admin = createServiceClient();
  if (!admin) return null;

  const { data: row } = await admin
    .from("api_tokens")
    .select("id, user_id, revoked_at, last_used_at")
    .eq("token_hash", hashApiToken(token))
    .maybeSingle();

  if (!row || row.revoked_at) return null;

  const { data: profile } = await admin
    .from("profiles")
    .select("*")
    .eq("id", row.user_id)
    .maybeSingle();

  if (!profile) return null;

  // last_used_at stačí s minutovou přesností — šetří zápisy při sérii volání.
  const lastUsed = row.last_used_at ? Date.parse(row.last_used_at) : 0;
  if (Date.now() - lastUsed > 60_000) {
    await admin
      .from("api_tokens")
      .update({ last_used_at: new Date().toISOString() })
      .eq("id", row.id);
  }

  return { tokenId: row.id, profile };
}
