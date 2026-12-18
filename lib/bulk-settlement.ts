/**
 * Hromadné vyrovnání mezi dvěma uživateli napříč akcemi.
 *
 * Všechno se počítá v haléřích (celá čísla), takže součty nemají
 * zaokrouhlovací chyby. Stejný výpočet ještě jednou nezávisle udělá
 * databáze (bulk_payment_create) a platba se uloží jen při shodě.
 */
import type { SettlementSummary, SettlementTransfer } from "@/lib/settlement";

export type OpenTransfer = {
  settlementId: string;
  eventId: string;
  eventName: string;
  closedAt: string;
  transfer: SettlementTransfer;
};

export type CounterpartyLine = {
  settlementId: string;
  eventId: string;
  eventName: string;
  closedAt: string;
  transferId: string;
  /** Kladné = platíte vy protistraně, záporné = protistrana vám */
  signedCents: number;
};

export type CounterpartyBalance = {
  userId: string;
  name: string;
  iban: string | null;
  lines: CounterpartyLine[];
  /** Kolik dlužíte vy (součet kladných řádků) */
  youOweCents: number;
  /** Kolik dluží protistrana vám (součet záporných řádků, kladně) */
  theyOweCents: number;
  /** youOwe − theyOwe; > 0 platíte vy, < 0 platí protistrana */
  netCents: number;
};

export type PairBalance = {
  /** Kdo platí po započtení */
  fromUserId: string;
  fromName: string;
  toUserId: string;
  toName: string;
  netCents: number;
  eventCount: number;
  grossCents: number;
};

export function toCents(amount: number): number {
  return Math.round(Number(amount) * 100);
}

export function fromCents(cents: number): number {
  return cents / 100;
}

/** Čekající (nezaplacené a nezařazené) převody z otevřených vyúčtování. */
export function collectOpenTransfers(
  settlements: {
    settlementId: string;
    eventId: string;
    eventName: string;
    closedAt: string;
    summary: SettlementSummary;
  }[]
): OpenTransfer[] {
  const out: OpenTransfer[] = [];
  for (const s of settlements) {
    for (const t of s.summary.transfers) {
      if (t.status !== "pending" || t.batchId) continue;
      if (toCents(t.amount) <= 0) continue;
      out.push({
        settlementId: s.settlementId,
        eventId: s.eventId,
        eventName: s.eventName,
        closedAt: s.closedAt,
        transfer: t,
      });
    }
  }
  return out;
}

/** Bilance přihlášeného uživatele vůči každému kolegovi. */
export function buildCounterpartyBalances(
  userId: string,
  open: OpenTransfer[],
  profiles: Map<string, { name: string; iban: string | null }>
): CounterpartyBalance[] {
  const byUser = new Map<string, CounterpartyBalance>();

  for (const o of open) {
    const t = o.transfer;
    let other: string;
    let sign: 1 | -1;
    let fallbackName: string;
    let fallbackIban: string | null = null;

    if (t.fromUserId === userId && t.toUserId !== userId) {
      other = t.toUserId;
      sign = 1;
      fallbackName = t.toName;
      fallbackIban = t.toIban;
    } else if (t.toUserId === userId && t.fromUserId !== userId) {
      other = t.fromUserId;
      sign = -1;
      fallbackName = t.fromName;
    } else {
      continue;
    }

    let entry = byUser.get(other);
    if (!entry) {
      const profile = profiles.get(other);
      entry = {
        userId: other,
        name: profile?.name || fallbackName || "Bývalý uživatel",
        iban: profile?.iban ?? fallbackIban ?? null,
        lines: [],
        youOweCents: 0,
        theyOweCents: 0,
        netCents: 0,
      };
      byUser.set(other, entry);
    } else if (!entry.iban && sign === 1 && fallbackIban) {
      entry.iban = fallbackIban;
    }

    entry.lines.push({
      settlementId: o.settlementId,
      eventId: o.eventId,
      eventName: o.eventName,
      closedAt: o.closedAt,
      transferId: t.id,
      signedCents: sign * toCents(t.amount),
    });
  }

  const result = [...byUser.values()].map((entry) => {
    entry.lines.sort((a, b) => a.closedAt.localeCompare(b.closedAt));
    return { ...entry, ...sumLines(entry.lines) };
  });

  // Nejdřív ti, kterým máte platit, pak podle velikosti
  return result.sort(
    (a, b) =>
      Number(b.netCents > 0) - Number(a.netCents > 0) ||
      Math.abs(b.netCents) - Math.abs(a.netCents) ||
      a.name.localeCompare(b.name, "cs")
  );
}

