#!/usr/bin/env node
/**
 * Autotask MCP identity proxy
 * ===========================
 * Sits in front of autotask-mcp (gateway mode) and adds per-user identity.
 *
 *   Copilot agent ──Bearer token (work sign-in)──▶ THIS PROXY ──▶ autotask-mcp ──▶ Autotask
 *
 * For every MCP request the proxy:
 *   1. Validates the Entra ID bearer token (JWKS / RS256: signature, tenant,
 *      issuer, audience, scope, expiry) — this is "who is asking".
 *   2. Resolves the user's work email (UPN) to their Autotask resource ID:
 *      override map → in-memory cache → live Autotask lookup by email.
 *   3. Forwards the request to autotask-mcp with:
 *        X-API-Key / X-API-Secret / X-Integration-Code   (the shared keycard)
 *        X-Impersonation-Resource-Id                     (the sticky note)
 *        X-Gateway-S2S                                   (HMAC proof it's us)
 *
 * Unauthenticated MCP calls get the standard 401 challenge (WWW-Authenticate +
 * RFC 9728 protected-resource metadata) — the same shape CIPP's endpoint
 * presents, which is what the M365 Agents Toolkit's OAuth registration expects.
 *
 * Zero dependencies. Node 20+.
 *
 * Config (env): see .env.example
 */

import { createServer } from 'node:http';
import { createHmac, createVerify, createPublicKey } from 'node:crypto';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';

// ------------------------------------------------------------------ config
function safeJson(raw, fallback) {
  try {
    return raw ? JSON.parse(raw) : fallback;
  } catch {
    return fallback;
  }
}

export const CFG = {
  port: Number(process.env.PORT || 8080),
  host: process.env.HOST || '', // '' → 0.0.0.0 in prod, forced 127.0.0.1 in dev
  upstream: (process.env.UPSTREAM_URL || 'http://autotask-mcp:8080').replace(/\/+$/, ''),
  atUsername: process.env.AUTOTASK_USERNAME || '',
  atSecret: process.env.AUTOTASK_SECRET || '',
  atIntegrationCode: process.env.AUTOTASK_INTEGRATION_CODE || '',
  s2sSecret: process.env.S2S_SECRET || '',
  tenantId: process.env.TENANT_ID || '',
  // Bicep passes AUDIENCE as a comma-joined list (client id + Entra-SSO URI); accept any.
  audiences: (process.env.AUDIENCE || '').split(',').map((s) => s.trim()).filter(Boolean),
  requiredScope: process.env.REQUIRED_SCOPE || '', // e.g. "autotask_access"
  // App roles of which the token must carry at least one (reads included), comma-separated,
  // e.g. "Autotask.User,Autotask.Writer" so a writer needn't also hold the user role. Empty = not enforced.
  requiredAppRoles: (process.env.REQUIRED_APP_ROLE || '').split(',').map((s) => s.trim()).filter(Boolean),
  writeAppRole: process.env.WRITE_APP_ROLE || '', // e.g. "Autotask.Writer"; empty = REQUIRED_APP_ROLE gates writes too
  allowedClientApps: (process.env.ALLOWED_CLIENT_APPS || '').split(',').map((s) => s.trim()).filter(Boolean), // azp allow-list
  exactEmailOnly: (process.env.EXACT_EMAIL_MATCH_ONLY ?? 'true').toLowerCase() !== 'false', // F5: no loose single match
  logFormat: (process.env.LOG_FORMAT || '').toLowerCase(), // 'json' → structured audit record (F6)
  publicBase: (process.env.PUBLIC_BASE_URL || '').replace(/\/+$/, ''), // F8: metadata base instead of Host
  // edge cases: {"someone@company.com": 12345} — keys normalised to lowercase
  // so a mixed-case entry still matches the lowercased UPN lookup
  overrides: Object.fromEntries(
    Object.entries(safeJson(process.env.OVERRIDE_MAP, {}) || {}).map(([k, v]) => [String(k).toLowerCase(), v])
  ),
  // F2 fail-safe: read-only unless explicitly set to "false".
  readOnly: String(process.env.READ_ONLY ?? 'true').toLowerCase() !== 'false',
};

const log = (...a) => console.log(new Date().toISOString(), ...a);

// F6: one structured audit record per call when LOG_FORMAT=json; plain line otherwise.
function logCall(e) {
  if (CFG.logFormat === 'json') {
    log(JSON.stringify({
      time: new Date().toISOString(), oid: e.oid, upn: e.upn, azp: e.azp, resourceId: e.resourceId,
      tool: e.tool, outcome: e.outcome || 'forwarded', status: e.status, durationMs: e.durationMs,
      ...(e.reason && { reason: e.reason }),
    }));
  } else {
    log(`${e.method} /mcp user=${e.upn} resource=${e.resourceId} → ${e.status} (${e.durationMs}ms)`);
  }
}

function httpError(status, message) {
  const e = new Error(message);
  e.status = status;
  return e;
}

// ------------------------------------------------- config validation (fail fast)
// Stolen from the WYRE MCP servers: a copied example value must not boot the
// proxy and then 401 every request. Refuse to start on empty/placeholder
// secrets; PROXY_ALLOW_INSECURE_DEV=1 bypasses the empty-secret check only
// (a placeholder is never bypassed), for local development.
const KNOWN_PLACEHOLDERS = new Set([
  'replace-with-a-real-secret', 'your-s2s-secret', 'your-secret', 'changeme',
  'change-me', 'change_me', 'placeholder', 'secret', 'example', 'replace-me', 's2s-secret',
  'api-user@example.com',
  // stolen from autotask-mcp's KNOWN_S2S_PLACEHOLDERS:
  'password', 'test', 'testing', 'dummy', 'todo', 'fixme', 'replace_me',
  'xxx', 'xxxx', 'none', 'null', 'undefined', 'set-me', 'setme', 's2s_secret', 'conduit_s2s_secret',
]);
// An unresolved config template like ${user_config.s2s_secret} is never a real
// secret (stolen from autotask-mcp).
const UNRESOLVED_TEMPLATE = /^\$\{.+\}$/;
export function isPlaceholder(value) {
  if (typeof value !== 'string') return false;
  const t = value.trim();
  if (!t) return false;
  return UNRESOLVED_TEMPLATE.test(t) || KNOWN_PLACEHOLDERS.has(t.toLowerCase());
}

