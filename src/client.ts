/**
 * Thin HTTP client around the Kong Admin API.
 *
 * Every Admin API endpoint is reachable through `request()`. The higher-level
 * helpers in index.ts build the right path/method and delegate here.
 */

import { ensureTlsDispatcher, getConfig } from "./config.js";

export type HttpMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

export interface RequestOptions {
  method: HttpMethod;
  /** Path relative to the admin base, e.g. "/services" or "services/{id}/routes". */
  path: string;
  /** Query string parameters. Arrays are repeated; objects/values are stringified. */
  query?: Record<string, unknown>;
  /** JSON request body. */
  body?: unknown;
  /** Workspace (EE) to scope this request to. Falls back to the configured default. */
  workspace?: string;
}

export interface KongResponse {
  status: number;
  ok: boolean;
  url: string;
  method: HttpMethod;
  /** Parsed JSON body when the response is JSON, otherwise the raw text. */
  data: unknown;
}

export class KongRequestError extends Error {
  constructor(
    message: string,
    public readonly status?: number,
    public readonly data?: unknown,
    public readonly url?: string,
  ) {
    super(message);
    this.name = "KongRequestError";
  }
}

function joinSegments(...parts: string[]): string {
  return (
    "/" +
    parts
      .map((p) => p.replace(/^\/+|\/+$/g, ""))
      .filter((p) => p.length > 0)
      .join("/")
  );
}

function buildUrl(opts: RequestOptions): string {
  const cfg = getConfig();
  const workspace = opts.workspace ?? cfg.workspace;

  // The path may already be absolute-ish (starts with /) or a collection name.
  const segments: string[] = [];
  if (workspace) segments.push(encodeURIComponent(workspace));
  segments.push(opts.path);

  const url = new URL(cfg.adminUrl + joinSegments(...segments));

  if (opts.query) {
    for (const [key, value] of Object.entries(opts.query)) {
      if (value === undefined || value === null) continue;
      if (Array.isArray(value)) {
        for (const v of value) url.searchParams.append(key, String(v));
      } else {
        url.searchParams.append(key, String(value));
      }
    }
  }
  return url.toString();
}

export async function request(opts: RequestOptions): Promise<KongResponse> {
  await ensureTlsDispatcher();
  const cfg = getConfig();
  const url = buildUrl(opts);

  const headers: Record<string, string> = {
    Accept: "application/json",
    ...cfg.extraHeaders,
  };
  if (cfg.adminToken) headers["Kong-Admin-Token"] = cfg.adminToken;

  const init: RequestInit = { method: opts.method, headers };
  if (opts.body !== undefined && opts.method !== "GET" && opts.method !== "DELETE") {
    headers["Content-Type"] = "application/json";
    init.body = JSON.stringify(opts.body);
  }

  let res: Response;
  try {
    res = await fetch(url, init);
  } catch (err) {
    const cause = err instanceof Error ? err.message : String(err);
    throw new KongRequestError(
      `Could not reach Kong Admin API at ${cfg.adminUrl} (${cause}). ` +
        `Check KONG_ADMIN_URL / the admin_url and that Kong is reachable.`,
      undefined,
      undefined,
      url,
    );
  }

  const text = await res.text();
  let data: unknown = text;
  const contentType = res.headers.get("content-type") || "";
  if (contentType.includes("application/json") && text.length > 0) {
    try {
      data = JSON.parse(text);
    } catch {
      data = text;
    }
  } else if (text.length === 0) {
    data = null;
  }

  if (res.status === 401 || res.status === 403) {
    throw new KongRequestError(
      `Authentication failed (HTTP ${res.status}). The Kong-Admin-Token is missing or invalid.`,
      res.status,
      data,
      url,
    );
  }

  return { status: res.status, ok: res.ok, url, method: opts.method, data };
}

/**
 * Follow Kong's `offset`-based pagination, collecting every page of a list
 * endpoint into a single array.
 */
export async function requestAll(opts: RequestOptions): Promise<unknown[]> {
  const collected: unknown[] = [];
  let offset: string | undefined;
  let guard = 0;
  do {
    const query = { ...(opts.query ?? {}) };
    if (offset) query.offset = offset;
    const res = await request({ ...opts, method: "GET", query });
    const body = res.data as { data?: unknown[]; offset?: string } | undefined;
    if (body && Array.isArray(body.data)) {
      collected.push(...body.data);
      offset = body.offset || undefined;
    } else {
      // Not a standard list response; return whatever we got.
      if (body !== undefined && body !== null) collected.push(body);
      offset = undefined;
    }
    guard += 1;
  } while (offset && guard < 1000);
  return collected;
}
