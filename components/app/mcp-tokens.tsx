"use client";

import { useActionState, useTransition } from "react";

import { CopyIconButton } from "@/components/app/copy-icon-button";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  createApiTokenAction,
  revokeApiTokenAction,
  type ApiTokenState,
} from "@/lib/actions/api-tokens";
import { formatDateTimeInPrague } from "@/lib/datetime-prague";

export type ApiTokenRow = {
  id: string;
  name: string;
  token_prefix: string;
  created_at: string;
  last_used_at: string | null;
};

const initial: ApiTokenState = {};

function when(iso: string | null) {
  if (!iso) return "nikdy";
  const { date, time } = formatDateTimeInPrague(iso);
  return `${date} ${time}`;
}

function CodeBlock({ value }: { value: string }) {
  return (
    <div className="flex items-start gap-2 rounded-lg bg-background p-3 ring-1 ring-foreground/10">
      <code className="min-w-0 flex-1 break-all font-mono text-xs leading-relaxed">
        {value}
      </code>
      <CopyIconButton value={value} />
    </div>
  );
}

export function McpTokens({
  tokens,
  mcpUrl,
}: {
  tokens: ApiTokenRow[];
  mcpUrl: string;
}) {
  const [state, formAction, pending] = useActionState(
    createApiTokenAction,
    initial
  );
  const [revoking, startRevoke] = useTransition();

  const claudeCodeCmd = state.token
    ? `claude mcp add --transport http splitnito ${mcpUrl} --header "Authorization: Bearer ${state.token}"`
    : "";
  const connectorUrl = state.token ? `${mcpUrl}?token=${state.token}` : "";

  return (
    <div className="flex flex-col gap-4 rounded-xl bg-muted/50 p-4 ring-1 ring-foreground/5">
      <div>
        <h3 className="font-medium">Claude / MCP</h3>
        <p className="mt-1 text-sm text-muted-foreground">
          Propojte Splitnito s Claudem a přidávejte účtenky a tržby přímo z
          chatu — stačí poslat fotku účtenky a říct, ke které akci patří.
          Claude jedná vaším jménem se stejnými oprávněními jako vy.
        </p>
      </div>

      {state.token ? (
        <div className="flex flex-col gap-3 rounded-lg border border-primary/30 bg-primary/5 p-3">
          <p className="text-sm font-medium">
            Token je vytvořený. Zkopírujte si ho teď — znovu ho už neuvidíte.
          </p>
          <CodeBlock value={state.token} />
          <p className="text-xs text-muted-foreground">
            <strong>Claude aplikace</strong> (web, desktop, mobil): Nastavení →
            Konektory → Přidat vlastní konektor a vložte tuto adresu:
          </p>
          <CodeBlock value={connectorUrl} />
          <p className="text-xs text-muted-foreground">
            <strong>Claude Code</strong> (terminál):
          </p>
          <CodeBlock value={claudeCodeCmd} />
          <p className="text-xs text-muted-foreground">
            Adresa i příkaz obsahují tajný token — nesdílejte je.
          </p>
        </div>
      ) : null}

      <form action={formAction} className="flex flex-col gap-2 sm:flex-row sm:items-end">
        <div className="flex flex-1 flex-col gap-2">
          <Label htmlFor="mcp-token-name">Název tokenu</Label>
          <Input
            id="mcp-token-name"
            name="name"
            placeholder="např. Claude na mobilu"
            maxLength={80}
          />
        </div>
        <Button type="submit" loading={pending} className="w-fit">
          Vytvořit token
        </Button>
      </form>
      {state.error ? (
        <p className="text-sm text-destructive" role="alert">
          {state.error}
        </p>
      ) : null}

      {tokens.length > 0 ? (
        <ul className="flex flex-col divide-y divide-foreground/5">
          {tokens.map((t) => (
            <li key={t.id} className="flex items-center gap-3 py-2">
              <div className="min-w-0 flex-1">
                <p className="truncate text-sm font-medium">{t.name}</p>
                <p className="text-xs text-muted-foreground">
                  <span className="font-mono">{t.token_prefix}…</span> ·
                  naposledy použit: {when(t.last_used_at)}
                </p>
              </div>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                disabled={revoking}
                onClick={() => {
                  if (!window.confirm(`Zrušit token „${t.name}“? Claude s ním přestane fungovat.`)) return;
                  startRevoke(async () => {
                    await revokeApiTokenAction(t.id);
                  });
                }}
              >
                Zrušit
              </Button>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}
