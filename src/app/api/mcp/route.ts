import { NextRequest, NextResponse } from "next/server";
import { OAuthAccessToken } from "@/models/OAuthAccessToken";
import { buildWwwAuthenticateHeader, resolvePublicOrigin } from "@/lib/oauth-mcp";
import mongoose from "mongoose";
import dbConnect from "@/lib/db";
import McpApiKey, { IMcpKeyScopes } from "@/models/McpApiKey";
import WorkspaceMembership from "@/models/WorkspaceMembership";
import User from "@/models/User";
import { checkCommRateLimit } from "@/lib/comm/rate-limit";
import { hashMcpToken } from "@/lib/server-crypto";
import { executeManageoTool, toMcpToolsList } from "@/lib/ai/tools";
import { isModuleAllowedForScopes, normalizeMcpScopes } from "@/lib/mcp-scopes";
import { buildVisibilityMongoFilter } from "@/lib/itemPermissions";
import { hasModulePermission, type IWorkspacePermissions } from "@/lib/workspacePermissions";
import Task from "@/models/Task";
import Idea from "@/models/Idea";
import Note from "@/models/Note";
import Account from "@/models/Account";
import Investment from "@/models/Investment";

export const dynamic = "force-dynamic";

const MCP_PROTOCOL_VERSION = "2025-03-26";
const SERVER_INFO = {
  name: "manageo-mcp-server",
  version: "1.0.0",
};

interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

function corsHeaders() {
  return {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
    "Access-Control-Allow-Headers":
      "Content-Type, Authorization, x-mcp-api-key, Mcp-Session-Id, Mcp-Protocol-Version",
    "Access-Control-Expose-Headers": "WWW-Authenticate, Mcp-Session-Id",
  };
}

function unauthorizedMcpHeaders(req: NextRequest) {
  const origin = resolvePublicOrigin(req);
  return {
    ...corsHeaders(),
    "WWW-Authenticate": buildWwwAuthenticateHeader(origin),
  };
}

function jsonRpcError(id: string | number | null | undefined, code: number, message: string) {
  return {
    jsonrpc: "2.0",
    id: id ?? null,
    error: { code, message },
  };
}

function extractBearerToken(req: NextRequest): string | null {
  const authHeader = req.headers.get("authorization") || req.headers.get("Authorization");
  if (authHeader && authHeader.toLowerCase().startsWith("bearer ")) {
    const token = authHeader.slice(7).trim();
    if (token) return token;
  }
  const alt = req.headers.get("x-mcp-api-key")?.trim();
  return alt || null;
}

async function authenticateMcpRequest(req: NextRequest): Promise<{
  userId: string;
  workspaceId: string;
  scopes: IMcpKeyScopes;
  keyId: string;
  membership: { role: string; permissions?: IWorkspacePermissions };
} | null> {
  const rawToken = extractBearerToken(req);
  if (!rawToken) {
    return null;
  }

  if (rawToken.startsWith("mgo_at_")) {
    await dbConnect();
    const tokenHash = hashMcpToken(rawToken);
    const oauthToken = await OAuthAccessToken.findOne({
      tokenHash,
      revokedAt: null,
    }).lean();

    if (!oauthToken) {
      return null;
    }

    if (oauthToken.expiresAt && new Date(oauthToken.expiresAt) <= new Date()) {
      return null;
    }

    const [membership, activeUser] = await Promise.all([
      WorkspaceMembership.findOne({
        workspaceId: oauthToken.workspaceId,
        userId: oauthToken.userId,
        status: { $ne: "suspended" },
      }).lean(),
      User.findById(oauthToken.userId).select("isSuspended status").lean() as Promise<{
        isSuspended?: boolean;
        status?: string;
      } | null>,
    ]);

    if (!membership || !activeUser || activeUser.isSuspended || activeUser.status === "suspended") {
      return null;
    }

    await OAuthAccessToken.updateOne(
      { _id: oauthToken._id },
      { $set: { lastUsedAt: new Date() } }
    ).catch(() => {});

    return {
      userId: oauthToken.userId.toString(),
      workspaceId: oauthToken.workspaceId.toString(),
      scopes: normalizeMcpScopes(oauthToken.scopes, Boolean(oauthToken.scopes?.finance)),
      keyId: oauthToken._id.toString(),
      membership: membership as unknown as { role: string; permissions?: IWorkspacePermissions },
    };
  }

  if (!rawToken.startsWith("mgo_live_")) {
    return null;
  }

  await dbConnect();
  const keyHash = hashMcpToken(rawToken);
  const keyDoc = await McpApiKey.findOne({ keyHash, isActive: true });
  if (!keyDoc) return null;

  if (keyDoc.expiresAt && new Date(keyDoc.expiresAt).getTime() < Date.now()) {
    return null;
  }

  const [membership, activeUser] = await Promise.all([
    WorkspaceMembership.findOne({
      userId: keyDoc.userId,
      workspaceId: keyDoc.workspaceId,
      status: { $ne: "suspended" },
    }).lean(),
    User.findById(keyDoc.userId).select("isSuspended status").lean() as Promise<{
      isSuspended?: boolean;
      status?: string;
    } | null>,
  ]);
  if (!membership || !activeUser || activeUser.isSuspended || activeUser.status === "suspended") return null;

  // Update lastUsedAt non-blockingly
  void McpApiKey.updateOne({ _id: keyDoc._id }, { $set: { lastUsedAt: new Date() } }).catch(() => {});

  return {
    userId: keyDoc.userId.toString(),
    workspaceId: keyDoc.workspaceId.toString(),
    scopes: normalizeMcpScopes(keyDoc.scopes, keyDoc.scopes?.finance !== false),
    keyId: keyDoc._id.toString(),
    membership: membership as unknown as { role: string; permissions?: IWorkspacePermissions },
  };
}

