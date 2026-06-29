#!/usr/bin/env node
/**
 * Kong Gateway Admin API — MCP server.
 *
 * Exposes the full Kong Admin API (EE & OSS) as MCP tools:
 *   - generic entity CRUD (kong_list / kong_get / kong_create / kong_update /
 *     kong_upsert / kong_delete) for every standard REST resource, and
 *   - a universal kong_request escape hatch for any endpoint (nested resources,
 *     RBAC, keyring, schemas, future additions).
 *
 * Connection is configured via environment variables (KONG_ADMIN_URL,
 * KONG_ADMIN_TOKEN, KONG_WORKSPACE, KONG_TLS_INSECURE, KONG_ADMIN_HEADERS) and
 * can be overridden at runtime with the kong_configure tool.
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

import {
  KongRequestError,
  request,
  requestAll,
  type HttpMethod,
  type KongResponse,
} from "./client.js";
import { redactedConfig, updateConfig } from "./config.js";

const server = new McpServer({
  name: "kong-admin-mcp",
  version: "0.1.0",
});

// ---------------------------------------------------------------------------
// Result helpers
// ---------------------------------------------------------------------------

type ToolResult = {
  content: Array<{ type: "text"; text: string }>;
  isError?: boolean;
};

function ok(payload: unknown): ToolResult {
  const text =
    typeof payload === "string" ? payload : JSON.stringify(payload, null, 2);
  return { content: [{ type: "text", text }] };
}

function fail(message: string): ToolResult {
  return { content: [{ type: "text", text: message }], isError: true };
}

function formatResponse(res: KongResponse): ToolResult {
  if (!res.ok) {
    return fail(
      `HTTP ${res.status} ${res.method} ${res.url}\n` +
        (typeof res.data === "string"
          ? res.data
          : JSON.stringify(res.data, null, 2)),
    );
  }
  return ok({ status: res.status, data: res.data });
}

/** Run a Kong call, turning thrown errors into clean MCP error results. */
async function run(fn: () => Promise<ToolResult>): Promise<ToolResult> {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof KongRequestError) {
      const detail =
        err.data !== undefined
          ? `\n${typeof err.data === "string" ? err.data : JSON.stringify(err.data, null, 2)}`
          : "";
      return fail(`${err.message}${detail}`);
    }
    return fail(err instanceof Error ? err.message : String(err));
  }
}

// Common entity collection paths, documented for the model's benefit.
const COMMON_ENTITIES = [
  "services",
  "routes",
  "consumers",
  "consumer_groups",
  "plugins",
  "upstreams",
  "certificates",
  "ca_certificates",
  "snis",
  "vaults",
  "keys",
  "key-sets",
  "workspaces",
  "acls",
  "tags",
  // Nested collections — pass the full path, e.g. "upstreams/<id>/targets":
  "upstreams/<upstream>/targets",
  "services/<service>/routes",
  "services/<service>/plugins",
  "routes/<route>/plugins",
  "consumers/<consumer>/plugins",
  "consumers/<consumer>/key-auth",
  "consumers/<consumer>/basic-auth",
  "consumers/<consumer>/jwt",
  "consumers/<consumer>/hmac-auth",
  "consumers/<consumer>/acls",
  // EE administration:
  "rbac/roles",
  "rbac/users",
  "admins",
  "groups",
  "event-hooks",
  "developers",
].join(", ");

const entityField = z
  .string()
  .describe(
    "The Admin API collection path. Plain entity name (e.g. 'services', " +
      "'routes', 'consumers', 'plugins', 'upstreams', 'certificates') or a " +
      "nested collection path (e.g. 'upstreams/my-upstream/targets', " +
      "'services/my-service/routes', 'consumers/bob/key-auth'). " +
      `Common values: ${COMMON_ENTITIES}.`,
  );

const workspaceField = z
  .string()
  .optional()
  .describe(
    "EE workspace to scope this request to. Overrides the configured default " +
      "workspace. Leave empty for OSS or the 'default' workspace.",
  );

// ---------------------------------------------------------------------------
// Generic CRUD tools
// ---------------------------------------------------------------------------

server.registerTool(
  "kong_list",
  {
    title: "List Kong entities",
    description:
      "List entities of a given type from the Kong Admin API (GET on a " +
      "collection). Supports filtering by tags and offset pagination. Use " +
      "fetch_all to automatically follow pagination and return every item.",
    inputSchema: {
      entity: entityField,
      size: z
        .number()
        .int()
        .min(1)
        .max(1000)
        .optional()
        .describe("Page size (number of items per page, default 100, max 1000)."),
      offset: z
        .string()
        .optional()
        .describe("Pagination cursor returned as `offset` by a previous page."),
      tags: z
        .array(z.string())
        .optional()
        .describe(
          "Filter by tags. Multiple tags are AND-combined (comma semantics).",
        ),
      fetch_all: z
        .boolean()
        .optional()
        .describe(
          "If true, automatically follow pagination and return all items in a " +
            "single array. Ignores offset.",
        ),
      workspace: workspaceField,
    },
  },
  async ({ entity, size, offset, tags, fetch_all, workspace }) =>
    run(async () => {
      const query: Record<string, unknown> = {};
      if (size) query.size = size;
      if (offset) query.offset = offset;
      if (tags && tags.length) query.tags = tags.join(",");
      if (fetch_all) {
        const items = await requestAll({ method: "GET", path: entity, query, workspace });
        return ok({ total: items.length, data: items });
      }
      const res = await request({ method: "GET", path: entity, query, workspace });
      return formatResponse(res);
    }),
);

