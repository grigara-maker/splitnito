import { authenticateApiToken, readTokenFromRequest } from "@/lib/mcp/tokens";
import { TOOLS, TOOLS_BY_NAME, ToolError, type ToolContext } from "@/lib/mcp/tools";
import { createServiceClient } from "@/lib/supabase/admin";

/**
 * MCP server Splitnita (Streamable HTTP, bezstavový, odpovědi jako JSON).
 * Přihlášení osobním API tokenem z profilu: `Authorization: Bearer spl_…`
 * nebo `?token=spl_…` pro klienty bez vlastních hlaviček.
 */

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

const SUPPORTED_PROTOCOL_VERSIONS = [
  "2025-11-25",
  "2025-06-18",
  "2025-03-26",
  "2024-11-05",
];

const SERVER_INFO = { name: "splitnito", title: "Splitnito", version: "1.0.0" };

const INSTRUCTIONS = [
  "Splitnito eviduje společné výdaje (doklady/účtenky) a tržby u akcí firmy a na konci je vyúčtuje mezi členy.",
  "Postup pro přidání účtenky: list_events → vyberte aktivní akci (když jich je víc a není jasné kterou, zeptejte se) → přečtěte z účtenky dodavatele, celkovou částku v Kč, datum a čas nákupu a položky → add_receipt.",
  "Částky jsou v Kč, časy v Europe/Prague. Daně a poplatky ukládejte s category='tax'.",
  "add_receipt odmítne možnou duplicitu; allowDuplicate=true posílejte jen po potvrzení uživatelem.",
  "Před delete_receipt / delete_revenue si vždy vyžádejte souhlas uživatele.",
].join("\n");

type JsonRpcId = string | number | null;
type JsonRpcMessage = {
  jsonrpc?: string;
  id?: JsonRpcId;
  method?: string;
  params?: Record<string, unknown>;
};

function rpcResult(id: JsonRpcId, result: unknown) {
  return { jsonrpc: "2.0", id, result };
}

function rpcError(id: JsonRpcId, code: number, message: string) {
  return { jsonrpc: "2.0", id, error: { code, message } };
}

function unauthorized(message: string) {
  return Response.json(rpcError(null, -32001, message), {
    status: 401,
    headers: { "WWW-Authenticate": 'Bearer realm="splitnito"' },
  });
}

async function handleMessage(
  msg: JsonRpcMessage,
  ctx: ToolContext
) {
  const id = msg.id ?? null;
  const isNotification = msg.id === undefined;

  if (msg.jsonrpc !== "2.0" || typeof msg.method !== "string") {
    return isNotification ? null : rpcError(id, -32600, "Invalid Request");
  }
  if (isNotification) return null; // notifications/initialized apod.

  switch (msg.method) {
    case "initialize": {
      const requested = String(msg.params?.protocolVersion ?? "");
      const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.includes(requested)
        ? requested
        : SUPPORTED_PROTOCOL_VERSIONS[0];
      return rpcResult(id, {
        protocolVersion,
        capabilities: { tools: { listChanged: false } },
        serverInfo: SERVER_INFO,
        instructions: INSTRUCTIONS,
      });
    }
    case "ping":
      return rpcResult(id, {});
    case "tools/list":
      return rpcResult(id, {
        tools: TOOLS.map(({ name, title, description, inputSchema, annotations }) => ({
          name,
          title,
          description,
          inputSchema,
          ...(annotations ? { annotations } : {}),
        })),
      });
    case "tools/call": {
      const name = String(msg.params?.name ?? "");
      const tool = TOOLS_BY_NAME.get(name);
      if (!tool) return rpcError(id, -32602, `Neznámý nástroj: ${name}`);
      const args =
        msg.params?.arguments && typeof msg.params.arguments === "object"
          ? (msg.params.arguments as Record<string, unknown>)
          : {};
      try {
        const data = await tool.handler(args, ctx);
        return rpcResult(id, {
          content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
          ...(data && typeof data === "object" && !Array.isArray(data)
            ? { structuredContent: data }
            : {}),
        });
      } catch (error) {
        const message =
          error instanceof ToolError
            ? error.message
            : "Interní chyba serveru Splitnito.";
        if (!(error instanceof ToolError)) {
          console.error(`mcp tool ${name} failed`, error);
        }
        return rpcResult(id, {
          content: [{ type: "text", text: message }],
          isError: true,
        });
      }
    }
    case "resources/list":
      return rpcResult(id, { resources: [] });
    case "prompts/list":
      return rpcResult(id, { prompts: [] });
    default:
      return rpcError(id, -32601, `Method not found: ${msg.method}`);
  }
}

export async function POST(request: Request) {
  const admin = createServiceClient();
  if (!admin) {
    return Response.json(
      rpcError(null, -32603, "Server nemá nastavený SUPABASE_SERVICE_ROLE_KEY."),
      { status: 500 }
    );
  }

  const token = readTokenFromRequest(request);
  if (!token) {
    return unauthorized(
      "Chybí API token. Vygenerujte ho v Splitnitu v Profilu → Claude / MCP."
    );
  }
  const auth = await authenticateApiToken(token);
  if (!auth) return unauthorized("Neplatný nebo zrušený API token.");

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return Response.json(rpcError(null, -32700, "Parse error"), { status: 400 });
  }

  const ctx: ToolContext = { admin, profile: auth.profile };
  const messages = (Array.isArray(body) ? body : [body]) as JsonRpcMessage[];
  const responses = (
    await Promise.all(messages.map((m) => handleMessage(m, ctx)))
  ).filter((r) => r != null);

  if (responses.length === 0) {
    return new Response(null, { status: 202 });
  }
  return Response.json(Array.isArray(body) ? responses : responses[0]);
}

/** Bezstavový server neposílá serverem iniciované zprávy přes SSE. */
export async function GET() {
  return new Response("Method Not Allowed", {
    status: 405,
    headers: { Allow: "POST" },
  });
}

export async function DELETE() {
  return new Response(null, { status: 405, headers: { Allow: "POST" } });
}
