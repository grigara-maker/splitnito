import { notFound } from "next/navigation";

import { EventHeaderMenu } from "@/components/app/event-header-menu";
import { ReceiptsOverview } from "@/components/app/receipts-overview";
import { RevenueForm } from "@/components/app/revenue-form";
import { RevenuesOverview } from "@/components/app/revenues-overview";
import {
  SettlementView,
  type TransferBatchInfo,
} from "@/components/app/settlement-view";
import { Badge } from "@/components/ui/badge";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { getAppSession } from "@/lib/auth/session";
import { isEmailConfigured } from "@/lib/email/config";
import {
  normalizeSettlementSummary,
  type SettlementSummary,
} from "@/lib/settlement";
import { normalizeBulkItems } from "@/lib/bulk-settlement";
import { normalizeReceiptCategory } from "@/lib/receipt-category";
import { createClient } from "@/lib/supabase/server";

export default async function EventPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = await params;
  const { userId, profile } = await getAppSession();
  const supabase = await createClient();

  const { data: event } = await supabase
    .from("events")
    .select("id, name, status, company_id, created_at, notify_emails")
    .eq("id", id)
    .maybeSingle();

  if (!event || event.company_id !== profile.company_id) notFound();

  const isClosed = event.status === "closed";
  const emailAvailable = isEmailConfigured();

  // Jen data potřebná pro první paint — duplicity napříč firmou se donačtou na klientu
  const [receiptsResult, revenuesResult, settlementResult, companyResult] =
    await Promise.all([
      supabase
        .from("receipts")
        .select(
          "id, vendor, total_amount, created_at, purchased_at, user_id, uploader_name, items, category"
        )
        .eq("event_id", id)
        .order("created_at", { ascending: false }),
      supabase
        .from("revenues")
        .select("id, name, amount, created_at, user_id, uploader_name")
        .eq("event_id", id)
        .order("created_at", { ascending: false }),
      isClosed
        ? supabase
            .from("settlements")
            .select("summary_data")
            .eq("event_id", id)
            .maybeSingle()
        : Promise.resolve({ data: null }),
      isClosed
        ? supabase
            .from("companies")
            .select("name")
            .eq("id", event.company_id)
            .maybeSingle()
        : Promise.resolve({ data: null }),
    ]);

  const company = companyResult.data;
  const receiptsRaw = receiptsResult.data;
  const revenuesRaw = revenuesResult.data;

  const resolveName = (uploaderName: string | null | undefined) =>
    uploaderName?.trim() || "Bývalý uživatel";

  const receipts = (receiptsRaw ?? []).map((r) => ({
    id: r.id,
    vendor: r.vendor,
    total_amount: r.total_amount,
    created_at: r.created_at,
    purchased_at: r.purchased_at,
    user_id: r.user_id,
    uploader_name: r.uploader_name,
    items: r.items,
    category: normalizeReceiptCategory(r.category),
    image_url: null as string | null,
    profiles: { name: resolveName(r.uploader_name) },
  }));

  const revenues = (revenuesRaw ?? []).map((r) => ({
    id: r.id,
    name: r.name,
    amount: r.amount,
    created_at: r.created_at,
    user_id: r.user_id,
    uploader_name: r.uploader_name,
    profiles: { name: resolveName(r.uploader_name) },
  }));

  const expenseReceipts = receipts.filter((r) => r.category === "expense");
  const taxReceipts = receipts.filter((r) => r.category === "tax");

  // Okamžité duplicity v rámci této akce; firma se doplní na klientu
  const eventReceiptKeys = receipts.map((r) => ({
    id: r.id,
    vendor: r.vendor,
    totalAmount: Number(r.total_amount),
    purchasedAt: r.purchased_at,
    createdAt: r.created_at,
    eventId: event.id,
    eventName: event.name,
  }));

  const isCompanyAdmin = profile.role === "company";
  let settlement: SettlementSummary | null = null;
  if (settlementResult.data?.summary_data) {
    settlement = normalizeSettlementSummary(settlementResult.data.summary_data);
  }

  const batchIds = [
    ...new Set(
      (settlement?.transfers ?? [])
        .map((t) => t.batchId)
        .filter((id): id is string => Boolean(id))
    ),
  ];
  const batches: Record<string, TransferBatchInfo> = {};
  if (batchIds.length > 0) {
    const { data: rows } = await supabase
      .from("bulk_payments")
      .select("id, status, amount, from_name, to_name, items")
      .in("id", batchIds);
    for (const row of rows ?? []) {
      batches[row.id] = {
        status: row.status,
        amount: Number(row.amount),
        fromName: row.from_name,
        toName: row.to_name,
        eventCount: new Set(normalizeBulkItems(row.items).map((i) => i.eventId))
          .size,
      };
    }
  }

  const waitingPayment = Boolean(
    event.status === "closed" && settlement && !settlement.allPaid
  );
  const archived = Boolean(event.status === "closed" && settlement?.allPaid);

  return (
    <div className="flex flex-col gap-8">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-3">
            <h1 className="font-heading text-3xl font-semibold tracking-tight">
              {event.name}
            </h1>
            <Badge
              variant={
                event.status === "active"
                  ? "secondary"
                  : waitingPayment
                    ? "outline"
                    : "secondary"
              }
            >
              {event.status === "active"
                ? "Aktivní"
                : waitingPayment
                  ? "Čeká na platby"
                  : archived
                    ? "Hotovo"
                    : "Uzavřená"}
            </Badge>
          </div>
          <p className="mt-1 text-muted-foreground">
            Přehled dokladů, daní a poplatků, tržeb a vyúčtování ve Splitnito.
          </p>
        </div>
        <div className="shrink-0 pt-1">
          <EventHeaderMenu
            eventId={event.id}
            eventName={event.name}
            canClose={event.status === "active"}
            emailAvailable={emailAvailable}
          />
        </div>
      </div>

      <section className="flex flex-col gap-4">
        <h2 className="text-sm font-medium uppercase tracking-wide text-muted-foreground">
          Doklady
        </h2>
        <ReceiptsOverview
          receipts={expenseReceipts}
          companyReceipts={eventReceiptKeys}
          eventId={event.id}
          currentUserId={userId}
          isCompanyAdmin={isCompanyAdmin}
          eventActive={event.status === "active"}
          loadCompanyDuplicates
          showAddForm={event.status === "active" && !isCompanyAdmin}
        />
      </section>

      <section className="flex flex-col gap-4">
        <h2 className="text-sm font-medium uppercase tracking-wide text-muted-foreground">
          Daně a poplatky
        </h2>
        <ReceiptsOverview
          receipts={taxReceipts}
          companyReceipts={eventReceiptKeys}
          eventId={event.id}
          currentUserId={userId}
          isCompanyAdmin={isCompanyAdmin}
          eventActive={event.status === "active"}
          loadCompanyDuplicates
          showAddForm={event.status === "active" && !isCompanyAdmin}
          category="tax"
        />
      </section>

      <section className="flex flex-col gap-4">
        <h2 className="text-sm font-medium uppercase tracking-wide text-muted-foreground">
          Tržby
        </h2>
        <RevenuesOverview
          revenues={revenues}
          eventId={event.id}
          currentUserId={userId}
          isCompanyAdmin={isCompanyAdmin}
          eventActive={event.status === "active"}
        />
      </section>

      {event.status === "active" && !isCompanyAdmin ? (
        <Card>
          <CardHeader>
            <CardTitle>Přidat tržby</CardTitle>
            <CardDescription>
              Kdo si bere tržbu domů, zapište název a částku — odečte se ve
              vyúčtování (výdaje − tržby).
            </CardDescription>
          </CardHeader>
          <CardContent>
            <RevenueForm eventId={event.id} />
          </CardContent>
        </Card>
      ) : null}

      {event.status === "active" && isCompanyAdmin ? (
        <p className="text-sm text-muted-foreground">
          Jako správce firmy vidíte všechny doklady a tržby a můžete je upravit
          nebo smazat. Přidávat je mohou jen uživatelé.
        </p>
      ) : null}

      {settlement ? (
        <section className="flex flex-col gap-4">
          <h2 className="text-sm font-medium uppercase tracking-wide text-muted-foreground">
            Vyúčtování
          </h2>
          <SettlementView
            summary={settlement}
            currentUserId={userId}
            eventId={event.id}
            canReopen={isCompanyAdmin && isClosed && !settlement.allPaid}
            companyName={company?.name ?? "firma"}
            eventName={event.name}
            notifyEmails={event.notify_emails !== false}
            emailAvailable={emailAvailable}
            canManageEmails={isCompanyAdmin}
            batches={batches}
          />
        </section>
      ) : null}
    </div>
  );
}