/** 127.0.0.1, the rest of 127.0.0.0/8, localhost, and ::1 (incl. bracketed / IPv4-mapped). */
export function isLoopbackBindHost(host) {
  const normalized = String(host).trim().toLowerCase().replace(/^\[(.+)\]$/, '$1');
  if (normalized === 'localhost' || normalized === '::1') return true;
  const bare = normalized.startsWith('::ffff:') ? normalized.slice('::ffff:'.length) : normalized;
  const parts = bare.split('.');
  if (parts.length !== 4) return false;
  if (parts.some((p) => !/^\d{1,3}$/.test(p) || Number(p) > 255)) return false;
  return parts[0] === '127';
}

/**
 * Resolve the effective bind host. No real S2S secret ⇒ dev mode ⇒ force
 * 127.0.0.1 (and refuse a non-loopback HOST). Real secret ⇒ honor HOST
 * (default 0.0.0.0). Pure (no process.exit) so it's unit-testable.
 */
export function resolveBindHost(env = process.env) {
  const s2s = (env.S2S_SECRET || '').trim();
  const hasRealS2s = s2s && !isPlaceholder(s2s);
  const requestedHost = (env.HOST || '').trim();
  const errors = [];
  let host;
  if (!hasRealS2s) {
    if (requestedHost && !isLoopbackBindHost(requestedHost)) {
      errors.push(`HOST=${requestedHost} is not loopback but S2S_SECRET is not a real secret — set a real secret or bind to 127.0.0.1`);
    }
    host = '127.0.0.1';
  } else {
    host = requestedHost || '0.0.0.0';
  }
  return { host, errors };
}

function validateConfig() {
  const errors = [];
  const warnings = [];
  const insecureDev = process.env.PROXY_ALLOW_INSECURE_DEV === '1';

  const s2s = (CFG.s2sSecret || '').trim();
  if (isPlaceholder(s2s)) {
    errors.push('S2S_SECRET is a known placeholder — generate one with `openssl rand -hex 32` (must match autotask-mcp CONDUIT_S2S_SECRET)');
  } else if (!s2s) {
    if (insecureDev) warnings.push('PROXY_ALLOW_INSECURE_DEV=1: S2S_SECRET empty — S2S signing uses an empty key (local dev only)');
    else errors.push('S2S_SECRET is empty — set it (must match autotask-mcp CONDUIT_S2S_SECRET), or set PROXY_ALLOW_INSECURE_DEV=1 for local dev');
  }

  for (const [name, val] of [
    ['AUTOTASK_USERNAME', CFG.atUsername],
    ['AUTOTASK_SECRET', CFG.atSecret],
    ['AUTOTASK_INTEGRATION_CODE', CFG.atIntegrationCode],
  ]) {
    if (!val || isPlaceholder(val)) warnings.push(`${name} is missing or a placeholder — Autotask resource lookup will fail`);
  }

  // Override values must be positive integers (Autotask resource IDs). A
  // non-integer would be sanitised to garbage upstream and silently degrade to
  // "run as the API user", so drop it with a warning instead (stolen from
  // autotask-mcp's parseImpersonationResourceId contract).
  for (const [email, id] of Object.entries(CFG.overrides)) {
    if (!Number.isInteger(id) || id <= 0) {
      warnings.push(`OVERRIDE_MAP["${email}"] = ${JSON.stringify(id)} is not a positive integer — ignored`);
      delete CFG.overrides[email];
    }
  }

  // Bind host: no real S2S secret → dev mode → force loopback (and refuse a
  // non-loopback HOST). Real secret → honor HOST (default 0.0.0.0).
  const { host, errors: hostErrors } = resolveBindHost();
  errors.push(...hostErrors);

  for (const w of warnings) console.warn('CONFIG WARNING:', w);
  if (errors.length) {
    for (const e of errors) console.error('CONFIG ERROR:', e);
    process.exit(1);
  }
  return host;
}

// ---------------------------------------------------------- token validation
let jwksCache = null;
let jwksFetchedAt = 0;

async function getJwks(force = false) {
  if (!force && jwksCache && Date.now() - jwksFetchedAt < 10 * 60 * 1000) return jwksCache;
  const wellKnown = `https://login.microsoftonline.com/${CFG.tenantId}/v2.0/.well-known/openid-configuration`;
  const oc = await (await fetch(wellKnown)).json();
  jwksCache = await (await fetch(oc.jwks_uri)).json();
  jwksFetchedAt = Date.now();
  return jwksCache;
}

function b64urlToJson(b64url) {
  const b64 = b64url.replace(/-/g, '+').replace(/_/g, '/');
  const pad = b64.length % 4 === 0 ? '' : '='.repeat(4 - (b64.length % 4));
  return JSON.parse(Buffer.from(b64 + pad, 'base64').toString('utf8'));
}