server.registerTool(
  "kong_get",
  {
    title: "Get a Kong entity",
    description:
      "Fetch a single entity by id or name (GET /<entity>/<id>). Many Kong " +
      "entities accept either their UUID or their unique name/slug as the id.",
    inputSchema: {
      entity: entityField,
      id: z
        .string()
        .describe("The entity's id (UUID) or unique name/slug."),
      workspace: workspaceField,
    },
  },
  async ({ entity, id, workspace }) =>
    run(async () => {
      const res = await request({
        method: "GET",
        path: `${entity}/${encodeURIComponent(id)}`,
        workspace,
      });
      return formatResponse(res);
    }),
);

server.registerTool(
  "kong_create",
  {
    title: "Create a Kong entity",
    description:
      "Create a new entity (POST /<entity>). Pass the entity body as `data`. " +
      "Example: entity='services', data={ name:'example', url:'http://httpbin.org' }. " +
      "Tip: use kong_plugin_schema first when creating plugins to get valid config fields.",
    inputSchema: {
      entity: entityField,
      data: z
        .record(z.any())
        .describe("The entity object to create (JSON), per the Kong schema."),
      workspace: workspaceField,
    },
  },
  async ({ entity, data, workspace }) =>
    run(async () => {
      const res = await request({ method: "POST", path: entity, body: data, workspace });
      return formatResponse(res);
    }),
);

server.registerTool(
  "kong_update",
  {
    title: "Update a Kong entity",
    description:
      "Partially update an entity (PATCH /<entity>/<id>). Only the fields " +
      "supplied in `data` are changed.",
    inputSchema: {
      entity: entityField,
      id: z.string().describe("The entity's id (UUID) or unique name/slug."),
      data: z.record(z.any()).describe("Fields to update (JSON)."),
      workspace: workspaceField,
    },
  },
  async ({ entity, id, data, workspace }) =>
    run(async () => {
      const res = await request({
        method: "PATCH",
        path: `${entity}/${encodeURIComponent(id)}`,
        body: data,
        workspace,
      });
      return formatResponse(res);
    }),
);

server.registerTool(
  "kong_upsert",
  {
    title: "Upsert a Kong entity",
    description:
      "Create or replace an entity at a known id/name (PUT /<entity>/<id>). " +
      "Creates it if absent, fully replaces it if present.",
    inputSchema: {
      entity: entityField,
      id: z.string().describe("The id (UUID) or unique name/slug to upsert at."),
      data: z.record(z.any()).describe("The full entity object (JSON)."),
      workspace: workspaceField,
    },
  },
  async ({ entity, id, data, workspace }) =>
    run(async () => {
      const res = await request({
        method: "PUT",
        path: `${entity}/${encodeURIComponent(id)}`,
        body: data,
        workspace,
      });
      return formatResponse(res);
    }),
);

server.registerTool(
  "kong_delete",
  {
    title: "Delete a Kong entity",
    description: "Delete an entity (DELETE /<entity>/<id>). Returns HTTP 204 on success.",
    inputSchema: {
      entity: entityField,
      id: z.string().describe("The entity's id (UUID) or unique name/slug."),
      workspace: workspaceField,
    },
  },
  async ({ entity, id, workspace }) =>
    run(async () => {
      const res = await request({
        method: "DELETE",
        path: `${entity}/${encodeURIComponent(id)}`,
        workspace,
      });
      if (res.ok)
        return ok({ status: res.status, deleted: `${entity}/${id}`, data: res.data });
      return formatResponse(res);
    }),
);

// ---------------------------------------------------------------------------
// Universal request tool (covers everything else)
// ---------------------------------------------------------------------------

server.registerTool(
  "kong_request",
  {
    title: "Raw Kong Admin API request",
    description:
      "Make an arbitrary request to any Kong Admin API endpoint. Use this for " +
      "anything the CRUD tools don't cover: nested relations, RBAC, keyring, " +
      "schemas, /status, /config (DB-less), bulk operations, etc. " +
      "Examples: GET /status, GET /schemas/plugins/rate-limiting, " +
      "POST /config (declarative), GET /services/<id>/routes.",
    inputSchema: {
      method: z
        .enum(["GET", "POST", "PUT", "PATCH", "DELETE"])
        .describe("HTTP method."),
      path: z
        .string()
        .describe("Admin API path, e.g. '/services' or 'services/<id>/plugins'."),
      query: z
        .record(z.any())
        .optional()
        .describe("Query string parameters as an object."),
      body: z
        .any()
        .optional()
        .describe("Request body (JSON) for POST/PUT/PATCH."),
      workspace: workspaceField,
    },
  },
  async ({ method, path, query, body, workspace }) =>
    run(async () => {
      const res = await request({
        method: method as HttpMethod,
        path,
        query,
        body,
        workspace,
      });
      return formatResponse(res);
    }),
);

