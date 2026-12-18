"use client";

import { useMemo, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { ArrowRight, CheckCircle2, ShieldCheck } from "lucide-react";

import {
  cancelBulkPaymentAction,
  confirmBulkPaymentAction,
  createBulkPaymentAction,
} from "@/lib/actions/bulk-payments";
import {
  bulkPaymentMessage,
  fromCents,
  sumLines,
  type CounterpartyBalance,
  type PairBalance,
} from "@/lib/bulk-settlement";
import { formatCzk } from "@/lib/iban";
import { cn } from "@/lib/utils";
import { LoadingLink } from "@/components/app/loading-link";
import { PaymentQr } from "@/components/app/payment-qr";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";

export type BulkPaymentView = {
  id: string;
  fromUserId: string | null;
  toUserId: string | null;
  fromName: string;
  toName: string;
  toIban: string | null;
  amount: number;
  status: "sent" | "confirmed" | "cancelled";
  createdAt: string;
  confirmedAt: string | null;
  cancelledAt: string | null;
  verified: boolean;
  items: {
    eventId: string;
    eventName: string;
    fromUserId: string;
    toUserId: string;
    amount: number;
  }[];
};

const czk = (cents: number) => formatCzk(fromCents(cents));

export function BulkSettlement({
  currentUserId,
  isCompanyAdmin,
  counterparties,
  pairs,
  payments,
  disabled,
}: {
  currentUserId: string;
  isCompanyAdmin: boolean;
  counterparties: CounterpartyBalance[];
  pairs: PairBalance[];
  payments: BulkPaymentView[];
  disabled: boolean;
}) {
  const toConfirm = payments.filter(
    (p) => p.status === "sent" && p.toUserId === currentUserId
  );
  const awaiting = payments.filter(
    (p) =>
      p.status === "sent" &&
      (isCompanyAdmin || p.fromUserId === currentUserId)
  );
  const history = payments.filter((p) => p.status !== "sent");

  return (
    <div className="flex flex-col gap-8">
      {toConfirm.length > 0 ? (
        <Section title="Čeká na vaše potvrzení">
          {toConfirm.map((p) => (
            <PaymentCard
              key={p.id}
              payment={p}
              currentUserId={currentUserId}
              disabled={disabled}
            />
          ))}
        </Section>
      ) : null}

      {awaiting.length > 0 ? (
        <Section title="Odesláno — čeká na příjemce">
          {awaiting.map((p) => (
            <PaymentCard
              key={p.id}
              payment={p}
              currentUserId={currentUserId}
              disabled={disabled || isCompanyAdmin}
            />
          ))}
        </Section>
      ) : null}

      {isCompanyAdmin ? (
        <Section title="Otevřené platby mezi uživateli">
          {pairs.length === 0 ? (
            <Empty>Žádné otevřené platby — všichni jsou vyrovnaní.</Empty>
          ) : (
            <ul className="divide-y divide-border/70 rounded-xl bg-card ring-1 ring-foreground/10">
              {pairs.map((p) => (
                <li
                  key={`${p.fromUserId}:${p.toUserId}`}
                  className="flex flex-wrap items-center justify-between gap-2 px-4 py-3"
                >
                  <div>
                    <p className="flex items-center gap-1.5 font-medium">
                      {p.fromName} <ArrowRight className="size-3.5" />{" "}
                      {p.toName}
                    </p>
                    <p className="text-sm text-muted-foreground">
                      {p.eventCount}{" "}
                      {p.eventCount === 1 ? "akce" : p.eventCount < 5 ? "akce" : "akcí"}
                      {p.grossCents !== p.netCents
                        ? ` · bez započtení ${czk(p.grossCents)}`
                        : ""}
                    </p>
                  </div>
                  <p className="font-semibold">
                    {p.netCents === 0 ? "Započteno na 0" : czk(p.netCents)}
                  </p>
                </li>
              ))}
            </ul>
          )}
        </Section>
      ) : (
        <Section title="Otevřené vyrovnání">
          {counterparties.length === 0 ? (
            <Empty>
              Nemáte žádné čekající platby. Až se uzavře akce, objeví se tu
              přehled, s kým se máte vyrovnat.
            </Empty>
          ) : (
            counterparties.map((c) => (
              <CounterpartyCard
                key={c.userId}
                balance={c}
                disabled={disabled}
              />
            ))
          )}
        </Section>
      )}

      {history.length > 0 ? (
        <Section title="Historie hromadných vyrovnání">
          {history.map((p) => (
            <PaymentCard
              key={p.id}
              payment={p}
              currentUserId={currentUserId}
              disabled
              compact
            />
          ))}
        </Section>
      ) : null}
    </div>
  );
}

function CounterpartyCard({
  balance,
  disabled,
}: {
  balance: CounterpartyBalance;
  disabled: boolean;
}) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState<string | null>(null);
  const [excluded, setExcluded] = useState<Set<string>>(() => new Set());

  const lineKey = (l: { settlementId: string; transferId: string }) =>
    `${l.settlementId}:${l.transferId}`;

  const selected = useMemo(
    () => balance.lines.filter((l) => !excluded.has(lineKey(l))),
    [balance.lines, excluded]
  );
  const totals = sumLines(selected);
  const net = totals.netCents;
  const youPay = net > 0;
  const pureOffset = net === 0 && selected.length > 0;
  const canAct = !disabled && selected.length > 0 && net >= 0;
  const hasOffset = totals.youOweCents > 0 && totals.theyOweCents > 0;

  function toggle(key: string) {
    setExcluded((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }

  function submit() {
    const eventsCount = new Set(selected.map((l) => l.eventId)).size;
    const question = pureOffset
      ? `Započíst vzájemné platby s ${balance.name} (${eventsCount} ${pluralAkce(eventsCount)}) bez převodu peněz? ${balance.name} to ještě potvrdí.`
      : `Potvrzujete, že jste poslali ${czk(net)} na účet ${balance.name}? Platby v ${eventsCount} ${pluralAkce(eventsCount, true)} se označí jako odeslané a ${balance.name} je potvrdí po připsání.`;
    if (!confirm(question)) return;

    setError(null);
    setSuccess(null);
    startTransition(async () => {
      const result = await createBulkPaymentAction({
        counterpartyId: balance.userId,
        items: selected.map((l) => ({
          settlementId: l.settlementId,
          transferId: l.transferId,
          eventId: l.eventId,
        })),
        expectedCents: net,
      });
      if (result.error) setError(result.error);
      else {
        setSuccess(result.success ?? null);
        setExcluded(new Set());
      }
      router.refresh();
    });
  }

  return (
    <article className="overflow-hidden rounded-xl bg-card ring-1 ring-foreground/10">
      <header className="flex flex-wrap items-start justify-between gap-3 px-4 pt-4">
        <div>
          <p className="font-heading text-lg font-semibold">{balance.name}</p>
          <p className="text-sm text-muted-foreground">
            {balance.lines.length}{" "}
            {balance.lines.length === 1 ? "otevřená platba" : balance.lines.length < 5 ? "otevřené platby" : "otevřených plateb"}
          </p>
        </div>
        <div className="text-right">
          <p className="text-xs uppercase tracking-wide text-muted-foreground">
            {youPay ? "Posíláte" : net < 0 ? "Dostanete" : "Výsledek"}
          </p>
          <p
            className={cn(
              "font-heading text-2xl font-semibold tracking-tight",
              youPay
                ? "text-destructive"
                : net < 0
                  ? "text-emerald-700"
                  : "text-foreground"
            )}
          >
            {net === 0 ? czk(0) : czk(Math.abs(net))}
          </p>
        </div>
      </header>

      <ul className="mt-3 divide-y divide-border/60 border-y border-border/60">
        {balance.lines.map((l) => {
          const key = lineKey(l);
          const on = !excluded.has(key);
          return (
            <li key={key} className="flex items-center gap-3 px-4 py-2.5">
              <input
                type="checkbox"
                className="size-4 accent-primary"
                checked={on}
                onChange={() => toggle(key)}
                aria-label={`Zahrnout akci ${l.eventName}`}
                disabled={pending}
              />
              <div className={cn("min-w-0 flex-1", !on && "opacity-50")}>
                <LoadingLink
                  href={`/events/${l.eventId}`}
                  spinner="sm"
                  prefetch={false}
                  className="truncate font-medium hover:underline"
                >
                  {l.eventName}
                </LoadingLink>
                <p className="text-xs text-muted-foreground">
                  {l.signedCents > 0
                    ? `Vy → ${balance.name}`
                    : `${balance.name} → vy`}
                  {" · uzavřeno "}
                  {new Date(l.closedAt).toLocaleDateString("cs-CZ")}
                </p>
              </div>
              <p
                className={cn(
                  "shrink-0 font-mono text-sm tabular-nums",
                  !on && "line-through opacity-50",
                  l.signedCents > 0 ? "text-destructive" : "text-emerald-700"
                )}
              >
                {l.signedCents > 0 ? "+" : "−"}
                {czk(Math.abs(l.signedCents))}
              </p>
            </li>
          );
        })}
      </ul>

      <dl className="grid gap-1 px-4 py-3 text-sm">
        <Row label="Vy platíte" value={czk(totals.youOweCents)} />
        <Row
          label={`${balance.name} platí vám${hasOffset ? " (započte se)" : ""}`}
          value={`− ${czk(totals.theyOweCents)}`}
        />
        <div className="mt-1 flex items-center justify-between border-t border-border/60 pt-2 font-medium">
          <dt>
            {youPay
              ? `Vy → ${balance.name}`
              : net < 0
                ? `${balance.name} → vy`
                : "Čistý zápočet"}
          </dt>
          <dd className="font-mono tabular-nums">{czk(Math.abs(net))}</dd>
        </div>
        <p className="mt-1 flex items-center gap-1.5 text-xs text-muted-foreground">
          <ShieldCheck className="size-3.5 text-emerald-700" />
          {czk(totals.youOweCents)} − {czk(totals.theyOweCents)} ={" "}
          {net < 0 ? "−" : ""}
          {czk(Math.abs(net))} · počítáno v haléřích a znovu ověřeno v databázi
          při uložení
        </p>
      </dl>

      <div className="flex flex-col gap-3 bg-accent/20 px-4 py-4">
        {selected.length === 0 ? (
          <p className="text-sm text-muted-foreground">
            Vyberte alespoň jednu akci.
          </p>
        ) : youPay ? (
          <>
            {balance.iban ? (
              <PaymentQr
                iban={balance.iban}
                amount={fromCents(net)}
                recipientName={balance.name}
                message={bulkPaymentMessage(selected.map((l) => l.eventName))}
              />
            ) : (
              <p className="text-sm text-muted-foreground">
                {balance.name} nemá vyplněný IBAN — požádejte o doplnění v
                profilu.
              </p>
            )}
            <Button
              className="w-full sm:w-auto sm:self-start"
              loading={pending}
              disabled={!canAct}
              onClick={submit}
            >
              <CheckCircle2 />
              Zaplaceno — označit {czk(net)}
            </Button>
          </>
        ) : pureOffset ? (
          <>
            <p className="text-sm text-muted-foreground">
              Vzájemné platby se přesně vyruší — nikdo nic neposílá. Stačí
              zápočet zaznamenat a {balance.name} ho potvrdí.
            </p>
            <Button
              className="w-full sm:w-auto sm:self-start"
              loading={pending}
              disabled={!canAct}
              onClick={submit}
            >
              Započíst bez platby
            </Button>
          </>
        ) : (
          <p className="text-sm text-muted-foreground">
            Po započtení vám {balance.name} pošle{" "}
            <span className="font-medium text-foreground">
              {czk(Math.abs(net))}
            </span>
            . Až to označí, potvrdíte přijetí tady nahoře. Chcete platit jen
            svou část? Odškrtněte akce, kde dluží {balance.name}.
          </p>
        )}
        {error ? (
          <p className="text-sm text-destructive" role="alert">
            {error}
          </p>
        ) : null}
        {success ? (
          <p className="text-sm text-emerald-700" role="status">
            {success}
          </p>
        ) : null}
      </div>
    </article>
  );
}

function PaymentCard({
  payment,
  currentUserId,
  disabled,
  compact = false,
}: {
  payment: BulkPaymentView;
  currentUserId: string;
  disabled: boolean;
  compact?: boolean;
}) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const [showQr, setShowQr] = useState(false);
  const isRecipient = payment.toUserId === currentUserId;
  const isPayer = payment.fromUserId === currentUserId;
  const eventIds = [...new Set(payment.items.map((i) => i.eventId))];
  const offset = payment.amount === 0;

  function run(
    action: () => Promise<{ error?: string; success?: string }>,
    question: string
  ) {
    if (!confirm(question)) return;
    setError(null);
    startTransition(async () => {
      const result = await action();
      if (result.error) setError(result.error);
      router.refresh();
    });
  }

  const statusBadge =
    payment.status === "confirmed" ? (
      <Badge variant="secondary">Potvrzeno</Badge>
    ) : payment.status === "cancelled" ? (
      <Badge variant="outline">Zrušeno</Badge>
    ) : (
      <Badge variant="outline">Čeká na potvrzení</Badge>
    );

  return (
    <article
      className={cn(
        "rounded-xl bg-card p-4 ring-1 ring-foreground/10",
        payment.status === "cancelled" && "opacity-70"
      )}
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <p className="flex items-center gap-1.5 font-medium">
            {isPayer ? "Vy" : payment.fromName}
            <ArrowRight className="size-3.5" />
            {isRecipient ? "vy" : payment.toName}
          </p>
          <p className="text-xs text-muted-foreground">
            {new Date(payment.createdAt).toLocaleString("cs-CZ")} ·{" "}
            {eventIds.length} {pluralAkce(eventIds.length)}
          </p>
        </div>
        <div className="flex flex-col items-end gap-1">
          <p className="font-heading text-xl font-semibold tracking-tight">
            {formatCzk(payment.amount)}
          </p>
          {statusBadge}
        </div>
      </div>

      {offset ? (
        <p className="mt-2 text-sm text-muted-foreground">
          Čistý zápočet — vzájemné platby se vyrušily, nikdo nic neposílá.
        </p>
      ) : null}

      {!compact || payment.status === "confirmed" ? (
        <ul className="mt-3 grid gap-1 text-sm">
          {payment.items.map((i) => {
            const plus = i.fromUserId === payment.fromUserId;
            return (
              <li
                key={`${i.eventId}:${i.fromUserId}`}
                className="flex items-center justify-between gap-2"
              >
                <LoadingLink
                  href={`/events/${i.eventId}`}
                  spinner="sm"
                  prefetch={false}
                  className="truncate text-muted-foreground hover:text-foreground hover:underline"
                >
                  {i.eventName}
                </LoadingLink>
                <span className="shrink-0 font-mono tabular-nums">
                  {plus ? "+" : "−"}
                  {formatCzk(i.amount)}
                </span>
              </li>
            );
          })}
          <li className="mt-1 flex items-center justify-between border-t border-border/60 pt-1 font-medium">
            <span className="flex items-center gap-1.5">
              {payment.verified ? (
                <ShieldCheck className="size-3.5 text-emerald-700" />
              ) : null}
              Celkem
            </span>
            <span className="font-mono tabular-nums">
              {formatCzk(payment.amount)}
            </span>
          </li>
        </ul>
      ) : null}

      {payment.status === "sent" && !disabled ? (
        <div className="mt-4 flex flex-col gap-3">
          {isPayer && !offset && payment.toIban ? (
            showQr ? (
              <PaymentQr
                iban={payment.toIban}
                amount={payment.amount}
                recipientName={payment.toName}
                message={bulkPaymentMessage(payment.items.map((i) => i.eventName))}
              />
            ) : (
              <Button
                variant="link"
                className="self-start px-0"
                onClick={() => setShowQr(true)}
              >
                Zobrazit QR kód znovu
              </Button>
            )
          ) : null}
          <div className="flex flex-wrap gap-2">
            {isRecipient ? (
              <Button
                loading={pending}
                onClick={() =>
                  run(
                    () => confirmBulkPaymentAction(payment.id, eventIds),
                    offset
                      ? `Potvrdit zápočet s ${payment.fromName}? Platby v ${eventIds.length} ${pluralAkce(eventIds.length, true)} se označí jako vyrovnané.`
                      : `Potvrzujete, že vám na účet dorazilo ${formatCzk(payment.amount)} od ${payment.fromName}? Platby v ${eventIds.length} ${pluralAkce(eventIds.length, true)} se označí jako přijaté.`
                  )
                }
              >
                <CheckCircle2 />
                {offset ? "Potvrdit zápočet" : "Peníze dorazily — potvrdit"}
              </Button>
            ) : null}
            {isPayer || isRecipient ? (
              <Button
                variant="outline"
                loading={pending}
                onClick={() =>
                  run(
                    () => cancelBulkPaymentAction(payment.id, eventIds),
                    isRecipient
                      ? "Platba nedorazila? Zrušením se platby ve všech zahrnutých akcích vrátí do stavu „čeká na platbu“."
                      : "Zrušit hromadnou platbu? Platby ve všech zahrnutých akcích se vrátí do stavu „čeká na platbu“."
                  )
                }
              >
                {isRecipient ? "Nedorazilo — zrušit" : "Zrušit"}
              </Button>
            ) : null}
          </div>
        </div>
      ) : null}

      {error ? (
        <p className="mt-2 text-sm text-destructive" role="alert">
          {error}
        </p>
      ) : null}
    </article>
  );
}

function pluralAkce(n: number, locative = false): string {
  if (locative) return n === 1 ? "akci" : "akcích";
  return n === 1 ? "akce" : n < 5 ? "akce" : "akcí";
}

function Row({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex items-center justify-between text-muted-foreground">
      <dt>{label}</dt>
      <dd className="font-mono tabular-nums">{value}</dd>
    </div>
  );
}

function Section({
  title,
  children,
}: {
  title: string;
  children: React.ReactNode;
}) {
  return (
    <section className="flex flex-col gap-3">
      <h2 className="text-sm font-medium uppercase tracking-wide text-muted-foreground">
        {title}
      </h2>
      {children}
    </section>
  );
}

function Empty({ children }: { children: React.ReactNode }) {
  return <p className="text-sm text-muted-foreground">{children}</p>;
}
