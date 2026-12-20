"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";

import {
  confirmPaymentAction,
  markPaymentSentAction,
  reopenEventAction,
} from "@/lib/actions/events";
import { formatCzk } from "@/lib/iban";
import type { SettlementSummary, SettlementTransfer } from "@/lib/settlement";

export type TransferBatchInfo = {
  status: "sent" | "confirmed" | "cancelled";
  amount: number;
  fromName: string;
  toName: string;
  eventCount: number;
};
import { LoadingLink } from "@/components/app/loading-link";
import { PaymentQr } from "@/components/app/payment-qr";
import { SettlementEmails } from "@/components/app/settlement-emails";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";

export function SettlementView({
  summary,
  currentUserId,
  eventId,
  canReopen,
  companyName,
  eventName,
  notifyEmails,
  emailAvailable,
  canManageEmails,
  batches = {},
}: {
  summary: SettlementSummary;
  currentUserId: string;
  eventId: string;
  canReopen: boolean;
  companyName: string;
  eventName: string;
  notifyEmails: boolean;
  emailAvailable: boolean;
  canManageEmails: boolean;
  batches?: Record<string, TransferBatchInfo>;
}) {
  const paymentMessage = `Splitnito - ${companyName} - ${eventName}`;
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [error, setError] = useState<string | null>(null);

  return (
    <div className="flex flex-col gap-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <Badge variant={summary.allPaid ? "secondary" : "outline"}>
          {summary.allPaid ? "Hotovo — vše zaplaceno" : "Čeká se na platby"}
        </Badge>
        {canReopen && !summary.allPaid ? (
          <Button
            variant="outline"
            size="sm"
            loading={pending}
            onClick={() => {
              if (
                !confirm(
                  "Znovu otevřít akci? Doklady a tržby zůstanou uložené. Současné vyúčtování včetně záznamů o platbách se smaže."
                )
              ) {
                return;
              }
              startTransition(async () => {
                const result = await reopenEventAction(eventId);
                if (result.error) setError(result.error);
                else router.refresh();
              });
            }}
          >
            Znovu otevřít akci
          </Button>
        ) : null}
      </div>

      <SettlementEmails
        eventId={eventId}
        notifyEmails={notifyEmails}
        emailAvailable={emailAvailable}
        canManage={canManageEmails}
        allPaid={summary.allPaid}
      />

      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <Stat label="Celkem výdaje" value={formatCzk(summary.totalExpenses)} />
        <Stat label="Celkem tržby" value={formatCzk(summary.totalRevenues)} />
        <Stat
          label="Do vyúčtování"
          value={formatCzk(summary.totalAmount)}
        />
        <Stat label="Stejný podíl" value={formatCzk(summary.averageShare)} />
      </div>

      <section>
        <h3 className="mb-3 text-sm font-medium uppercase tracking-wide text-muted-foreground">
          Přehled uživatelů
        </h3>
        <ul className="divide-y divide-border/70 rounded-xl bg-card ring-1 ring-foreground/10">
          {summary.members.map((m) => (
            <li
              key={m.userId}
              className="flex flex-wrap items-center justify-between gap-2 px-4 py-3"
            >
              <div>
                <p className="font-medium">
                  {m.name}
                  {m.userId === currentUserId ? " (vy)" : ""}
                </p>
                <p className="text-sm text-muted-foreground">
                  Výdaje {formatCzk(m.expenses)}
                  {m.revenues > 0.005
                    ? ` · tržby ${formatCzk(m.revenues)}`
                    : ""}
                  {" → "}
                  {formatCzk(m.paid)}
                </p>
              </div>
              <p
                className={
                  m.balance > 0.005
                    ? "text-sm font-medium text-emerald-700"
                    : m.balance < -0.005
                      ? "text-sm font-medium text-destructive"
                      : "text-sm text-muted-foreground"
                }
              >
                {m.balance > 0.005
                  ? `+${formatCzk(m.balance)}`
                  : m.balance < -0.005
                    ? formatCzk(m.balance)
                    : "Vyrovnáno"}
              </p>
            </li>
          ))}
        </ul>
      </section>

      <section>
        <h3 className="mb-3 text-sm font-medium uppercase tracking-wide text-muted-foreground">
          Platby
        </h3>
        {summary.transfers.length === 0 ? (
          <p className="text-sm text-muted-foreground">
            Všichni jsou vyrovnaní — žádné platby nejsou potřeba.
          </p>
        ) : (
          <ul className="grid gap-4">
            {summary.transfers.map((t) => (
              <TransferCard
                key={t.id}
                transfer={t}
                currentUserId={currentUserId}
                eventId={eventId}
                paymentMessage={paymentMessage}
                batch={t.batchId ? batches[t.batchId] : undefined}
                onChanged={() => router.refresh()}
              />
            ))}
          </ul>
        )}
      </section>

      {error ? (
        <p className="text-sm text-destructive" role="alert">
          {error}
        </p>
      ) : null}
    </div>
  );
}

