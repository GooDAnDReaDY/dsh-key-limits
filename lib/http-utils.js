// lib/http-utils.js — HTTP request/response helpers and credential ref resolution

export const DEFAULT_MAX_BODY_BYTES = 64 * 1024 // 64 KB
export const MAX_BACKUP_BODY_BYTES = 8 * 1024 * 1024 // 8 MB for export/import
export const MAX_BACKUP_ENTRIES = 500

export class PayloadTooLargeError extends Error {
  constructor(message = "payload too large: request body exceeds limit", limit = DEFAULT_MAX_BODY_BYTES) {
    super(message)
    this.name = "PayloadTooLargeError"
    this.status = 413
    this.code = "PAYLOAD_TOO_LARGE"
    this.limit = limit
  }
}

export class JsonParseError extends Error {
  constructor(message = "invalid json body") {
    super(message)
    this.name = "JsonParseError"
    this.status = 400
    this.code = "INVALID_JSON_BODY"
  }
}

export function json(res, status, body, headers = {}) {
  const mergedHeaders = {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    ...(status === 413 ? { "connection": "close" } : {}),
    ...headers,
  }
  res.writeHead(status, mergedHeaders)
  res.end(JSON.stringify(body))
}

export function readQuery(req) {
  try {
    const u = new URL(req.url || "/", "http://x")
    const out = {}
    for (const [k, v] of u.searchParams.entries()) out[k] = v
    return out
  } catch {
    return {}
  }
}

export async function readJsonBody(req, logger = null, maxBytes = DEFAULT_MAX_BODY_BYTES) {
  let size = 0
  const chunks = []
  for await (const chunk of req) {
    size += chunk.length
    if (size > maxBytes) {
      if (typeof req.resume === "function") req.resume()
      throw new PayloadTooLargeError(`payload exceeded limit of ${maxBytes} bytes`, maxBytes)
    }
    chunks.push(chunk)
  }
  const text = Buffer.concat(chunks).toString("utf8")
  if (!text.trim()) return {}
  try {
    return JSON.parse(text)
  } catch (err) {
    logger?.warn?.("[dsh-key-limits] readJsonBody JSON.parse failed:", err && err.message)
    throw new JsonParseError(`invalid json body: ${err?.message || "syntax error"}`)
  }
}

export async function toCredentialRef(name) {
  try {
    const mod = await import("@deepseek-ai/dsh-credentials")
    if (typeof mod.credentialRef === "function") return mod.credentialRef(name)
  } catch (err) { if (err) { /* best-effort */ } /* unit tests / bare node */ }
  return { type: "env", name: String(name || "") }
}

export function defaultCredRef(id) {
  return ("DSH_KEY_LIMITS_" + String(id || "sub")).toUpperCase().replace(/[^A-Z0-9_]+/g, "_")
}

export function defaultExtraCredRef(id) {
  return defaultCredRef(id) + "_EXTRA"
}

export function isLoopbackAddress(ip) {
  if (!ip || typeof ip !== "string") return false
  let clean = ip.trim().toLowerCase().replace(/^\[|\]$/g, "")
  if (clean.startsWith("::ffff:")) clean = clean.slice(7)
  return (
    clean === "localhost" ||
    clean === "localhost." ||
    clean === "127.0.0.1" ||
    clean === "::1" ||
    clean.startsWith("127.")
  )
}

export function isLanAddress(ip) {
  if (!ip || typeof ip !== "string") return false
  let clean = ip.trim().toLowerCase().replace(/^\[|\]$/g, "")
  if (clean.startsWith("::ffff:")) clean = clean.slice(7)
  if (isLoopbackAddress(clean)) return true
  if (clean.startsWith("10.") || clean.startsWith("192.168.")) return true
  const match172 = clean.match(/^172\.(\d+)\./)
  if (match172) {
    const octet = parseInt(match172[1], 10)
    if (octet >= 16 && octet <= 31) return true
  }
  return false
}