/**
 * Validate an Entra ID v2 token. Returns claims (with `upn`) or throws.
 *
 * NOTE for local testing: without a real sign-in flow you can mint test
 * tokens with `az account get-access-token` / graph explorer, or point the
 * agent's dev OAuth registration at this tenant. The MCP Inspector flow
 * (used for CIPP) works here too once the resource app exists.
 */
async function validateToken(token) {
  const [h64, p64, s64] = String(token).split('.');
  if (!h64 || !p64 || !s64) throw httpError(401, 'malformed token');

  let header, claims;
  try {
    header = b64urlToJson(h64);
    claims = b64urlToJson(p64);
  } catch {
    throw httpError(401, 'malformed token');
  }
  const sig = Buffer.from(s64.replace(/-/g, '+').replace(/_/g, '/'), 'base64');

  if (header.alg !== 'RS256') throw httpError(401, `unsupported alg ${header.alg}`);

  let jwks = await getJwks();
  let jwk = jwks.keys.find((k) => k.kid === header.kid);
  if (!jwk) {
    // F10: Microsoft rotates signing keys; refresh once before giving up.
    jwks = await getJwks(true);
    jwk = jwks.keys.find((k) => k.kid === header.kid);
  }
  if (!jwk) throw httpError(401, 'unknown signing key');
  const publicKey = createPublicKey({ key: jwk, format: 'jwk' });

  const ok = createVerify('RSA-SHA256').update(`${h64}.${p64}`).verify(publicKey, sig);
  if (!ok) throw httpError(401, 'bad signature');

  const now = Math.floor(Date.now() / 1000);
  const SKEW = 30; // seconds of clock-skew tolerance
  // Fail closed: a token with no exp is rejected (a non-expiring token is a risk).
  if (typeof claims.exp !== 'number' || claims.exp + SKEW < now) throw httpError(401, 'token expired (or missing exp)');
  if (typeof claims.nbf === 'number' && claims.nbf - SKEW > now) throw httpError(401, 'token not yet valid');
  // Fail closed: when a tenant is configured, tid and iss MUST be present and match.
  if (CFG.tenantId) {
    if (!claims.tid || claims.tid !== CFG.tenantId) throw httpError(401, 'wrong tenant');
    // v2 only: the resource app sets requestedAccessTokenVersion 2, and Entra issues
    // the version the resource requests whichever endpoint the client used.
    const expectedIss = `https://login.microsoftonline.com/${CFG.tenantId}/v2.0`;
    if (!claims.iss || claims.iss !== expectedIss) throw httpError(401, 'wrong issuer');
  }
  const audiences = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (CFG.audiences.length && !CFG.audiences.some((a) => audiences.includes(a))) throw httpError(401, 'wrong audience');
  // F3: only the configured client apps (Copilot token store / OAuth client) may call.
  if (CFG.allowedClientApps.length && !CFG.allowedClientApps.includes(claims.azp)) throw httpError(401, 'client not allowed');
  if (claims.idtyp === 'app') throw httpError(401, 'app-only token');
  // Entra JWT access tokens use 'scp' (not 'scope') for delegated permissions.
  if (CFG.requiredScope && !String(claims.scp || claims.scope || '').split(' ').includes(CFG.requiredScope)) {
    throw httpError(401, 'missing required scope');
  }

  const upn = claims.upn || claims.preferred_username;
  if (!upn) throw httpError(401, 'token has no upn claim');
  return { ...claims, upn };
}

// ---------------------------------------------------- email → Autotask resource
let zoneUrl = null;
export const resourceCache = new Map(); // upn (lowercase) → { id: number|null, at: epochMs }
const POS_TTL = 10 * 60 * 1000; // positive results: 10 min (resource IDs are stable)
const NEG_TTL = 30 * 1000; // negative results: 30 s (don't hammer Autotask for a missing user)
const API_TIMEOUT_MS = 30 * 1000; // direct Autotask API calls: 30 s (don't hang on a slow zone)
export const MAX_CACHE_ENTRIES = 10_000; // stolen from autotask-mcp: bound memory, evict oldest
const inflight = new Map(); // upn → Promise<number|null> — dedup concurrent lookups (stolen)

export function cacheSet(key, entry) {
  if (resourceCache.size >= MAX_CACHE_ENTRIES && !resourceCache.has(key)) {
    const oldest = resourceCache.keys().next().value; // Map preserves insertion order
    if (oldest !== undefined) resourceCache.delete(oldest);
  }
  resourceCache.delete(key);
  resourceCache.set(key, entry);
}

function cacheGet(key) {
  const e = resourceCache.get(key);
  if (!e) return undefined;
  const ttl = e.id === null ? NEG_TTL : POS_TTL;
  if (Date.now() - e.at > ttl) {
    resourceCache.delete(key);
    return undefined;
  }
  return e.id; // number, or null (a cached "not found")
}

/** Autotask zone for the shared API user (unauthenticated lookup, cached). */
async function getZoneUrl() {
  if (zoneUrl) return zoneUrl;
  const res = await fetch(
    `https://webservices.autotask.net/atservicesrest/v1.0/zoneInformation?user=${encodeURIComponent(CFG.atUsername)}`,
    { signal: AbortSignal.timeout(API_TIMEOUT_MS) }
  );
  if (!res.ok) throw httpError(502, `Autotask zone lookup failed: HTTP ${res.status}`);
  const body = await res.json();
  if (!body.url) throw httpError(502, 'Autotask zone lookup returned no url');
  zoneUrl = String(body.url).replace(/\/+$/, '');
  log(`resolved Autotask zone: ${zoneUrl}`);
  return zoneUrl;
}

/**
 * Resolve the caller's Autotask resource ID.
 * Priority: override map → in-memory cache → live Autotask lookup by email.
 */
