import { redirect } from "next/navigation";

import { McpTokens } from "@/components/app/mcp-tokens";
import { ProfileForm } from "@/components/app/profile-form";
import { getSiteUrl } from "@/lib/site";
import { createClient } from "@/lib/supabase/server";

export default async function ProfilePage() {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();

  if (!user) {
    redirect("/login");
  }

  const { data: profile } = await supabase
    .from("profiles")
    .select("name, iban, company_id, role, daily_email_reminders")
    .eq("id", user.id)
    .maybeSingle();

  if (!profile) {
    redirect("/onboarding");
  }

  // Firma má jedno společné nastavení na /company
  if (profile.role === "company") {
    redirect("/company");
  }

  const [{ data: company }, { data: tokens }] = await Promise.all([
    supabase
      .from("companies")
      .select("name, invite_code")
      .eq("id", profile.company_id)
      .maybeSingle(),
    supabase
      .from("api_tokens")
      .select("id, name, token_prefix, created_at, last_used_at")
      .eq("user_id", user.id)
      .is("revoked_at", null)
      .order("created_at", { ascending: false }),
  ]);

  return (
    <div className="flex flex-col gap-6">
      <div>
        <h1 className="font-heading text-3xl font-semibold tracking-tight">
          Profil
        </h1>
        <p className="mt-1 text-muted-foreground">
          Upravte jméno, IBAN a upomínky e-mailů pro QR platby.
        </p>
      </div>
      <ProfileForm
        name={profile.name}
        iban={profile.iban}
        dailyEmailReminders={profile.daily_email_reminders !== false}
        inviteCode={company?.invite_code ?? "—"}
        companyName={company?.name ?? "—"}
      />
      <div className="max-w-lg">
        <McpTokens tokens={tokens ?? []} mcpUrl={`${getSiteUrl()}/api/mcp`} />
      </div>
    </div>
  );
}
