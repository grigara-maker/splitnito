import { revalidatePath } from "next/cache";

import { formatDateTimeInPrague, parseReceiptPurchasedAt } from "@/lib/datetime-prague";
import { findMatchingReceipt } from "@/lib/receipt-duplicates";
import { normalizeReceiptCategory } from "@/lib/receipt-category";
import { createServiceClient } from "@/lib/supabase/admin";
import type { Database, Json, Profile } from "@/lib/types/database";
import { normalizeReceiptItems } from "@/lib/types/database";

/**
 * MCP nástroje Splitnita. Běží přes service-role klienta, proto každý nástroj
 * sám hlídá stejná pravidla jako RLS: jen akce vlastní firmy, zápis jen
 * do aktivních akcí, doklady/tržby přidávají jen uživatelé (ne správce firmy).
 */

type Admin = NonNullable<ReturnType<typeof createServiceClient>>;

export class ToolError extends Error {}

export type ToolContext = { admin: Admin; profile: Profile };

type JsonSchema = Record<string, unknown>;

type ToolDef = {
  name: string;
  title: string;
  description: string;
  inputSchema: JsonSchema;
  annotations?: Record<string, boolean>;
  handler: (args: Record<string, unknown>, ctx: ToolContext) => Promise<unknown>;
};

const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const IMAGE_EXT: Record<string, string> = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
  "image/heic": "heic",
  "application/pdf": "pdf",
};

// ---------- pomocníci ----------

function str(args: Record<string, unknown>, key: string): string | undefined {
  const v = args[key];
  if (v == null) return undefined;
  const s = String(v).trim();
  return s === "" ? undefined : s;
}

function requireStr(args: Record<string, unknown>, key: string): string {
  const v = str(args, key);
  if (!v) throw new ToolError(`Chybí parametr „${key}“.`);
  return v;
}

function num(args: Record<string, unknown>, key: string): number | undefined {
  const v = args[key];
  if (v == null || v === "") return undefined;
  const n = typeof v === "number" ? v : Number(String(v).replace(",", ".").replace(/\s/g, ""));
  if (!Number.isFinite(n)) throw new ToolError(`Parametr „${key}“ není číslo.`);
  return Math.round(n * 100) / 100;
}

function requireMember(profile: Profile, what: string) {
  if (profile.role === "company") {
    throw new ToolError(
      `Správce firmy nemůže přidávat ${what}. Přidávají je jen uživatelé — použijte token uživatelského účtu.`
    );
  }
}

async function loadEvent(ctx: ToolContext, eventId: string) {
  const { data: event } = await ctx.admin
    .from("events")
    .select("id, name, status, company_id, created_at")
    .eq("id", eventId)
    .maybeSingle();
  if (!event || event.company_id !== ctx.profile.company_id) {
    throw new ToolError("Akce nenalezena. Seznam akcí vrátí nástroj list_events.");
  }
  return event;
}

async function loadActiveEvent(ctx: ToolContext, eventId: string) {
  const event = await loadEvent(ctx, eventId);
  if (event.status !== "active") {
    throw new ToolError(`Akce „${event.name}“ je uzavřená — měnit ji už nelze.`);
  }
  return event;
}

async function companyEventIds(ctx: ToolContext) {
  const { data } = await ctx.admin
    .from("events")
    .select("id, name")
    .eq("company_id", ctx.profile.company_id);
  return data ?? [];
}

function displayDate(iso: string | null) {
  if (!iso) return null;
  const { date, time } = formatDateTimeInPrague(iso);
  return `${date} ${time}`;
}

function parseDate(raw: string | undefined): string | null {
  if (!raw) return null;
  const iso = parseReceiptPurchasedAt(raw);
  if (!iso) {
    throw new ToolError(
      "Neplatné datum nákupu. Použijte YYYY-MM-DD nebo YYYY-MM-DDTHH:MM (čas v Praze)."
    );
  }
  return iso;
}

function parseItems(raw: unknown) {
  if (raw == null) return undefined;
  const items = normalizeReceiptItems(raw);
  return items.length > 0 ? items : null;
}

