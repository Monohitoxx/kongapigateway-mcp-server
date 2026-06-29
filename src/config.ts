/**
 * Runtime configuration for the Kong Admin API connection.
 *
 * Initial values come from environment variables (set by the MCP client config),
 * and can be overridden at runtime via the `kong_configure` tool.
 */

export interface KongConfig {
  /** Base URL of the Kong Admin API, e.g. http://localhost:8001 (no trailing slash). */
  adminUrl: string;
  /** Value sent in the `Kong-Admin-Token` header (RBAC token). Optional for OSS. */
  adminToken?: string;
  /** Default workspace (EE) to scope requests to, when one is not given per-call. */
  workspace?: string;
  /** Skip TLS certificate verification (for self-signed admin endpoints). */
  insecure: boolean;
  /** Additional headers sent on every request. */
  extraHeaders: Record<string, string>;
}

function parseHeaders(raw: string | undefined): Record<string, string> {
  if (!raw) return {};
  const headers: Record<string, string> = {};
  // Format: "Name1: value1, Name2: value2" or JSON object.
  const trimmed = raw.trim();
  if (trimmed.startsWith("{")) {
    try {
      const obj = JSON.parse(trimmed);
      for (const [k, v] of Object.entries(obj)) headers[k] = String(v);
      return headers;
    } catch {
      // fall through to delimited parsing
    }
  }
  for (const pair of trimmed.split(/[,\n]/)) {
    const idx = pair.indexOf(":");
    if (idx === -1) continue;
    const name = pair.slice(0, idx).trim();
    const value = pair.slice(idx + 1).trim();
    if (name) headers[name] = value;
  }
  return headers;
}

function truthy(value: string | undefined): boolean {
  return /^(1|true|yes|on)$/i.test((value ?? "").trim());
}

function loadFromEnv(): KongConfig {
  return {
    adminUrl: (process.env.KONG_ADMIN_URL || "http://localhost:8001").replace(/\/+$/, ""),
    adminToken: process.env.KONG_ADMIN_TOKEN || undefined,
    workspace: process.env.KONG_WORKSPACE || undefined,
    insecure: truthy(process.env.KONG_TLS_INSECURE),
    extraHeaders: parseHeaders(process.env.KONG_ADMIN_HEADERS),
  };
}

let current: KongConfig = loadFromEnv();
let insecureApplied = false;

/** Returns the active configuration. */
export function getConfig(): KongConfig {
  return current;
}

/** Applies a partial override to the active configuration and returns the result. */
export function updateConfig(patch: Partial<KongConfig>): KongConfig {
  current = {
    ...current,
    ...patch,
    adminUrl: patch.adminUrl ? patch.adminUrl.replace(/\/+$/, "") : current.adminUrl,
    extraHeaders: patch.extraHeaders
      ? { ...current.extraHeaders, ...patch.extraHeaders }
      : current.extraHeaders,
  };
  return current;
}

/**
 * Lazily install a global undici dispatcher that skips TLS verification when
 * insecure mode is enabled. Done lazily so the dependency is only touched when
 * actually needed.
 */
export async function ensureTlsDispatcher(): Promise<void> {
  if (!current.insecure || insecureApplied) return;
  const { Agent, setGlobalDispatcher } = await import("undici");
  setGlobalDispatcher(new Agent({ connect: { rejectUnauthorized: false } }));
  insecureApplied = true;
}

/** Returns config with the token masked, for safe display. */
export function redactedConfig(): Record<string, unknown> {
  return {
    adminUrl: current.adminUrl,
    adminToken: current.adminToken ? maskToken(current.adminToken) : null,
    workspace: current.workspace ?? null,
    insecure: current.insecure,
    extraHeaders: Object.keys(current.extraHeaders),
  };
}

function maskToken(token: string): string {
  if (token.length <= 4) return "****";
  return `${token.slice(0, 2)}****${token.slice(-2)}`;
}
