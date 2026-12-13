# MCP server pro Clauda

Splitnito má MCP server na `POST /api/mcp` (Streamable HTTP, bezstavový,
odpovědi JSON). Claude přes něj umí číst akce a přidávat, upravovat a mazat
doklady a tržby — např. pošlete fotku účtenky a řeknete „přidej to k akci X“.

## Nasazení

1. Spusťte v Supabase SQL Editoru `supabase/migration_api_tokens.sql`.
2. Na serveru musí být `SUPABASE_SERVICE_ROLE_KEY` (endpoint ověřuje tokeny
   a zapisuje přes service-role klienta; pravidla RLS hlídá v kódu
   `lib/mcp/tools.ts`).

## Připojení

Uživatel si v **Profilu → Claude / MCP** vytvoří token (`spl_…`). Ukáže se
jen jednou; v DB je jen jeho SHA-256 hash. Token jde kdykoli zrušit.

- **Claude aplikace** (web/desktop/mobil): Nastavení → Konektory → Přidat
  vlastní konektor → adresa `https://splitnito.fun/api/mcp?token=spl_…`
- **Claude Code**:
  `claude mcp add --transport http splitnito https://splitnito.fun/api/mcp --header "Authorization: Bearer spl_…"`

Správce firmy (role `company`) token vytvořit nemůže — profil přesměrovává na
`/company` a doklady ani tržby stejně přidávat nesmí.

## Nástroje

| Nástroj | Co dělá |
| --- | --- |
| `whoami` | uživatel, role, firma |
| `list_events` | akce firmy se součty (výchozí jen aktivní) |
| `get_event` | doklady (s položkami) a tržby akce |
| `create_event` | založí aktivní akci |
| `add_receipt` | přidá doklad; možnou duplicitu (dodavatel + částka + den) neuloží bez `allowDuplicate` |
| `update_receipt` / `delete_receipt` | vlastní doklad, správce kterýkoli; jen v aktivní akci |
| `search_receipts` | hledání napříč akcemi firmy |
| `add_revenue` / `delete_revenue` | tržby |