async function uploadImage(
  ctx: ToolContext,
  base64: string,
  mimeType: string
): Promise<string> {
  const ext = IMAGE_EXT[mimeType];
  if (!ext) {
    throw new ToolError(
      `Nepodporovaný typ obrázku ${mimeType}. Povolené: ${Object.keys(IMAGE_EXT).join(", ")}.`
    );
  }
  const clean = base64.replace(/^data:[^;]+;base64,/, "").replace(/\s/g, "");
  const buffer = Buffer.from(clean, "base64");
  if (buffer.length === 0) throw new ToolError("Obrázek je prázdný.");
  if (buffer.length > MAX_IMAGE_BYTES) {
    throw new ToolError("Obrázek je větší než 10 MB.");
  }
  const path = `${ctx.profile.id}/${crypto.randomUUID()}.${ext}`;
  const { error } = await ctx.admin.storage
    .from("receipts")
    .upload(path, buffer, { contentType: mimeType, upsert: false });
  if (error) throw new ToolError(`Obrázek se nepodařilo nahrát: ${error.message}`);
  return ctx.admin.storage.from("receipts").getPublicUrl(path).data.publicUrl;
}

function refresh(eventId: string) {
  try {
    revalidatePath(`/events/${eventId}`);
    revalidatePath("/dashboard");
    revalidatePath("/archive");
  } catch {
    // revalidatePath mimo request kontext — ignorovat
  }
}

function receiptOut(r: {
  id: string;
  vendor: string;
  total_amount: number;
  purchased_at: string | null;
  category: string;
  uploader_name: string | null;
  user_id: string | null;
  items?: Json | null;
  image_url?: string | null;
  event_id?: string;
}) {
  return {
    id: r.id,
    ...(r.event_id ? { eventId: r.event_id } : {}),
    vendor: r.vendor,
    totalAmount: Number(r.total_amount),
    category: r.category,
    purchasedAt: r.purchased_at,
    purchasedAtPrague: displayDate(r.purchased_at),
    uploader: r.uploader_name,
    uploaderUserId: r.user_id,
    ...(r.items !== undefined ? { items: normalizeReceiptItems(r.items) } : {}),
    ...(r.image_url !== undefined ? { hasImage: Boolean(r.image_url) } : {}),
  };
}

const itemsSchema = {
  type: "array",
  description:
    "Volitelné položky dokladu. Součet totalPrice by měl odpovídat totalAmount.",
  items: {
    type: "object",
    properties: {
      name: { type: "string" },
      quantity: { type: "number" },
      unitPrice: { type: "number" },
      totalPrice: { type: "number" },
    },
    required: ["name"],
  },
};

// ---------- nástroje ----------