export async function resolveResourceId(upn, oid) {
  const upnKey = upn.toLowerCase();
  // F4: cache on the stable oid; the UPN is only the Autotask lookup value.
  const key = oid || upnKey;

  if (CFG.overrides[upnKey] !== undefined) return CFG.overrides[upnKey];
  const cached = cacheGet(key);
  if (cached !== undefined) {
    if (cached === null) throw httpError(403, `no Autotask resource for ${upn} (cached) — add an OVERRIDE_MAP entry or fix the resource email`);
    return cached;
  }

  // Dedup concurrent lookups for the same user so a burst doesn't fire N
  // identical Autotask queries (stolen from autotask-mcp's inflight map).
  const pending = inflight.get(key);
  if (pending) return pending;

  const lookup = (async () => {
    const zone = await getZoneUrl();
    const res = await fetch(`${zone}/v1.0/Resources/query`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        ApiIntegrationcode: CFG.atIntegrationCode,
        UserName: CFG.atUsername,
        Secret: CFG.atSecret,
      },
      body: JSON.stringify({
        // Filter to ACTIVE resources so a departed tech's record is never
        // impersonated (stolen from autotask-mcp's resolveResourceIdByEmail).
        filter: [
          { op: 'eq', field: 'email', value: upn },
          { op: 'eq', field: 'isActive', value: true },
        ],
        MaxRecords: 5,
      }),
      signal: AbortSignal.timeout(API_TIMEOUT_MS),
    });
    if (!res.ok) throw httpError(502, `Autotask resource lookup failed: HTTP ${res.status}`);
    const body = await res.json();
    const items = body.items || [];
    // A full page means "too many to be sure" — fail closed (autotask-mcp's rule).
    if (items.length >= 5) {
      cacheSet(key, { id: null, at: Date.now() });
      throw httpError(403, `too many Autotask resources for ${upn} (result page full) — add an OVERRIDE_MAP entry`);
    }
    // Fail closed: prefer an exact (case-insensitive) email match among ACTIVE
    // rows. Autotask `eq` can be loose, so a single result is unambiguous, but
    // multiple results with no exact match is a wrong-person risk — reject.
    const active = items.filter((r) => r.isActive !== false);
    const exact = active.find((r) => String(r.email || '').toLowerCase() === upnKey);
    // F5: exact case-insensitive match only (unless EXACT_EMAIL_MATCH_ONLY=false).
    const match = CFG.exactEmailOnly ? exact : (exact || (active.length === 1 ? active[0] : null));
    if (!match || match.id === undefined) {
      cacheSet(key, { id: null, at: Date.now() });
      throw httpError(403, `no unambiguous Autotask resource for ${upn} (${items.length} match(es)) — add an OVERRIDE_MAP entry or fix the resource email`);
    }
    cacheSet(key, { id: match.id, at: Date.now() });
    log(`resolved ${upn} → Autotask resource ${match.id}${exact ? '' : ' (single loose match)'}`);
    return match.id;
  })();

  inflight.set(key, lookup);
  try {
    return await lookup;
  } finally {
    inflight.delete(key);
  }
}

// ------------------------------------------------- read-only tool gating
// autotask-mcp tool prefixes: search_(35) get_(22) list_(7) = read;
// create_(24) update_(12) delete_(6) + raw_request = write.
const READ_PREFIXES = ['search_', 'get_', 'list_', 'test_', 'docs_'];
const READ_EXACT = new Set(['autotask_router', 'autotask_list_categories', 'autotask_list_category_tools']);
const WRITE_EXACT = new Set(['autotask_raw_request']);
// Tool names the upstream marked `annotations.readOnlyHint: true`, harvested
// from tools/list. The vendor's own classification is authoritative, so it
// takes precedence over the prefix heuristics below (which remain the
// fail-safe for tools seen before the first tools/list).
export const readOnlyHints = new Set();

export function isWriteTool(name) {
  if (!name) return false;
  if (WRITE_EXACT.has(name)) return true;
  if (readOnlyHints.has(name)) return false;
  if (READ_EXACT.has(name)) return false;
  const bare = String(name).replace(/^autotask_/, '');
  return !READ_PREFIXES.some((p) => bare.startsWith(p));
}

/**
 * In READ_ONLY mode, inspect a parsed tools/call JSON-RPC message (or a batch
 * of them) and return the offending tool name if any is a write. Handles the
 * lazy-loading meta-tool (autotask_execute_tool carries the real tool in
 * arguments.tool) and JSON-RPC batch arrays.
 */
const RAW_REQUEST = 'autotask_raw_request';
// F1/F3: explicit tool allow-list (Bicep TOOL_ALLOWLIST). Empty = allow all.
export const TOOL_ALLOWLIST = new Set(
  (process.env.TOOL_ALLOWLIST || '').split(',').map((s) => s.trim()).filter(Boolean)
);

/** The tool a tools/call actually targets: the nested tool for the meta-tool, else the name. */
export function targetTool(r) {
  const name = r?.params?.name;
  if (name !== 'autotask_execute_tool') return name;
  // F1: upstream's meta-tool requires `toolName`; `tool` is a legacy fallback.
  return r.params?.arguments?.toolName ?? r.params?.arguments?.tool ?? '__missing__';
}

export function writeToolInCall(rpc) {
  if (!CFG.readOnly || !rpc) return null;
  for (const r of Array.isArray(rpc) ? rpc : [rpc]) {
    if (r?.method !== 'tools/call') continue;
    const tool = targetTool(r);
    if (isWriteTool(tool)) return tool;
  }
  return null;
}

/**
 * Full gateway policy (F1/F3/F5): raw_request always blocked, allow-list enforced,
 * and writes need read-only-off plus the writer role. Returns a reason or null.
 */