export function isTrustedAddress(ipOrHost) {
  if (!ipOrHost || typeof ipOrHost !== "string") return false
  let h = ipOrHost.trim().toLowerCase()
  if (h.startsWith("::ffff:")) {
    h = h.slice(7)
  }
  if (h.startsWith("[")) {
    const end = h.indexOf("]")
    if (end > 0) {
      h = h.slice(1, end)
    }
  } else if (!h.includes("::") && (h.match(/:/g) || []).length === 1) {
    h = h.split(":")[0]
  }
  if (!h) return false
  if (h === "localhost" || h === "localhost." || h.endsWith(".local")) return true
  return isLoopbackAddress(h) || isLanAddress(h)
}

export function isLoopback(value) {
  return isLoopbackAddress(value)
}

/**
 * Validate that an incoming HTTP request is trusted for settings and credential access (CSRF / source defense).
 *
 * Enforces strict fail-closed validation:
 * - Rejects missing, null, or non-object request.
 * - Requires a valid Host or X-Forwarded-Host header.
 * - Rejects any explicit Sec-Fetch-Site: cross-site.
 * - If Origin header is present, validates that Origin host/port strictly matches Host / X-Forwarded-Host.
 * - If Referer header is present, validates that Referer host/port strictly matches Host / X-Forwarded-Host.
 * - Requires at least one verifiable source indicator:
 *     1) Origin matching Host
 *     2) Referer matching Host
 *     3) Sec-Fetch-Site in ( same-origin, same-site, none)
 *     4) Explicit internal caller header (x-dsh-internal-auth: 1 / true)
 * - Rejects requests with empty or missing source headers (fail-closed).
 *
 * @param {import(node:http).IncomingMessage} request
 * @returns {boolean}
 */
export function isTrustedSettingsRequest(request) {
  if (!request || typeof request !== "object") {
    return false
  }
  const headers = request.headers
  if (!headers || typeof headers !== "object") {
    return false
  }

  // Enforce trusted remote address when socket/connection is present (block public WAN callers)
  const remote = request.socket?.remoteAddress || request.connection?.remoteAddress || ""
  if (remote && !isTrustedAddress(remote)) {
    return false
  }

  const rawHost = headers.host || headers["x-forwarded-host"]

  // Enforce trusted Host header when present (reject external DNS rebinding / host spoofing)
  if (rawHost && !isTrustedAddress(rawHost)) {
    return false
  }

  const secFetchSite = typeof headers["sec-fetch-site"] === "string" ? headers["sec-fetch-site"].trim().toLowerCase() : ""
  if (secFetchSite === "cross-site") {
    return false
  }

  const origin = headers.origin

  // If Origin header is present, it MUST match Host and target a trusted address
  if (origin && typeof origin === "string") {
    if (!rawHost || typeof rawHost !== "string" || !rawHost.trim()) {
      return false
    }
    const expectedHost = rawHost.trim().toLowerCase()
    try {
      const u = new URL(origin)
      if (u.host.toLowerCase() !== expectedHost || !isTrustedAddress(u.hostname)) {
        return false
      }
    } catch {
      return false
    }
  }

  // Explicit internal caller header: only trusted when remote and Host are loopback or LAN (#155)
  const internalAuth = headers["x-dsh-internal-auth"]
  if (internalAuth === "true" || internalAuth === "1") {
    const remoteOk = !remote || isTrustedAddress(remote)
    const hostOk = !rawHost || isTrustedAddress(rawHost)
    if (remoteOk && hostOk) {
      return true
    }
    return false
  }

  // For non-internal requests, Host is mandatory and must be trusted loopback/LAN
  if (!rawHost || typeof rawHost !== "string" || !rawHost.trim() || !isTrustedAddress(rawHost)) {
    return false
  }
  const expectedHost = rawHost.trim().toLowerCase()

  let hasValidOrigin = false
  if (origin && typeof origin === "string") {
    hasValidOrigin = true
  }

  let hasValidReferer = false
  let isCustomSchemeReferer = false
  const referer = headers.referer
  if (referer && typeof referer === "string") {
    try {
      const u = new URL(referer)
      if (u.protocol === "http:" || u.protocol === "https:") {
        if (u.host.toLowerCase() !== expectedHost || !isTrustedAddress(u.hostname)) {
          return false
        }
        hasValidReferer = true
      } else {
        isCustomSchemeReferer = true
      }
    } catch {
      return false
    }
  }

  const hasValidSecFetchSite = (
    secFetchSite === "same-origin" ||
    secFetchSite === "same-site" ||
    secFetchSite === "none"
  )

  const expectedHostName = expectedHost.split(":")[0]
  const isLoopbackRemote = isLoopback(remote) || (!remote && isLoopback(expectedHostName))

  // Non-http custom scheme referer (e.g. dsh-app:// in DSH Desktop Electron) is trusted from loopback
  if (isCustomSchemeReferer && isLoopbackRemote) {
    hasValidReferer = true
  }

  if (hasValidOrigin || hasValidReferer || hasValidSecFetchSite) {
    return true
  }

  return false
}