async function handleSingleRpc(
  rpc: JsonRpcRequest,
  auth: {
    userId: string;
    workspaceId: string;
    scopes: IMcpKeyScopes;
    membership: { role: string; permissions?: IWorkspacePermissions };
  }
): Promise<Record<string, unknown> | null> {
  if (!rpc || rpc.jsonrpc !== "2.0" || typeof rpc.method !== "string") {
    return jsonRpcError(rpc?.id, -32600, "Invalid JSON-RPC 2.0 request");
  }

  const { method, params, id } = rpc;

  // Notifications without an id do not expect a response
  if (method.startsWith("notifications/")) {
    if (id === undefined) return null;
    return { jsonrpc: "2.0", id, result: {} };
  }

  if (method === "ping") {
    return { jsonrpc: "2.0", id: id ?? null, result: {} };
  }

  if (method === "initialize") {
    return {
      jsonrpc: "2.0",
      id: id ?? null,
      result: {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: {
          tools: { listChanged: false },
          resources: { subscribe: false, listChanged: false },
          prompts: { listChanged: false },
        },
        serverInfo: SERVER_INFO,
      },
    };
  }

  if (method === "tools/list") {
    return {
      jsonrpc: "2.0",
      id: id ?? null,
      result: {
        tools: toMcpToolsList(auth.scopes),
      },
    };
  }

  if (method === "tools/call") {
    const toolName = typeof params?.name === "string" ? params.name : "";
    const toolArgs = (params?.arguments && typeof params.arguments === "object" ? params.arguments : {}) as Record<
      string,
      unknown
    >;
    if (!toolName) {
      return jsonRpcError(id, -32602, "Missing tool name");
    }

    const res = await executeManageoTool(toolName, toolArgs, {
      userId: auth.userId,
      workspaceId: auth.workspaceId,
      source: "mcp",
      allowedScopes: auth.scopes,
    });

    if (!res.ok) {
      return {
        jsonrpc: "2.0",
        id: id ?? null,
        result: {
          isError: true,
          content: [{ type: "text", text: res.error }],
        },
      };
    }

    return {
      jsonrpc: "2.0",
      id: id ?? null,
      result: {
        isError: false,
        content: [{ type: "text", text: JSON.stringify(res.data, null, 2) }],
        structuredContent: res.data,
      },
    };
  }

  if (method === "resources/list") {
    const resources: Array<{
      uri: string;
      name: string;
      description: string;
      mimeType: string;
    }> = [
      {
        uri: "manageo://workspace/overview",
        name: "Manageo Workspace Overview",
        description: "Summary of permitted non-Vault workspace modules.",
        mimeType: "application/json",
      },
    ];

    if (isModuleAllowedForScopes(auth.scopes, "tasks")) {
      resources.push({
        uri: "manageo://workspace/tasks",
        name: "Workspace Tasks",
        description: "Active tasks in the scoped workspace.",
        mimeType: "application/json",
      });
    }
    if (isModuleAllowedForScopes(auth.scopes, "notes")) {
      resources.push({
        uri: "manageo://workspace/notes",
        name: "Workspace Notes",
        description: "Notes in the scoped workspace.",
        mimeType: "application/json",
      });
    }
    if (isModuleAllowedForScopes(auth.scopes, "ideas")) {
      resources.push({
        uri: "manageo://workspace/ideas",
        name: "Workspace Ideas",
        description: "Ideas in the scoped workspace.",
        mimeType: "application/json",
      });
    }
    if (isModuleAllowedForScopes(auth.scopes, "finance")) {
      resources.push(
        {
          uri: "manageo://workspace/finance",
          name: "Personal Money & Accounts",
          description: "Personal accounts, liquid cashflow & investment overview.",
          mimeType: "application/json",
        },
        {
          uri: "manageo://workspace/investments",
          name: "Investment Holdings Portfolio",
          description: "Personal investment accounts & asset holdings.",
          mimeType: "application/json",
        }
      );
    }

    return {
      jsonrpc: "2.0",
      id: id ?? null,
      result: { resources },
    };
  }

  if (method === "resources/read") {
    const uri = typeof params?.uri === "string" ? params.uri : "";
    if (!auth.scopes.read) {
      return jsonRpcError(id, -32003, "API key lacks 'read' scope");
    }

    const wsObjId = new mongoose.Types.ObjectId(auth.workspaceId);
    const userObjId = new mongoose.Types.ObjectId(auth.userId);
    let payload: unknown = null;
    if (uri === "manageo://workspace/overview") {
      const ov = await executeManageoTool("get_workspace_overview", {}, {
        userId: auth.userId,
        workspaceId: auth.workspaceId,
        source: "mcp",
        allowedScopes: auth.scopes,
      });
      payload = ov.ok ? ov.data : { error: ov.error };
    } else if (uri === "manageo://workspace/tasks") {
      if (!isModuleAllowedForScopes(auth.scopes, "tasks")) {
        return jsonRpcError(id, -32003, "MCP connection restricts access to 'tasks'");
      }
      if (!hasModulePermission(auth.membership, "tasks", "view")) {
        return jsonRpcError(id, -32003, "Insufficient workspace permission to view tasks");
      }
      payload = await Task.find({ workspaceId: wsObjId }).sort({ createdAt: -1 }).limit(50).lean();
    } else if (uri === "manageo://workspace/notes") {
      if (!isModuleAllowedForScopes(auth.scopes, "notes")) {
        return jsonRpcError(id, -32003, "MCP connection restricts access to 'notes'");
      }
      if (!hasModulePermission(auth.membership, "notes", "view")) {
        return jsonRpcError(id, -32003, "Insufficient workspace permission to view notes");
      }
      const visFilter = buildVisibilityMongoFilter(auth.userId, auth.membership.role);
      payload = await Note.find({ $and: [{ workspaceId: wsObjId }, visFilter] }).sort({ updatedAt: -1 }).limit(50).lean();
    } else if (uri === "manageo://workspace/ideas") {
      if (!isModuleAllowedForScopes(auth.scopes, "ideas")) {
        return jsonRpcError(id, -32003, "MCP connection restricts access to 'ideas'");
      }
      if (!hasModulePermission(auth.membership, "ideas", "view")) {
        return jsonRpcError(id, -32003, "Insufficient workspace permission to view ideas");
      }
      const visFilter = buildVisibilityMongoFilter(auth.userId, auth.membership.role);
      payload = await Idea.find({ $and: [{ workspaceId: wsObjId }, visFilter] }).sort({ createdAt: -1 }).limit(50).lean();
    } else if (uri === "manageo://workspace/finance") {
      if (!isModuleAllowedForScopes(auth.scopes, "finance")) {
        return jsonRpcError(id, -32003, "MCP connection restricts access to 'finance'");
      }
      payload = await Account.find({ userId: userObjId }).sort({ createdAt: -1 }).lean();
    } else if (uri === "manageo://workspace/investments") {
      if (!isModuleAllowedForScopes(auth.scopes, "finance")) {
        return jsonRpcError(id, -32003, "MCP connection restricts access to 'finance'");
      }
      payload = await Investment.find({ userId: userObjId }).sort({ createdAt: -1 }).lean();
    } else {
      return jsonRpcError(id, -32602, `Unknown resource URI: ${uri}`);
    }

    return {
      jsonrpc: "2.0",
      id: id ?? null,
      result: {
        contents: [
          {
            uri,
            mimeType: "application/json",
            text: JSON.stringify(payload, null, 2),
          },
        ],
      },
    };
  }

  if (method === "prompts/list") {
    return {
      jsonrpc: "2.0",
      id: id ?? null,
      result: {
        prompts: [
          {
            name: "daily_briefing",
            description: "Generate a concise daily action plan from pending Manageo tasks, routines, and due bills.",
          },
          {
            name: "triage_inbox",
            description: "Review Inbox tasks and unorganized ideas and propose priorities or schedules.",
          },
        ],
      },
    };
  }

  if (method === "prompts/get") {
    const name = typeof params?.name === "string" ? params.name : "";
    if (name === "daily_briefing") {
      return {
        jsonrpc: "2.0",
        id: id ?? null,
        result: {
          description: "Daily Manageo Briefing",
          messages: [
            {
              role: "user",
              content: {
                type: "text",
                text: "Call get_workspace_overview, list_tasks, and list_routines to summarize my priorities today, due bills, and recommended next 3 actions.",
              },
            },
          ],
        },
      };
    }
    if (name === "triage_inbox") {
      return {
        jsonrpc: "2.0",
        id: id ?? null,
        result: {
          description: "Inbox Triage",
          messages: [
            {
              role: "user",
              content: {
                type: "text",
                text: "Call list_tasks with status='Inbox' and list_ideas, then suggest concrete priority and status updates.",
              },
            },
          ],
        },
      };
    }
    return jsonRpcError(id, -32602, `Unknown prompt: ${name}`);
  }

  return jsonRpcError(id, -32601, `Method not found: ${method}`);
}