function TransferCard({
  transfer,
  currentUserId,
  eventId,
  paymentMessage,
  batch,
  onChanged,
}: {
  transfer: SettlementTransfer;
  currentUserId: string;
  eventId: string;
  paymentMessage: string;
  batch?: TransferBatchInfo;
  onChanged: () => void;
}) {
  const [pending, startTransition] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const isDebtor = transfer.fromUserId === currentUserId;
  const isCreditor = transfer.toUserId === currentUserId;
  const confirmed = transfer.status === "confirmed";
  const sent = transfer.status === "sent";
  const canShowQr = !confirmed && isDebtor && Boolean(transfer.toIban);

  function runPaymentAction(action: () => Promise<{ error?: string }>) {
    setError(null);
    startTransition(async () => {
      const result = await action();
      if (result.error) setError(result.error);
      else onChanged();
    });
  }

  return (
    <li className="rounded-xl bg-card p-4 ring-1 ring-foreground/10">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="font-medium">
          {transfer.fromName} → {transfer.toName}: {formatCzk(transfer.amount)}
        </p>
        <div className="flex flex-wrap items-center gap-1.5">
          {transfer.batchId ? (
            <Badge variant="outline">Hromadně</Badge>
          ) : null}
          <Badge variant={confirmed || sent ? "secondary" : "outline"}>
            {confirmed ? "Přijato" : sent ? "Odesláno" : "Čeká na platbu"}
          </Badge>
        </div>
      </div>

      {transfer.batchId ? (
        <BatchNote
          batch={batch}
          confirmed={confirmed}
          involved={isDebtor || isCreditor}
        />
      ) : confirmed ? (
        <p className="mt-3 text-sm text-muted-foreground">
          {isDebtor
            ? "Příjemce potvrdil, že platbu přijal."
            : isCreditor
              ? "Potvrdili jste přijetí této platby."
              : "Platba byla přijata a potvrzena."}
        </p>
      ) : isDebtor ? (
        <div className="mt-3 flex flex-col gap-3">
          {canShowQr ? (
            <PaymentQr
              iban={transfer.toIban!}
              amount={transfer.amount}
              recipientName={transfer.toName}
              message={paymentMessage}
            />
          ) : (
            <p className="text-sm text-muted-foreground">
              Příjemce nemá vyplněný IBAN — požádejte ho o doplnění v profilu.
            </p>
          )}
          {sent ? (
            <p className="text-sm text-muted-foreground">
              Platbu jste označil/a jako odeslanou. Čeká se na potvrzení
              příjemce.
            </p>
          ) : (
            <Button
              className="w-full sm:w-auto sm:self-start"
              loading={pending}
              onClick={() =>
                runPaymentAction(() =>
                  markPaymentSentAction(eventId, transfer.id)
                )
              }
            >
              Označit jako zaplaceno
            </Button>
          )}
        </div>
      ) : isCreditor ? (
        <div className="mt-3">
          {sent ? (
            <Button
              className="w-full sm:w-auto"
              loading={pending}
              onClick={() =>
                runPaymentAction(() =>
                  confirmPaymentAction(eventId, transfer.id)
                )
              }
            >
              Potvrdit přijetí platby
            </Button>
          ) : (
            <p className="text-sm text-muted-foreground">
              Čeká se, až plátce označí platbu jako odeslanou.
            </p>
          )}
        </div>
      ) : (
        <p className="mt-2 text-sm text-muted-foreground">
          {sent
            ? "Plátce označil platbu jako odeslanou; čeká se na potvrzení příjemce."
            : "Platba mezi ostatními členy čeká na odeslání."}
        </p>
      )}

      {!transfer.batchId && !confirmed && !sent && (isDebtor || isCreditor) ? (
        <LoadingLink
          href="/settle"
          spinner="sm"
          className="mt-3 inline-flex text-sm font-medium text-primary underline-offset-4 hover:underline"
        >
          Vyrovnat s {isDebtor ? transfer.toName : transfer.fromName} za více
          akcí najednou →
        </LoadingLink>
      ) : null}

      {error ? <p className="mt-2 text-sm text-destructive">{error}</p> : null}
    </li>
  );
}

function BatchNote({
  batch,
  confirmed,
  involved,
}: {
  batch?: TransferBatchInfo;
  confirmed: boolean;
  involved: boolean;
}) {
  const others =
    batch && batch.eventCount > 1
      ? ` spolu s dalšími akcemi (celkem ${batch.eventCount})`
      : "";
  return (
    <div className="mt-3 rounded-lg bg-accent/40 p-3 text-sm text-muted-foreground">
      <p>
        {confirmed
          ? "Uhrazeno hromadným vyrovnáním"
          : "Zahrnuto v hromadném vyrovnání"}
        {others}
        {batch
          ? `: ${batch.fromName} → ${batch.toName} ${formatCzk(batch.amount)}${
              batch.amount === 0 ? " (čistý zápočet)" : ""
            }.`
          : "."}
        {!confirmed ? " Čeká se na potvrzení příjemce." : ""}
      </p>
      {involved ? (
        <LoadingLink
          href="/settle"
          spinner="sm"
          className="mt-1 inline-flex font-medium text-primary underline-offset-4 hover:underline"
        >
          Detail vyrovnání →
        </LoadingLink>
      ) : null}
    </div>
  );
}

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div className="rounded-xl bg-card p-4 ring-1 ring-foreground/10">
      <p className="text-sm text-muted-foreground">{label}</p>
      <p className="mt-1 text-xl font-semibold tracking-tight">{value}</p>
    </div>
  );
}
