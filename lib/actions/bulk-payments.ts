"use server";

import { revalidatePath } from "next/cache";
import { after } from "next/server";

import { isEmailConfigured } from "@/lib/email/config";
import { notifyPaymentConfirmed } from "@/lib/email/notifications";
import { fromCents } from "@/lib/bulk-settlement";
import { createClient } from "@/lib/supabase/server";
import type { Json } from "@/lib/types/database";

export type BulkActionState = { error?: string; success?: string };

const ERROR_MESSAGES: Record<string, string> = {
  NOT_AUTHENTICATED: "Přihlaste se prosím znovu.",
  NOT_MEMBER: "Hromadně vyrovnávat mohou jen uživatelé (ne správce firmy).",
  BAD_COUNTERPARTY: "Protistrana nepatří do vaší firmy.",
  NO_ITEMS: "Vyberte alespoň jednu akci.",
  DUPLICATE_ITEM: "Některá platba je ve výběru dvakrát.",
  SETTLEMENT_NOT_FOUND: "Některá akce už neexistuje nebo byla znovu otevřena.",
  TRANSFER_NOT_FOUND: "Některá platba už ve vyúčtování neexistuje.",
  TRANSFER_NOT_IN_PAIR: "Vybraná platba nepatří mezi vás dva.",
  STALE:
    "Mezitím se stav některé platby změnil. Stránku jsme obnovili — zkontrolujte novou částku.",
  NET_NEGATIVE:
    "Po započtení dluží protistrana vám — hromadnou platbu zakládá ten, kdo platí.",
  AMOUNT_MISMATCH:
    "Částka nesedí s aktuálním stavem plateb. Stránku jsme obnovili — zkontrolujte ji prosím.",
  PAYMENT_NOT_FOUND: "Hromadná platba nenalezena.",
  NOT_RECIPIENT: "Přijetí může potvrdit jen příjemce.",
  NOT_PARTICIPANT: "Zrušit může jen plátce nebo příjemce.",
};

function mapError(message: string | undefined): string {
  if (!message) return "Akci se nepodařilo provést.";
  for (const [code, text] of Object.entries(ERROR_MESSAGES)) {
    if (message.includes(code)) return text;
  }
  if (/function .*bulk_payment|does not exist|schema cache/i.test(message)) {
    return "Hromadné vyrovnání ještě není v databázi zapnuté. Spusťte SQL supabase/migration_bulk_payments.sql.";
  }
  return message;
}

function revalidateAll(eventIds: string[]) {
  revalidatePath("/settle");
  revalidatePath("/dashboard");
  revalidatePath("/history");
  for (const id of new Set(eventIds)) revalidatePath(`/events/${id}`);
}

export async function createBulkPaymentAction(input: {
  counterpartyId: string;
  items: { settlementId: string; transferId: string; eventId: string }[];
  expectedCents: number;
}): Promise<BulkActionState> {
  if (!input.items.length) return { error: ERROR_MESSAGES.NO_ITEMS };
  if (!Number.isInteger(input.expectedCents) || input.expectedCents < 0) {
    return { error: ERROR_MESSAGES.NET_NEGATIVE };
  }

  const supabase = await createClient();
  const { error } = await supabase.rpc("bulk_payment_create", {
    p_counterparty: input.counterpartyId,
    p_items: input.items.map((i) => ({
      settlementId: i.settlementId,
      transferId: i.transferId,
    })) as unknown as Json,
    p_expected_amount: fromCents(input.expectedCents),
  });

  revalidateAll(input.items.map((i) => i.eventId));
  if (error) return { error: mapError(error.message) };

  return {
    success:
      input.expectedCents === 0
        ? "Zápočet je zaznamenaný. Protistrana ho ještě potvrdí."
        : "Platba je označená jako odeslaná. Příjemce ji potvrdí po připsání na účet.",
  };
}

export async function confirmBulkPaymentAction(
  paymentId: string,
  eventIds: string[]
): Promise<BulkActionState> {
  const supabase = await createClient();
  const { data, error } = await supabase.rpc("bulk_payment_confirm", {
    p_id: paymentId,
  });

  revalidateAll(eventIds);
  if (error) return { error: mapError(error.message) };

  const finished = (data ?? []) as string[];
  if (finished.length > 0 && isEmailConfigured()) {
    after(async () => {
      for (const eventId of finished) {
        await notifyPaymentConfirmed(eventId);
      }
    });
  }

  return {
    success:
      finished.length > 0
        ? `Potvrzeno. Kompletně zaplacené akce: ${finished.length}.`
        : "Přijetí je potvrzené u všech zahrnutých akcí.",
  };
}

export async function cancelBulkPaymentAction(
  paymentId: string,
  eventIds: string[]
): Promise<BulkActionState> {
  const supabase = await createClient();
  const { error } = await supabase.rpc("bulk_payment_cancel", {
    p_id: paymentId,
  });

  revalidateAll(eventIds);
  if (error) return { error: mapError(error.message) };
  return {
    success: "Hromadná platba je zrušená, platby v akcích zase čekají.",
  };
}