export async function OPTIONS() {
  return new NextResponse(null, { status: 204, headers: corsHeaders() });
}

export async function DELETE(req: NextRequest) {
  const auth = await authenticateMcpRequest(req);
  if (!auth) {
    return NextResponse.json(
      {
        error: "Unauthorized. Provide an OAuth 2.1 Bearer token or Manageo MCP API key.",
      },
      { status: 401, headers: unauthorizedMcpHeaders(req) }
    );
  }

  return new NextResponse(null, { status: 204, headers: corsHeaders() });
}

export async function GET(req: NextRequest) {
  const auth = await authenticateMcpRequest(req);
  if (!auth) {
    return NextResponse.json(
      {
        error: "Unauthorized. Provide an OAuth 2.1 Bearer token or Authorization: Bearer mgo_live_... header.",
        server: SERVER_INFO,
        protocolVersion: MCP_PROTOCOL_VERSION,
        transport: "streamable-http",
      },
      { status: 401, headers: unauthorizedMcpHeaders(req) }
    );
  }

  return NextResponse.json(
    {
      status: "ready",
      server: SERVER_INFO,
      protocolVersion: MCP_PROTOCOL_VERSION,
      transport: "streamable-http",
      workspaceId: auth.workspaceId,
      scopes: auth.scopes,
      toolCount: toMcpToolsList(auth.scopes).length,
    },
    { status: 200, headers: corsHeaders() }
  );
}