export const readOnlyRefusal = (tool) => `read-only pilot: ${tool} changes data, and writes are turned off`;

const hasAnyRole = (claims, roles) => !roles.length || roles.some((r) => (claims?.roles || []).includes(r));

/** Whether the token carries one of REQUIRED_APP_ROLE's roles (true when none is configured). */
export const hasRequiredRole = (claims) => hasAnyRole(claims, CFG.requiredAppRoles);

/** The roles a write needs (any one): WRITE_APP_ROLE, else REQUIRED_APP_ROLE's (empty = none). */
const writeRoles = () => (CFG.writeAppRole ? [CFG.writeAppRole] : CFG.requiredAppRoles);

/** Whether this caller may write: READ_ONLY off and, when a write role is set, the token carries it. */
export function canWrite(claims) {
  return !CFG.readOnly && hasAnyRole(claims, writeRoles());
}

export function writeRefusal(tool) {
  return CFG.readOnly ? readOnlyRefusal(tool) : `write not permitted: ${tool} needs the ${writeRoles().join(' or ')} role`;
}

export function policyDecision(rpc, claims) {
  if (!rpc) return null;
  for (const r of Array.isArray(rpc) ? rpc : [rpc]) {
    if (r?.method !== 'tools/call') continue;
    const name = r.params?.name;
    const tool = targetTool(r);
    if (tool === RAW_REQUEST) return `blocked: ${RAW_REQUEST}`;
    if (TOOL_ALLOWLIST.size && (!TOOL_ALLOWLIST.has(name) || !TOOL_ALLOWLIST.has(tool))) {
      return `not allow-listed: ${tool}`;
    }
    if (isWriteTool(tool) && !canWrite(claims)) return writeRefusal(tool);
  }
  return null;
}

// ------------------------------------------- split of the lazy-loading runner
// Copilot decides per tool name whether to ask for confirmation (readOnlyHint).
// The upstream runs every tool through one meta-tool, so the proxy advertises it
// as two: a read runner (no prompt) and a write runner (prompts). Both are
// renamed back to the upstream meta-tool before forwarding.
export const EXEC_TOOL = 'autotask_execute_tool';
export const EXEC_READ = 'autotask_execute_read';
export const EXEC_WRITE = 'autotask_execute_write';

function execVariant(upstreamTool, name, description, readOnly) {
  return { ...upstreamTool, name, description, annotations: { ...upstreamTool.annotations, readOnlyHint: readOnly } };
}

/**
 * Rewrite tools/call requests for the split runners to the upstream meta-tool,
 * in place. Returns { reason, changed }: a rejection reason (or null) and
 * whether anything was renamed. A read runner naming a write
 * tool is rejected; the unadvertised upstream runner is rejected so a write
 * can't skip the confirming tool.
 */
export function rewriteSplitExecute(rpc, claims) {
  const writer = canWrite(claims);
  let changed = false;
  for (const r of !rpc ? [] : Array.isArray(rpc) ? rpc : [rpc]) {
    if (r?.method !== 'tools/call') continue;
    const name = r.params?.name;
    if (name === EXEC_TOOL) {
      const use = writer ? `${EXEC_READ} or ${EXEC_WRITE}` : EXEC_READ;
      return { reason: `call ${use}, not ${EXEC_TOOL}`, changed };
    }
    if (name !== EXEC_READ && name !== EXEC_WRITE) continue;
    r.params.name = EXEC_TOOL;
    changed = true;
    const target = targetTool(r);
    if (target === '__missing__') return { reason: `${name} needs toolName`, changed };
    if (name === EXEC_READ && isWriteTool(target)) {
      return { reason: writer ? `${target} changes data: call it with ${EXEC_WRITE}` : writeRefusal(target), changed };
    }
  }
  return { reason: null, changed };
}

/** Mutate a parsed tools/list result: split the runner, set readOnlyHint everywhere, add docs tools. */
function annotateToolsList(obj, claims) {
  const tools = obj.result.tools;
  const out = [];
  for (const t of tools) {
    if (t?.name === EXEC_TOOL) {
      out.push(execVariant(t, EXEC_READ,
        `Run a read-only Autotask tool by name (search_*, get_*, list_* tools) after finding it with autotask_list_category_tools or autotask_router. Tools that create, update or delete data are rejected here; use ${EXEC_WRITE} for those.`,
        true));
      if (canWrite(claims)) {
        out.push(execVariant(t, EXEC_WRITE,
          'Run an Autotask tool that creates, updates or deletes data (create_*, update_*, delete_* tools). The user is asked to confirm before it runs.',
          false));
      }
      continue;
    }
    const readOnly = !isWriteTool(t?.name) && t?.annotations?.readOnlyHint !== false;
    out.push({ ...t, annotations: { ...t?.annotations, readOnlyHint: readOnly } });
  }
  for (const tool of [DOCS_TOOL, DOCS_GET_TOOL]) {
    if (!out.some((t) => t.name === tool.name)) out.push(tool);
  }
  obj.result.tools = out;
}

// ------------------------------------------------------- docs-as-tools
// CIPP's MCP exposes SearchDocs/GetDoc over its own documentation; autotask-mcp
// has no equivalent. The proxy injects the docs tools into tools/list and
// answers tools/call for them locally, over a small markdown corpus in ./docs.
// (Live field schema is provided upstream by autotask_get_field_info, which
// inherits the proxy's impersonation header via the normal request path.)
const DOCS_DIR = process.env.DOCS_DIR || fileURLToPath(new URL('./docs/', import.meta.url));
const docs = new Map(); // relative path (e.g. "entities/Tasks.md") → markdown
function loadDocs(dir, rel = '') {
  for (const f of readdirSync(dir)) {
    const full = path.join(dir, f);
    const relPath = rel ? `${rel}/${f}` : f;
    if (f.endsWith('.md')) {
      docs.set(relPath, readFileSync(full, 'utf8'));
    } else if (f !== '.git') {
      try {
        if (statSync(full).isDirectory()) loadDocs(full, relPath);
      } catch { /* ignore */ }
    }
  }
}
try {
  loadDocs(DOCS_DIR);
} catch {
  /* no docs dir — docs tools return "no docs" */
}