export function sumLines(lines: { signedCents: number }[]): {
  youOweCents: number;
  theyOweCents: number;
  netCents: number;
} {
  let youOweCents = 0;
  let theyOweCents = 0;
  for (const l of lines) {
    if (l.signedCents > 0) youOweCents += l.signedCents;
    else theyOweCents += -l.signedCents;
  }
  return { youOweCents, theyOweCents, netCents: youOweCents - theyOweCents };
}

/** Přehled všech dvojic ve firmě (pro správce). */
export function buildPairBalances(open: OpenTransfer[]): PairBalance[] {
  const pairs = new Map<
    string,
    {
      a: string;
      aName: string;
      b: string;
      bName: string;
      cents: number;
      gross: number;
      events: Set<string>;
    }
  >();

  for (const o of open) {
    const t = o.transfer;
    if (t.fromUserId === t.toUserId) continue;
    const [a, b] = [t.fromUserId, t.toUserId].sort();
    const key = `${a}:${b}`;
    let p = pairs.get(key);
    if (!p) {
      p = {
        a,
        aName: a === t.fromUserId ? t.fromName : t.toName,
        b,
        bName: b === t.fromUserId ? t.fromName : t.toName,
        cents: 0,
        gross: 0,
        events: new Set(),
      };
      pairs.set(key, p);
    }
    const cents = toCents(t.amount);
    // cents > 0 → a platí b
    p.cents += t.fromUserId === a ? cents : -cents;
    p.gross += cents;
    p.events.add(o.eventId);
  }

  return [...pairs.values()]
    .map((p) =>
      p.cents >= 0
        ? {
            fromUserId: p.a,
            fromName: p.aName,
            toUserId: p.b,
            toName: p.bName,
            netCents: p.cents,
            eventCount: p.events.size,
            grossCents: p.gross,
          }
        : {
            fromUserId: p.b,
            fromName: p.bName,
            toUserId: p.a,
            toName: p.aName,
            netCents: -p.cents,
            eventCount: p.events.size,
            grossCents: p.gross,
          }
    )
    .sort((x, y) => y.netCents - x.netCents);
}

/** Zpráva pro příjemce v QR platbě (max. 60 znaků podle SPAYD). */
export function bulkPaymentMessage(eventNames: string[]): string {
  const unique = [...new Set(eventNames)];
  if (unique.length === 1) {
    return `Splitnito - ${unique[0]}`.slice(0, 60);
  }
  const base = `Splitnito - vyrovnani ${unique.length} akci`;
  const list = unique.join(", ");
  const full = `${base}: ${list}`;
  return full.length <= 60 ? full : base;
}

export type BulkPaymentItem = {
  settlementId: string;
  eventId: string;
  eventName: string;
  transferId: string;
  fromUserId: string;
  toUserId: string;
  amount: number;
};

export function normalizeBulkItems(raw: unknown): BulkPaymentItem[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((x): x is Record<string, unknown> => Boolean(x) && typeof x === "object")
    .map((x) => ({
      settlementId: String(x.settlementId ?? ""),
      eventId: String(x.eventId ?? ""),
      eventName: String(x.eventName ?? ""),
      transferId: String(x.transferId ?? ""),
      fromUserId: String(x.fromUserId ?? ""),
      toUserId: String(x.toUserId ?? ""),
      amount: Number(x.amount ?? 0),
    }));
}

/** Kontrolní přepočet uložené hromadné platby (pro zobrazení „sedí“). */
export function verifyBulkItems(
  fromUserId: string,
  items: BulkPaymentItem[],
  amount: number
): boolean {
  let cents = 0;
  for (const i of items) {
    if (i.fromUserId === fromUserId) cents += toCents(i.amount);
    else if (i.toUserId === fromUserId) cents -= toCents(i.amount);
    else return false;
  }
  return cents === toCents(amount);
}