export async function POST(req: NextRequest) {
  const auth = await authenticateMcpRequest(req);
  if (!auth) {
    return NextResponse.json(
      jsonRpcError(null, -32001, "Unauthorized: invalid or expired MCP OAuth token or API key"),
      { status: 401, headers: unauthorizedMcpHeaders(req) }
    );
  }

  const mcpRate = checkCommRateLimit(`mcp:${auth.keyId}`, 120, 60_000);
  if (!mcpRate.allowed) {
    return NextResponse.json(
      jsonRpcError(null, -32002, "MCP rate limit exceeded"),
      { status: 429, headers: corsHeaders() }
    );
  }

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json(jsonRpcError(null, -32700, "Parse error: invalid JSON"), {
      status: 400,
      headers: corsHeaders(),
    });
  }

  if (Array.isArray(body)) {
    if (body.length > 20) {
      return NextResponse.json(
        jsonRpcError(null, -32600, "Batch size exceeds maximum of 20 requests"),
        { status: 400, headers: corsHeaders() }
      );
    }
    const responses = (
      await Promise.all(body.map((item) => handleSingleRpc(item as JsonRpcRequest, auth)))
    ).filter((r): r is Record<string, unknown> => r !== null);

    if (responses.length === 0) {
      return new NextResponse(null, { status: 202, headers: corsHeaders() });
    }
    return NextResponse.json(responses, { status: 200, headers: corsHeaders() });
  }

  const single = await handleSingleRpc(body as JsonRpcRequest, auth);
  if (single === null) {
    return new NextResponse(null, { status: 202, headers: corsHeaders() });
  }
  return NextResponse.json(single, { status: 200, headers: corsHeaders() });
}