export const DOCS_TOOL = {
  name: 'autotask_docs_search',
  description:
    'Search the Autotask knowledge base: product concepts (tickets vs service calls vs projects, checklists, schedules, time entries), the full REST API entity reference (field names, types, relationships), and your team\'s MSP conventions. Use it when unsure about Autotask semantics BEFORE calling other tools. Returns matching doc names — pass one to autotask_docs_get for the full text.',
  inputSchema: {
    type: 'object',
    properties: {
      query: { type: 'string', description: 'What you want to know, in plain language' },
      maxResults: { type: 'integer', description: 'Number of results (default 3, max 6)' },
    },
    required: ['query'],
  },
  annotations: { readOnlyHint: true },
};

export const DOCS_GET_TOOL = {
  name: 'autotask_docs_get',
  description:
    'Fetch the full text of a specific Autotask knowledge-base doc by name (a name returned by autotask_docs_search). Use it to read a complete doc — e.g. an entity\'s full field list, or a how-to guide. Names look like "Tasks", "entities/TimeEntries.md", or "autotask-core-objects.md".',
  inputSchema: {
    type: 'object',
    properties: {
      name: { type: 'string', description: 'Doc name, e.g. "Tasks" or "entities/Tasks.md"' },
    },
    required: ['name'],
  },
  annotations: { readOnlyHint: true },
};

function firstSnippet(md, chars = 400) {
  const body = md.replace(/^#+\s.*\n?/, '').trim();
  return body.slice(0, chars) + (body.length > chars ? '…' : '');
}

/**
 * Resolve a doc by name. Accepts the stored key ("entities/Tasks.md"), a bare
 * entity name ("Tasks"), or a filename ("Tasks.md") and returns its markdown.
 */
export function getDoc(name) {
  if (!name) return null;
  const n = String(name).trim().replace(/^\.\//, '').replace(/\/+$/, '');
  if (docs.has(n)) return docs.get(n);
  const withMd = n.endsWith('.md') ? n : `${n}.md`;
  if (docs.has(withMd)) return docs.get(withMd);
  for (const [k, v] of docs) {
    if (k === withMd || k.endsWith(`/${withMd}`)) return v;
  }
  return null;
}

/** Tiny keyword search over the markdown corpus (no deps, no model). */
export function searchDocs(query, maxResults = 3) {
  const q = String(query).toLowerCase();
  const terms = q.split(/\W+/).filter((t) => t.length > 2);
  if (!terms.length) return [];
  // Field/schema queries want the API reference; how-to queries want the
  // curated guidance. Only boost curated docs for non-field queries.
  const isFieldQuery = /\b(field|fields|type|schema|property|column|api)\b/.test(q);
  const scored = [];
  for (const [name, content] of docs) {
    const lower = content.toLowerCase();
    let score = 0;
    for (const t of terms) {
      score += lower.split(t).length - 1;
      if (name.toLowerCase().includes(t)) score += 5;
    }
    if (score > 0) {
      if (!name.startsWith('entities/') && !isFieldQuery) score += 20;
      scored.push({ name, score, snippet: firstSnippet(content) });
    }
  }
  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, Math.min(maxResults, 6));
}

function respondDocsCall(res, rpc) {
  const args = rpc.params?.arguments || {};
  let text;
  if (rpc.params?.name === DOCS_GET_TOOL.name) {
    const doc = getDoc(args.name);
    text = doc
      ? doc.length > 24000
        ? doc.slice(0, 24000) + '\n…[truncated]'
        : doc
      : `No doc named "${args.name}". Use autotask_docs_search to find the right name.`;
    log(`docs get: "${args.name}" → ${doc ? doc.length + ' chars' : 'not found'}`);
  } else {
    const query = String(args.query || '');
    const maxResults = Number(args.maxResults || 3);
    const results = searchDocs(query, maxResults);
    text = results.length
      ? results.map((r) => `### ${r.name}\n${r.snippet}`).join('\n\n')
      : 'No matching docs found. Try different keywords, or ask the user what they mean.';
    log(`docs search: "${query}" → ${results.length} result(s)`);
  }
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(
    JSON.stringify({
      jsonrpc: '2.0',
      id: rpc.id ?? null,
      result: { content: [{ type: 'text', text }], isError: false },
    })
  );
}

/** Record the upstream's own read-only classification (annotations.readOnlyHint). */
function harvestReadOnlyHints(obj) {
  for (const tool of obj?.result?.tools || []) {
    if (tool?.annotations?.readOnlyHint === true && tool?.name) readOnlyHints.add(tool.name);
  }
}

/**
 * Transform a tools/list response (JSON or SSE): split the runner, annotate,
 * add the docs tools. Returns the transformed body as a string, or null.
 */
export async function transformToolsList(upstream, claims) {
  const chunks = [];
  const reader = upstream.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
  }
  const raw = Buffer.concat(chunks).toString('utf8');
  const ct = upstream.headers.get('content-type') || '';

  const merge = (obj) => {
    harvestReadOnlyHints(obj);
    if (!Array.isArray(obj?.result?.tools)) return false;
    annotateToolsList(obj, claims);
    return true;
  };

  if (ct.includes('application/json')) {
    try {
      const parsed = JSON.parse(raw);
      if (merge(parsed)) return JSON.stringify(parsed);
    } catch { /* fall through */ }
    return null;
  }
  if (ct.includes('text/event-stream')) {
    let changed = false;
    const out = raw.replace(/(data:\s*)(\{[\s\S]*?\})(\n\n)/g, (m, pre, data, post) => {
      try {
        const parsed = JSON.parse(data);
        if (merge(parsed)) {
          changed = true;
          return pre + JSON.stringify(parsed) + post;
        }
      } catch { /* not the response event */ }
      return m;
    });
    return changed ? out : null;
  }
  return null;
}