// ---------------------------------------------------------------------------
// Convenience / discovery tools
// ---------------------------------------------------------------------------

server.registerTool(
  "kong_node_info",
  {
    title: "Kong node info",
    description:
      "Get general node information (GET /): version, configuration, hostname, " +
      "plugins available on the server, and database mode.",
    inputSchema: {},
  },
  async () =>
    run(async () => formatResponse(await request({ method: "GET", path: "/" }))),
);

server.registerTool(
  "kong_node_status",
  {
    title: "Kong node status",
    description:
      "Get node health and metrics (GET /status): database reachability, " +
      "connection counts, and memory usage.",
    inputSchema: {},
  },
  async () =>
    run(async () =>
      formatResponse(await request({ method: "GET", path: "/status" })),
    ),
);

server.registerTool(
  "kong_list_workspaces",
  {
    title: "List workspaces (EE)",
    description: "List all workspaces (Enterprise). Equivalent to GET /workspaces.",
    inputSchema: {
      fetch_all: z
        .boolean()
        .optional()
        .describe("Follow pagination and return every workspace."),
    },
  },
  async ({ fetch_all }) =>
    run(async () => {
      if (fetch_all) {
        const items = await requestAll({ method: "GET", path: "workspaces" });
        return ok({ total: items.length, data: items });
      }
      return formatResponse(await request({ method: "GET", path: "workspaces" }));
    }),
);

server.registerTool(
  "kong_plugin_schema",
  {
    title: "Get plugin config schema",
    description:
      "Fetch the configuration schema for a plugin (GET /schemas/plugins/<name>). " +
      "Use this before creating/updating a plugin to learn the valid `config` " +
      "fields and their types/defaults. Example name: 'rate-limiting', " +
      "'key-auth', 'cors', 'jwt', 'acl'.",
    inputSchema: {
      name: z.string().describe("Plugin name, e.g. 'rate-limiting'."),
    },
  },
  async ({ name }) =>
    run(async () =>
      formatResponse(
        await request({
          method: "GET",
          path: `/schemas/plugins/${encodeURIComponent(name)}`,
        }),
      ),
    ),
);

// ---------------------------------------------------------------------------
// Connection configuration tools
// ---------------------------------------------------------------------------

server.registerTool(
  "kong_get_config",
  {
    title: "Show connection config",
    description:
      "Show the current Kong Admin API connection settings (admin URL, default " +
      "workspace, whether a token is set). The token value is masked.",
    inputSchema: {},
  },
  async () => ok(redactedConfig()),
);

server.registerTool(
  "kong_configure",
  {
    title: "Configure connection",
    description:
      "Override the Kong Admin API connection at runtime for this session: the " +
      "admin URL, admin token (Kong-Admin-Token), default workspace, and TLS " +
      "verification. Only the fields you pass are changed. Persist settings " +
      "across restarts via the KONG_ADMIN_URL / KONG_ADMIN_TOKEN / " +
      "KONG_WORKSPACE environment variables in your MCP client config.",
    inputSchema: {
      admin_url: z
        .string()
        .optional()
        .describe("Base URL of the Admin API, e.g. http://localhost:8001."),
      admin_token: z
        .string()
        .optional()
        .describe("Value for the Kong-Admin-Token header (RBAC token)."),
      workspace: z
        .string()
        .optional()
        .describe("Default EE workspace for subsequent requests."),
      insecure: z
        .boolean()
        .optional()
        .describe("Skip TLS certificate verification (self-signed admin endpoints)."),
    },
  },
  async ({ admin_url, admin_token, workspace, insecure }) =>
    run(async () => {
      updateConfig({
        ...(admin_url !== undefined ? { adminUrl: admin_url } : {}),
        ...(admin_token !== undefined ? { adminToken: admin_token } : {}),
        ...(workspace !== undefined ? { workspace } : {}),
        ...(insecure !== undefined ? { insecure } : {}),
      });
      return ok({ updated: true, config: redactedConfig() });
    }),
);

// ---------------------------------------------------------------------------
// Boot
// ---------------------------------------------------------------------------

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  // Log to stderr so we never corrupt the stdio JSON-RPC channel.
  console.error("kong-admin-mcp server running on stdio");
}

main().catch((err) => {
  console.error("Fatal error starting kong-admin-mcp:", err);
  process.exit(1);
});