export const TOOLS: ToolDef[] = [
  {
    name: "whoami",
    title: "Kdo jsem",
    description:
      "Vrátí přihlášeného uživatele Splitnita (jméno, roli, firmu). Role 'company' = správce firmy, který nemůže přidávat doklady ani tržby.",
    inputSchema: { type: "object", properties: {} },
    annotations: { readOnlyHint: true },
    async handler(_args, ctx) {
      const { data: company } = await ctx.admin
        .from("companies")
        .select("name, ico")
        .eq("id", ctx.profile.company_id)
        .maybeSingle();
      return {
        userId: ctx.profile.id,
        name: ctx.profile.name,
        role: ctx.profile.role,
        canAddReceipts: ctx.profile.role !== "company",
        company: company?.name ?? null,
        companyIco: company?.ico ?? null,
      };
    },
  },
  {
    name: "list_events",
    title: "Seznam akcí",
    description:
      "Seznam akcí firmy se součty dokladů a tržeb. Doklady a tržby jde přidávat jen do akcí se stavem 'active'.",
    inputSchema: {
      type: "object",
      properties: {
        status: {
          type: "string",
          enum: ["active", "closed", "all"],
          description: "Výchozí 'active'.",
        },
      },
    },
    annotations: { readOnlyHint: true },
    async handler(args, ctx) {
      const status = str(args, "status") ?? "active";
      let q = ctx.admin
        .from("events")
        .select("id, name, status, created_at")
        .eq("company_id", ctx.profile.company_id)
        .order("created_at", { ascending: false })
        .limit(100);
      if (status === "active" || status === "closed") q = q.eq("status", status);
      const { data: events, error } = await q;
      if (error) throw new ToolError(error.message);

      const ids = (events ?? []).map((e) => e.id);
      const [receipts, revenues] = ids.length
        ? await Promise.all([
            ctx.admin.from("receipts").select("event_id, total_amount").in("event_id", ids),
            ctx.admin.from("revenues").select("event_id, amount").in("event_id", ids),
          ])
        : [{ data: [] }, { data: [] }];

      const sum = new Map<string, { receipts: number; count: number; revenues: number }>();
      for (const id of ids) sum.set(id, { receipts: 0, count: 0, revenues: 0 });
      for (const r of receipts.data ?? []) {
        const s = sum.get(r.event_id)!;
        s.receipts += Number(r.total_amount);
        s.count += 1;
      }
      for (const r of revenues.data ?? []) {
        sum.get(r.event_id)!.revenues += Number(r.amount);
      }

      return (events ?? []).map((e) => {
        const s = sum.get(e.id)!;
        return {
          id: e.id,
          name: e.name,
          status: e.status,
          createdAt: e.created_at,
          receiptCount: s.count,
          receiptsTotal: Math.round(s.receipts * 100) / 100,
          revenuesTotal: Math.round(s.revenues * 100) / 100,
        };
      });
    },
  },
  {
    name: "get_event",
    title: "Detail akce",
    description: "Detail akce: všechny doklady (včetně položek) a tržby.",
    inputSchema: {
      type: "object",
      properties: { eventId: { type: "string", description: "ID akce" } },
      required: ["eventId"],
    },
    annotations: { readOnlyHint: true },
    async handler(args, ctx) {
      const event = await loadEvent(ctx, requireStr(args, "eventId"));
      const [{ data: receipts }, { data: revenues }] = await Promise.all([
        ctx.admin
          .from("receipts")
          .select(
            "id, vendor, total_amount, purchased_at, category, uploader_name, user_id, items, image_url"
          )
          .eq("event_id", event.id)
          .order("purchased_at", { ascending: false }),
        ctx.admin
          .from("revenues")
          .select("id, name, amount, uploader_name, user_id, created_at")
          .eq("event_id", event.id)
          .order("created_at", { ascending: false }),
      ]);
      return {
        id: event.id,
        name: event.name,
        status: event.status,
        createdAt: event.created_at,
        receipts: (receipts ?? []).map(receiptOut),
        revenues: (revenues ?? []).map((r) => ({
          id: r.id,
          name: r.name,
          amount: Number(r.amount),
          uploader: r.uploader_name,
          uploaderUserId: r.user_id,
          createdAt: r.created_at,
        })),
      };
    },
  },
  {
    name: "create_event",
    title: "Založit akci",
    description: "Založí novou aktivní akci ve firmě.",
    inputSchema: {
      type: "object",
      properties: { name: { type: "string", description: "Název akce" } },
      required: ["name"],
    },
    async handler(args, ctx) {
      const name = requireStr(args, "name").slice(0, 200);
      const { data, error } = await ctx.admin
        .from("events")
        .insert({ name, company_id: ctx.profile.company_id, status: "active" })
        .select("id, name, status")
        .single();
      if (error || !data) throw new ToolError(error?.message ?? "Akci se nepodařilo založit.");
      refresh(data.id);
      return data;
    },
  },
  {
    name: "add_receipt",
    title: "Přidat doklad",
    description:
      "Přidá doklad (účtenku) k aktivní akci za přihlášeného uživatele. Když ve firmě už existuje doklad se stejným dodavatelem, částkou a dnem, nástroj ho neuloží a vrátí shodu — znovu ho pošlete s allowDuplicate=true jen když uživatel potvrdí, že nejde o duplicitu. Kategorie 'tax' je pro daně a poplatky. Záporná částka = vratka.",
    inputSchema: {
      type: "object",
      properties: {
        eventId: { type: "string", description: "ID aktivní akce" },
        vendor: { type: "string", description: "Dodavatel / obchod" },
        totalAmount: { type: "number", description: "Celková částka v Kč" },
        purchasedAt: {
          type: "string",
          description:
            "Datum a čas nákupu z dokladu, YYYY-MM-DD nebo YYYY-MM-DDTHH:MM, čas v Europe/Prague. Bez něj se použije teď.",
        },
        category: { type: "string", enum: ["expense", "tax"], description: "Výchozí 'expense'." },
        items: itemsSchema,
        imageBase64: {
          type: "string",
          description: "Volitelně fotka/PDF dokladu v base64 (max 10 MB).",
        },
        imageMimeType: {
          type: "string",
          description: "MIME typ obrázku, např. image/jpeg. Povinné s imageBase64.",
        },
        allowDuplicate: { type: "boolean" },
      },
      required: ["eventId", "vendor", "totalAmount"],
    },
    async handler(args, ctx) {
      requireMember(ctx.profile, "doklady");
      const event = await loadActiveEvent(ctx, requireStr(args, "eventId"));
      const vendor = requireStr(args, "vendor").slice(0, 200);
      const totalAmount = num(args, "totalAmount");
      if (totalAmount == null) throw new ToolError("Chybí parametr „totalAmount“.");
      const purchasedAt = parseDate(str(args, "purchasedAt")) ?? new Date().toISOString();
      const items = parseItems(args.items) ?? null;
      const category = normalizeReceiptCategory(args.category);

      if (args.allowDuplicate !== true) {
        const events = await companyEventIds(ctx);
        const nameById = new Map(events.map((e) => [e.id, e.name]));
        const { data: existing } = await ctx.admin
          .from("receipts")
          .select("id, vendor, total_amount, purchased_at, created_at, event_id")
          .in("event_id", events.map((e) => e.id))
          .eq("total_amount", totalAmount);
        const match = findMatchingReceipt(
          { vendor, totalAmount, purchasedAt },
          (existing ?? []).map((r) => ({
            id: r.id,
            vendor: r.vendor,
            totalAmount: Number(r.total_amount),
            purchasedAt: r.purchased_at,
            createdAt: r.created_at,
            eventId: r.event_id,
          }))
        );
        if (match) {
          return {
            saved: false,
            reason: "possible_duplicate",
            message:
              "Ve firmě už je doklad se stejným dodavatelem, částkou a dnem. Ověřte s uživatelem a případně pošlete znovu s allowDuplicate=true.",
            existing: {
              id: match.id,
              vendor: match.vendor,
              totalAmount: match.totalAmount,
              purchasedAtPrague: displayDate(match.purchasedAt),
              eventId: match.eventId,
              eventName: match.eventId ? nameById.get(match.eventId) : null,
            },
          };
        }
      }

      const imageBase64 = str(args, "imageBase64");
      const imageUrl = imageBase64
        ? await uploadImage(ctx, imageBase64, requireStr(args, "imageMimeType"))
        : null;

      const { data, error } = await ctx.admin
        .from("receipts")
        .insert({
          event_id: event.id,
          user_id: ctx.profile.id,
          uploader_name: ctx.profile.name,
          vendor,
          total_amount: totalAmount,
          items: items as Json | null,
          image_url: imageUrl,
          purchased_at: purchasedAt,
          category,
        })
        .select(
          "id, vendor, total_amount, purchased_at, category, uploader_name, user_id, items, image_url"
        )
        .single();
      if (error || !data) throw new ToolError(error?.message ?? "Doklad se nepodařilo uložit.");

      refresh(event.id);
      return { saved: true, eventName: event.name, receipt: receiptOut(data) };
    },
  },
  {
    name: "update_receipt",
    title: "Upravit doklad",
    description:
      "Upraví doklad v aktivní akci. Pošlete jen pole, která se mění. Upravit jde vlastní doklad; správce firmy může upravit jakýkoli.",
    inputSchema: {
      type: "object",
      properties: {
        receiptId: { type: "string" },
        vendor: { type: "string" },
        totalAmount: { type: "number" },
        purchasedAt: { type: "string", description: "YYYY-MM-DD nebo YYYY-MM-DDTHH:MM (Praha)" },
        category: { type: "string", enum: ["expense", "tax"] },
        items: itemsSchema,
      },
      required: ["receiptId"],
    },
    async handler(args, ctx) {
      const receiptId = requireStr(args, "receiptId");
      const { data: receipt } = await ctx.admin
        .from("receipts")
        .select("id, user_id, event_id")
        .eq("id", receiptId)
        .maybeSingle();
      if (!receipt) throw new ToolError("Doklad nenalezen.");
      await loadActiveEvent(ctx, receipt.event_id);
      if (receipt.user_id !== ctx.profile.id && ctx.profile.role !== "company") {
        throw new ToolError("Nemáte oprávnění upravit tento doklad.");
      }

      const update: Database["public"]["Tables"]["receipts"]["Update"] = {};
      const vendor = str(args, "vendor");
      if (vendor) update.vendor = vendor.slice(0, 200);
      const amount = num(args, "totalAmount");
      if (amount != null) update.total_amount = amount;
      const purchasedAt = parseDate(str(args, "purchasedAt"));
      if (purchasedAt) update.purchased_at = purchasedAt;
      if (args.category != null) update.category = normalizeReceiptCategory(args.category);
      const items = parseItems(args.items);
      if (items !== undefined) update.items = items as Json | null;
      if (Object.keys(update).length === 0) throw new ToolError("Není co měnit.");

      const { data, error } = await ctx.admin
        .from("receipts")
        .update(update)
        .eq("id", receiptId)
        .select(
          "id, vendor, total_amount, purchased_at, category, uploader_name, user_id, items, image_url"
        )
        .single();
      if (error || !data) throw new ToolError(error?.message ?? "Doklad se nepodařilo upravit.");
      refresh(receipt.event_id);
      return receiptOut(data);
    },
  },
  {
    name: "delete_receipt",
    title: "Smazat doklad",
    description:
      "Trvale smaže doklad z aktivní akce. Před voláním si nechte smazání potvrdit uživatelem.",
    inputSchema: {
      type: "object",
      properties: { receiptId: { type: "string" } },
      required: ["receiptId"],
    },
    annotations: { destructiveHint: true },
    async handler(args, ctx) {
      const receiptId = requireStr(args, "receiptId");
      const { data: receipt } = await ctx.admin
        .from("receipts")
        .select("id, user_id, event_id, vendor, total_amount")
        .eq("id", receiptId)
        .maybeSingle();
      if (!receipt) throw new ToolError("Doklad nenalezen.");
      await loadActiveEvent(ctx, receipt.event_id);
      if (receipt.user_id !== ctx.profile.id && ctx.profile.role !== "company") {
        throw new ToolError("Nemáte oprávnění smazat tento doklad.");
      }
      const { error } = await ctx.admin.from("receipts").delete().eq("id", receiptId);
      if (error) throw new ToolError(error.message);
      refresh(receipt.event_id);
      return {
        deleted: true,
        id: receipt.id,
        vendor: receipt.vendor,
        totalAmount: Number(receipt.total_amount),
      };
    },
  },
  {
    name: "search_receipts",
    title: "Hledat doklady",
    description:
      "Hledá doklady napříč všemi akcemi firmy podle dodavatele/nahrávajícího a data nákupu.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Text v dodavateli nebo jménu nahrávajícího" },
        from: { type: "string", description: "Od data YYYY-MM-DD" },
        to: { type: "string", description: "Do data YYYY-MM-DD (včetně)" },
        category: { type: "string", enum: ["expense", "tax"] },
        mine: { type: "boolean", description: "Jen moje doklady" },
        limit: { type: "number", description: "Max 100, výchozí 30" },
      },
    },
    annotations: { readOnlyHint: true },
    async handler(args, ctx) {
      const events = await companyEventIds(ctx);
      if (events.length === 0) return [];
      const nameById = new Map(events.map((e) => [e.id, e.name]));
      const limit = Math.min(Math.max(Math.trunc(num(args, "limit") ?? 30), 1), 100);

      let q = ctx.admin
        .from("receipts")
        .select("id, event_id, vendor, total_amount, purchased_at, category, uploader_name, user_id")
        .in("event_id", events.map((e) => e.id))
        .order("purchased_at", { ascending: false, nullsFirst: false })
        .limit(limit);

      const query = str(args, "query");
      if (query) {
        const pattern = `%${query.replace(/[%_,()]/g, " ").trim()}%`;
        q = q.or(`vendor.ilike.${pattern},uploader_name.ilike.${pattern}`);
      }
      const from = str(args, "from");
      if (from) q = q.gte("purchased_at", parseDate(`${from.slice(0, 10)}T00:00`)!);
      const to = str(args, "to");
      if (to) q = q.lte("purchased_at", parseDate(`${to.slice(0, 10)}T23:59`)!);
      if (args.category === "expense" || args.category === "tax") q = q.eq("category", args.category);
      if (args.mine === true) q = q.eq("user_id", ctx.profile.id);

      const { data, error } = await q;
      if (error) throw new ToolError(error.message);
      return (data ?? []).map((r) => ({
        ...receiptOut(r),
        eventName: nameById.get(r.event_id) ?? null,
      }));
    },
  },
  {
    name: "add_revenue",
    title: "Přidat tržbu",
    description: "Přidá tržbu (příjem) k aktivní akci za přihlášeného uživatele.",
    inputSchema: {
      type: "object",
      properties: {
        eventId: { type: "string" },
        name: { type: "string", description: "Popis tržby" },
        amount: { type: "number", description: "Částka v Kč (≥ 0)" },
      },
      required: ["eventId", "name", "amount"],
    },
    async handler(args, ctx) {
      requireMember(ctx.profile, "tržby");
      const event = await loadActiveEvent(ctx, requireStr(args, "eventId"));
      const name = requireStr(args, "name").slice(0, 200);
      const amount = num(args, "amount");
      if (amount == null || amount < 0) throw new ToolError("Zadejte platnou částku tržby (≥ 0).");
      const { data, error } = await ctx.admin
        .from("revenues")
        .insert({
          event_id: event.id,
          user_id: ctx.profile.id,
          uploader_name: ctx.profile.name,
          name,
          amount,
        })
        .select("id, name, amount")
        .single();
      if (error || !data) throw new ToolError(error?.message ?? "Tržbu se nepodařilo uložit.");
      refresh(event.id);
      return { saved: true, eventName: event.name, revenue: { ...data, amount: Number(data.amount) } };
    },
  },
  {
    name: "delete_revenue",
    title: "Smazat tržbu",
    description:
      "Trvale smaže tržbu z aktivní akce. Před voláním si nechte smazání potvrdit uživatelem.",
    inputSchema: {
      type: "object",
      properties: { revenueId: { type: "string" } },
      required: ["revenueId"],
    },
    annotations: { destructiveHint: true },
    async handler(args, ctx) {
      const revenueId = requireStr(args, "revenueId");
      const { data: revenue } = await ctx.admin
        .from("revenues")
        .select("id, user_id, event_id, name, amount")
        .eq("id", revenueId)
        .maybeSingle();
      if (!revenue) throw new ToolError("Tržba nenalezena.");
      await loadActiveEvent(ctx, revenue.event_id);
      if (revenue.user_id !== ctx.profile.id && ctx.profile.role !== "company") {
        throw new ToolError("Nemáte oprávnění smazat tuto tržbu.");
      }
      const { error } = await ctx.admin.from("revenues").delete().eq("id", revenueId);
      if (error) throw new ToolError(error.message);
      refresh(revenue.event_id);
      return { deleted: true, id: revenue.id, name: revenue.name, amount: Number(revenue.amount) };
    },
  },
];

export const TOOLS_BY_NAME = new Map(TOOLS.map((t) => [t.name, t]));