/** Strip control chars + cap length on any user-derived value we put in a header. */
export function sanitizeHeaderValue(value, maxLen = 256) {
  return String(value ?? '').replace(/[\x00-\x1f\x7f]/g, '').trim().slice(0, maxLen);
}

// Forward every inbound mcp-* header (Mcp-Session-Id, MCP-Protocol-Version, and the
// 2026-07-28 Mcp-Method / Mcp-Name the upstream SDK requires on modern requests).
// Mcp-Name can mirror a resource URI, so allow more than the default cap.
export function mcpForwardHeaders(reqHeaders) {
  const out = {};
  for (const [name, value] of Object.entries(reqHeaders || {})) {
    if (!name.toLowerCase().startsWith('mcp-') || value === undefined) continue;
    const v = sanitizeHeaderValue(Array.isArray(value) ? value.join(', ') : value, 4096);
    if (v) out[name.toLowerCase()] = v;
  }
  return out;
}

// ------------------------------------------------------------------- S2S
function s2sHeader() {
  const t = Math.floor(Date.now() / 1000);
  const v1 = createHmac('sha256', CFG.s2sSecret).update(`t=${t}`).digest('hex');
  return `t=${t},v1=${v1}`;
}

// --------------------------------------------------------------- 401 + metadata
function hostOf(req) {
  return req.headers.host || `127.0.0.1:${CFG.port}`;
}

// F8: configured PUBLIC_BASE_URL wins; fall back to the request Host.
function baseUrl(req) {
  return CFG.publicBase || `https://${hostOf(req)}`;
}

// A bare scope resolves to Microsoft Graph, so advertise it under the app's
// Application ID URI (the first audience that is a URI, e.g. https://…).
export function advertisedScope() {
  if (!CFG.requiredScope || CFG.requiredScope.includes('://')) return CFG.requiredScope;
  const uri = CFG.audiences.find((a) => a.includes('://'));
  return uri ? `${uri.replace(/\/+$/, '')}/${CFG.requiredScope}` : CFG.requiredScope;
}

function send401Challenge(res, req) {
  const metaUrl = `${baseUrl(req)}/.well-known/oauth-protected-resource/mcp`;
  res.writeHead(401, {
    'Content-Type': 'application/json',
    'WWW-Authenticate': `Bearer resource_metadata="${metaUrl}"${advertisedScope() ? `, scope="${advertisedScope()}"` : ''}`,
  });
  res.end(JSON.stringify({ error: 'authentication required' }));
}

function protectedResourceMetadata(req) {
  return {
    resource: `${baseUrl(req)}/mcp`,
    authorization_servers: [`https://login.microsoftonline.com/${CFG.tenantId}/v2.0`],
    scopes_supported: CFG.requiredScope
      ? [advertisedScope(), 'openid', 'profile', 'offline_access']
      : [],
    bearer_methods_supported: ['header'],
  };
}

// --------------------------------------------------------------- forwarding
const MAX_BODY = 10 * 1024 * 1024; // 10 MB — MCP requests are small; cap memory
async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > MAX_BODY) throw httpError(413, 'request body too large');
    chunks.push(c);
  }
  return Buffer.concat(chunks);
}

/**
 * Refuse a tools/call. MCP reports business-logic failures as a tool result with
 * isError: true, so the model can read the reason and tell the user; an HTTP
 * 403 means bad scopes or permissions to an MCP client. A batch, which has no
 * single tool result, keeps the JSON-RPC error.
 */
export function refusalBody(rpc, decision) {
  if (!Array.isArray(rpc) && rpc?.method === 'tools/call') {
    return { status: 200, body: { jsonrpc: '2.0', id: rpc.id ?? null,
      result: { content: [{ type: 'text', text: `Refused by the Autotask gateway: ${decision}` }], isError: true } } };
  }
  return { status: 403, body: { jsonrpc: '2.0', id: Array.isArray(rpc) ? null : rpc?.id ?? null, error: { code: -32003, message: decision } } };
}

function sendRefusal(res, rpc, decision) {
  const { status, body } = refusalBody(rpc, decision);
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
}

