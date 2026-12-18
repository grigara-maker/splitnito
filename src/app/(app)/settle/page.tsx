import {
  BulkSettlement,
  type BulkPaymentView,
} from "@/components/app/bulk-settlement";
import { getAppSession } from "@/lib/auth/session";
import {
  buildCounterpartyBalances,
  buildPairBalances,
  collectOpenTransfers,
  normalizeBulkItems,
  verifyBulkItems,
} from "@/lib/bulk-settlement";
import { normalizeSettlementSummary } from "@/lib/settlement";
import { createClient } from "@/lib/supabase/server";

export default async function SettlePage() {
  const { userId, profile } = await getAppSession();
  const supabase = await createClient();
  const isCompanyAdmin = profile.role === "company";

  const [{ data: events }, { data: profiles }, bulkResult] = await Promise.all([
    supabase
      .from("events")
      .select("id, name")
      .eq("company_id", profile.company_id)
      .eq("status", "closed"),
    supabase
      .from("profiles")
      .select("id, name, iban")
      .eq("company_id", profile.company_id),
    supabase
      .from("bulk_payments")
      .select("*")
      .eq("company_id", profile.company_id)
      .order("created_at", { ascending: false })
      .limit(100),
  ]);

  const migrationMissing = Boolean(bulkResult.error);
  const eventName = new Map((events ?? []).map((e) => [e.id, e.name]));
  const eventIds = [...eventName.keys()];

  const { data: settlements } =
    eventIds.length > 0
      ? await supabase
          .from("settlements")
          .select("id, event_id, closed_at, summary_data")
          .in("event_id", eventIds)
      : { data: [] };

  const open = collectOpenTransfers(
    (settlements ?? []).map((s) => ({
      settlementId: s.id,
      eventId: s.event_id,
      eventName: eventName.get(s.event_id) ?? "Akce",
      closedAt: s.closed_at,
      summary: normalizeSettlementSummary(s.summary_data),
    }))
  );

  const profileMap = new Map(
    (profiles ?? []).map((p) => [p.id, { name: p.name, iban: p.iban }])
  );

  const payments: BulkPaymentView[] = (bulkResult.data ?? [])
    .filter(
      (p) =>
        isCompanyAdmin || p.from_user_id === userId || p.to_user_id === userId
    )
    .map((p) => {
      const items = normalizeBulkItems(p.items);
      const amount = Number(p.amount);
      return {
        id: p.id,
        fromUserId: p.from_user_id,
        toUserId: p.to_user_id,
        fromName: p.from_name,
        toName: p.to_name,
        toIban: (p.to_user_id && profileMap.get(p.to_user_id)?.iban) || p.to_iban,
        amount,
        status: p.status,
        createdAt: p.created_at,
        confirmedAt: p.confirmed_at,
        cancelledAt: p.cancelled_at,
        verified: p.from_user_id
          ? verifyBulkItems(p.from_user_id, items, amount)
          : false,
        items: items.map((i) => ({
          eventId: i.eventId,
          eventName: eventName.get(i.eventId) ?? i.eventName,
          fromUserId: i.fromUserId,
          toUserId: i.toUserId,
          amount: i.amount,
        })),
      };
    });

  return (
    <div className="flex flex-col gap-8">
      <div>
        <h1 className="font-heading text-3xl font-semibold tracking-tight">
          Vyrovnání
        </h1>
        <p className="mt-1 max-w-2xl text-muted-foreground">
          {isCompanyAdmin
            ? "Přehled otevřených plateb mezi uživateli napříč akcemi a hromadných vyrovnání."
            : "Vyrovnejte se s kolegou za více akcí jednou platbou. Vzájemné dluhy se automaticky započtou a platby se propíšou do každé akce."}
        </p>
      </div>

      {migrationMissing ? (
        <p className="rounded-xl bg-destructive/10 p-4 text-sm text-destructive">
          Hromadné vyrovnání ještě není v databázi zapnuté. Spusťte SQL{" "}
          <code>supabase/migration_bulk_payments.sql</code> v Supabase SQL
          Editoru.
        </p>
      ) : null}

      <BulkSettlement
        currentUserId={userId}
        isCompanyAdmin={isCompanyAdmin}
        counterparties={
          isCompanyAdmin
            ? []
            : buildCounterpartyBalances(userId, open, profileMap)
        }
        pairs={isCompanyAdmin ? buildPairBalances(open) : []}
        payments={payments}
        disabled={migrationMissing}
      />
    </div>
  );
}