/**
 * Safely resolve the DSH connection service from context or request.
 *
 * @param {object} ctx
 * @returns {object|undefined}
 */
export function getConnection(ctx) {
  try {
    return ctx?.reflect?.get ? ctx.reflect.get('connection') : (ctx?.get ? (ctx.get('connection') ?? ctx.connection) : ctx?.connection)
  } catch {
    return undefined
  }
}

/**
 * Which trust gate the loaded DSH core exposes (#181).
 * 0.2.x: `requestRejection` = full session authentication.
 * 0.3.x: `requestRejection` is gone; `isTrustedRequest` applies the deployment source policy.
 *
 * @returns {'session' | 'source' | 'none'}
 */
export function resolveAuthGate(conn) {
  if (!conn || typeof conn !== 'object') return 'none'
  if (typeof conn.requestRejection === 'function') return 'session'
  if (typeof conn.admit === 'function') return 'admission'
  if (typeof conn.isTrustedRequest === 'function') return 'source'
  return 'none'
}

/**
 * Evaluate the connection gate for one request (#181).
 *
 * @returns {{ status: number, error: string } | null} null when the gate admits the request
 */
export function connectionGateRejection(conn, req) {
  const gate = resolveAuthGate(conn)
  if (gate === 'session') {
    let rejection
    try {
      rejection = conn.requestRejection(req)
    } catch {
      return { status: 503, error: 'authentication service unavailable' }
    }
    if (rejection === undefined) return null
    const status = rejection === 401 ? 401 : 403
    return {
      status,
      error: status === 401 ? 'unauthorized: DSH browser authentication required' : 'forbidden'
    }
  }

  if (gate === 'admission') {
    let admission
    try {
      admission = conn.admit(req)
    } catch {
      return { status: 503, error: 'trust gate unavailable' }
    }
    if (admission && typeof admission === 'object' && 'rejection' in admission) {
      if (admission.rejection === undefined) return null
      const status = admission.rejection === 401 ? 401 : 403
      return { status, error: status === 401 ? 'unauthorized: DSH browser authentication required' : 'forbidden' }
    }
    if (admission) return null
    return { status: 403, error: 'forbidden: request source is not trusted' }
  }

  if (gate === 'source') {
    let trusted = false
    try {
      trusted = conn.isTrustedRequest(req) === true
    } catch {
      return { status: 503, error: 'trust gate unavailable' }
    }
    if (trusted) return null
    return { status: 403, error: 'forbidden: request source is not trusted' }
  }

  return null
}

let degradedAuthWarned = false

/** @internal test hook: reset the one-time degraded-gate warning (#181). */
export function resetDegradedAuthWarning() {
  degradedAuthWarned = false
}

function warnDegradedAuth(ctx) {
  if (degradedAuthWarned) return
  degradedAuthWarned = true
  const line = '[dsh-key-limits] connection service exposes no trust gate '
    + '(requestRejection/isTrustedRequest); settings routes accept loopback callers only'
  try {
    if (ctx && ctx.logger && typeof ctx.logger.warn === 'function') ctx.logger.warn(line)
    else process.stderr.write(`${line}\n`)
  } catch (err) { if (err) { /* best-effort */ }
    // Diagnostics must never break authorization.
  }
}

