"use server";

import { revalidatePath } from "next/cache";

import { generateApiToken } from "@/lib/mcp/tokens";
import { createClient } from "@/lib/supabase/server";

export type ApiTokenState = {
  error?: string;
  /** Plný token — ukáže se jen jednou hned po vytvoření. */
  token?: string;
};

const MAX_ACTIVE_TOKENS = 10;

export async function createApiTokenAction(
  _prev: ApiTokenState,
  formData: FormData
): Promise<ApiTokenState> {
  const name = String(formData.get("name") ?? "").trim().slice(0, 80) || "Claude";

  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return { error: "Nejste přihlášeni." };

  const { count } = await supabase
    .from("api_tokens")
    .select("id", { count: "exact", head: true })
    .eq("user_id", user.id)
    .is("revoked_at", null);
  if ((count ?? 0) >= MAX_ACTIVE_TOKENS) {
    return { error: `Můžete mít nejvýš ${MAX_ACTIVE_TOKENS} aktivních tokenů. Nejdřív nějaký zrušte.` };
  }

  const { token, hash, prefix } = generateApiToken();
  const { error } = await supabase.from("api_tokens").insert({
    user_id: user.id,
    name,
    token_hash: hash,
    token_prefix: prefix,
  });
  if (error) return { error: error.message };

  revalidatePath("/profile");
  return { token };
}

export async function revokeApiTokenAction(tokenId: string): Promise<{ error?: string }> {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return { error: "Nejste přihlášeni." };

  const { error } = await supabase
    .from("api_tokens")
    .update({ revoked_at: new Date().toISOString() })
    .eq("id", tokenId)
    .eq("user_id", user.id);
  if (error) return { error: error.message };

  revalidatePath("/profile");
  return {};
}