async function handleMcp(req, res) {
  const auth = req.headers.authorization || '';
  // RFC 7235: the auth-scheme is case-insensitive (Bearer / bearer / BEARER)
  const m = /^Bearer\s+/i.exec(auth);
  const token = m ? auth.slice(m[0].length) : null;
  if (!token) return send401Challenge(res, req);

  let upn;
  let oid;
  let claims;
  let resourceId;
  try {
    claims = await validateToken(token);
    ({ upn } = claims);
    oid = claims.oid;
    // F3: the token must carry one of the required app roles (reads included).
    if (!hasRequiredRole(claims)) {
      throw httpError(403, `missing app role ${CFG.requiredAppRoles.join(' or ')}`);
    }
    resourceId = await resolveResourceId(upn, oid);
  } catch (err) {
    const status = err.status || 500;
    log(`auth failed: ${err.message}`);
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: err.message }));
    return;
  }

  let body;
  try {
    body = await readBody(req);
  } catch (err) {
    res.writeHead(err.status || 413, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ error: err.message }));
  }
  let rpc = null;
  try {
    rpc = body.length ? JSON.parse(body.toString('utf8')) : null;
  } catch {
    rpc = null;
  }

  // docs tools: answered locally, never forwarded upstream (single requests —
  // the norm; a docs call inside a batch is forwarded upstream and fails there)
  if (
    rpc?.method === 'tools/call' &&
    (rpc.params?.name === DOCS_TOOL.name || rpc.params?.name === DOCS_GET_TOOL.name)
  ) {
    return respondDocsCall(res, rpc);
  }

  const split = rewriteSplitExecute(rpc, claims);
  const decision = split.reason || policyDecision(rpc, claims);
  if (split.changed) body = Buffer.from(JSON.stringify(rpc));
  if (decision) {
    log(`POLICY: rejected ${decision} for ${upn}`);
    logCall({
      method: req.method, oid, upn, azp: claims.azp, resourceId, outcome: 'blocked',
      tool: Array.isArray(rpc) ? 'batch' : targetTool(rpc), status: 200, durationMs: 0, reason: decision,
    });
    return sendRefusal(res, rpc, decision);
  }

  const upstreamHeaders = {
    'content-type': req.headers['content-type'] || 'application/json',
    accept: req.headers.accept || 'application/json, text/event-stream',
    'x-api-key': CFG.atUsername,
    'x-api-secret': CFG.atSecret,
    'x-integration-code': CFG.atIntegrationCode,
    'x-impersonation-resource-id': sanitizeHeaderValue(resourceId),
    'x-gateway-s2s': s2sHeader(),
  };
  Object.assign(upstreamHeaders, mcpForwardHeaders(req.headers));
  // The upstream cross-checks Mcp-Name against params.name, so it must follow the rename.
  if (split.changed && upstreamHeaders['mcp-name']) upstreamHeaders['mcp-name'] = EXEC_TOOL;

  const started = Date.now();
  let upstream;
  try {
    upstream = await fetch(`${CFG.upstream}/mcp`, {
      method: req.method,
      headers: upstreamHeaders,
      body: req.method === 'GET' || req.method === 'HEAD' ? undefined : body,
    });
  } catch (err) {
    log(`upstream error: ${err.message}`);
    res.writeHead(502, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: `upstream unreachable: ${err.message}` }));
    return;
  }

  // tools/list: inject the docs tool into the upstream response
  let merged = null;
  if (rpc?.method === 'tools/list' && upstream.status === 200) {
    merged = await transformToolsList(upstream, claims);
  }

  const headers = Object.fromEntries(upstream.headers.entries());
  if (merged !== null) delete headers['content-length'];
  res.writeHead(upstream.status, headers);
  logCall({
    method: req.method, oid, upn, azp: claims.azp, resourceId,
    tool: rpc?.method === 'tools/call' ? targetTool(rpc) : (rpc?.method || req.method),
    status: upstream.status, durationMs: Date.now() - started,
  });

  if (merged !== null) {
    res.end(merged);
  } else if (upstream.body) {
    const reader = upstream.body.getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!res.write(Buffer.from(value))) {
          await new Promise((r) => res.once('drain', r));
        }
      }
    } finally {
      res.end();
    }
  } else {
    res.end();
  }
}

// ------------------------------------------------------------------- server
const server = createServer(async (req, res) => {
  // Parse against a fixed base (only the path is used) and answer 400 on an
  // unparseable target — never throw out of the listener (stolen from
  // autotask-mcp c52923d).
  let url;
  try {
    url = new URL(req.url || '/', 'http://localhost');
  } catch {
    res.writeHead(400, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ error: 'Bad request' }));
  }
  try {
    if (url.pathname === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(
        JSON.stringify({
          status: 'ok',
          upstream: CFG.upstream,
          lazyLoading: process.env.LAZY_LOADING || 'inherited-by-upstream',
        })
      );
    }
    if (
      url.pathname === '/.well-known/oauth-protected-resource' ||
      url.pathname === '/.well-known/oauth-protected-resource/mcp'
    ) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify(protectedResourceMetadata(req)));
    }
    if (url.pathname === '/mcp') {
      return await handleMcp(req, res);
    }
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'not found', endpoints: ['/mcp', '/health'] }));
  } catch (err) {
    log(`unhandled error: ${err.stack || err}`);
    if (!res.headersSent) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'internal error' }));
    } else {
      res.end();
    }
  }
});

// Only start listening when run directly (not when imported by test.mjs)
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const bindHost = validateConfig();
  server.listen(CFG.port, bindHost, () => {
    log(`Autotask MCP identity proxy listening on ${bindHost}:${CFG.port}`);
    log(`upstream: ${CFG.upstream}`);
    log(`tenant: ${CFG.tenantId || '(unset — tokens not tenant-checked)'}`);
    log(`audience: ${CFG.audiences.join(', ') || '(unset — tokens not audience-checked)'}`);
    log(`required scope: ${CFG.requiredScope || '(unset — any scope accepted)'}`);
    log(`read-only: ${CFG.readOnly ? 'ON (write tools rejected)' : 'off (full surface)'}`);
    log(`required role: ${CFG.requiredAppRoles.join(' or ') || '(unset — any role accepted)'}`);
    if (!CFG.readOnly) log(`write role: ${writeRoles().join(' or ') || '(none — any caller may write)'}`);
    if (!CFG.s2sSecret) log('WARNING: S2S_SECRET not set — autotask-mcp will reject requests');
    if (!CFG.atUsername) log('WARNING: AUTOTASK_USERNAME not set — resource lookups will fail');
  });
}