/**
 * Session-aware authorization gate for plugin routes (#166, #181).
 * Enforces:
 * 1. CSRF, Origin/Host, and network perimeter validation (isTrustedSettingsRequest).
 * 2. Core trust gate: requestRejection (0.2.x) or isTrustedRequest source policy (0.3.x).
 * 3. Rejection of unauthenticated LAN / remote callers (LAN is not authentication).
 * 4. Fail-closed handling for unauthenticated remote callers.
 *
 * @param {object} ctx - Cordis context
 * @param {import('node:http').IncomingMessage} req
 * @param {import('node:http').ServerResponse} res
 * @param {object} [options]
 * @param {boolean} [options.allowLoopbackHealth] - Allow loopback healthcheck probes without DSH session
 * @param {boolean} [options.requireStrictAuth] - Enforce session authentication strictly (e.g. export/import)
 * @returns {boolean} true if authorized, false if rejected (response already sent)
 */
export function authorizeSettingsRequest(ctx, req, res, options = {}, peer = undefined) {
  const remoteEarly = req.socket?.remoteAddress || req.connection?.remoteAddress || ''
  const hostEarly = req.headers?.host || req.headers?.['x-forwarded-host'] || ''
  const hostNameEarly = hostEarly.split(':')[0].toLowerCase()
  const internalEarly = req.headers?.['x-dsh-internal-auth']
  const isLoopEarly = isLoopback(remoteEarly) || (!remoteEarly && (isLoopback(hostNameEarly) || internalEarly === 'true' || internalEarly === '1'))
  if (peer !== undefined) {
    if (!(Boolean(peer) && peer.principal?.kind === 'owner') || !isLoopEarly) {
      json(res, 403, { ok: false, error: 'forbidden' })
      return false
    }
    return true
  }
  if (options.allowLoopbackHealth && isLoopEarly && String(req.method || '').toUpperCase() === 'GET' && (!hostEarly || isTrustedAddress(hostEarly))) {
    const hasBrowserHeaders = Boolean(req.headers?.origin || req.headers?.referer || req.headers?.['sec-fetch-site'])
    if (!hasBrowserHeaders || isTrustedSettingsRequest(req)) return true
  }
  // 1. Layer 1: CSRF, Origin/Host matching, and remote network boundary
  if (!isTrustedSettingsRequest(req)) {
    const error = options.allowLoopbackHealth ? 'forbidden' : 'forbidden: cross-site request rejected'
    json(res, 403, { ok: false, error })
    return false
  }

  const remote = req.socket?.remoteAddress || req.connection?.remoteAddress || ''
  const hostHeader = req.headers?.host || req.headers?.['x-forwarded-host'] || ''
  const hostName = hostHeader.split(':')[0].toLowerCase()
  const internalAuth = req.headers?.['x-dsh-internal-auth']
  const isInternal = internalAuth === 'true' || internalAuth === '1'
  const isLoop = isLoopback(remote) || (!remote && (isLoopback(hostName) || isInternal))

  // Allow unauthenticated loopback GET /health probes (e.g. systemd/curl probes)
  if (options.allowLoopbackHealth && isLoop && req.method === 'GET') {
    return true
  }

  // 2. Layer 2: DSH Connection Service trust gate (#166, #181)
  const conn = getConnection(ctx) || req.connectionService || req.connection
  if (resolveAuthGate(conn) !== 'none') {
    const rejection = connectionGateRejection(conn, req)
    if (rejection) {
      json(res, rejection.status, { ok: false, error: rejection.error })
      return false
    }
    return true
  }
  warnDegradedAuth(ctx)

  // 3. Fallback when connection service is not registered (e.g. standalone test runner):
  // Non-loopback remote callers (LAN / WAN) MUST NOT bypass authentication. Fail-closed!
  if (!isLoop) {
    json(res, 401, {
      ok: false,
      error: 'unauthorized: session authentication required for remote caller'
    })
    return false
  }

  return true
}
