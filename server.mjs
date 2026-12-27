import crypto from "node:crypto"
import http from "node:http"

const PORT = Number(process.env.PORT || 3001)
const HOST = process.env.HOST || "0.0.0.0"

const GOWA_URL = (process.env.GOWA_URL || "http://gowa:3000").replace(/\/+$/, "")
const GOWA_BASIC_AUTH = (process.env.GOWA_BASIC_AUTH || "").trim()
const WA_API_KEY = (process.env.WA_API_KEY || "").trim()
const DEFAULT_DEVICE_ID = (process.env.GOWA_DEVICE_ID || "default").trim()

const ANTI_BAN_MIN_DELAY_MS = Math.max(
  0,
  Number(process.env.ANTI_BAN_MIN_DELAY_MS ?? 2500)
)
const ANTI_BAN_MAX_DELAY_MS = Math.max(
  ANTI_BAN_MIN_DELAY_MS,
  Number(process.env.ANTI_BAN_MAX_DELAY_MS ?? 6000)
)

const DISCORD_WEBHOOK_URL = (process.env.DISCORD_WEBHOOK_URL || "").trim()
const REQUEST_TIMEOUT_MS = Math.max(
  5000,
  Number(process.env.REQUEST_TIMEOUT_MS ?? 30000)
)

// Serial anti-ban queue state
let queueTail = Promise.resolve()
let queueLength = 0
let lastSentAt = 0

function randomInt(min, max) {
  if (max <= min) return min
  return Math.floor(Math.random() * (max - min + 1)) + min
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function safeCompare(a, b) {
  const bufA = Buffer.from(String(a || ""), "utf8")
  const bufB = Buffer.from(String(b || ""), "utf8")
  if (bufA.length !== bufB.length) return false
  return crypto.timingSafeEqual(bufA, bufB)
}

function isAuthorized(req) {
  if (!WA_API_KEY) return false
  const headerKey =
    req.headers["x-api-key"] ||
    (typeof req.headers.authorization === "string" &&
    req.headers.authorization.toLowerCase().startsWith("bearer ")
      ? req.headers.authorization.slice(7).trim()
      : "")
  return safeCompare(headerKey, WA_API_KEY)
}

function normalizeIndonesianPhone(raw) {
  const trimmed = String(raw || "").trim()
  if (!trimmed) return null

  if (trimmed.includes("@s.whatsapp.net") || trimmed.includes("@g.us")) {
    return trimmed
  }

  let digits = trimmed.replace(/[^\d]/g, "")
  if (!digits) return null

  if (digits.startsWith("00")) {
    digits = digits.slice(2)
  } else if (digits.startsWith("0")) {
    digits = `62${digits.slice(1)}`
  } else if (digits.startsWith("8")) {
    digits = `62${digits}`
  }

  if (digits.length < 9 || digits.length > 16) {
    return null
  }

  return `${digits}@s.whatsapp.net`
}

function gowaHeaders(extra = {}) {
  const headers = { ...extra }
  if (GOWA_BASIC_AUTH) {
    headers.Authorization = `Basic ${Buffer.from(GOWA_BASIC_AUTH).toString("base64")}`
  }
  return headers
}

async function gowaFetch(path, init = {}) {
  const url = `${GOWA_URL}${path.startsWith("/") ? path : `/${path}`}`
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS)

  try {
    const res = await fetch(url, {
      ...init,
      headers: gowaHeaders(init.headers),
      signal: controller.signal,
    })
    const contentType = res.headers.get("content-type") || ""
    let body
    if (contentType.includes("application/json")) {
      body = await res.json().catch(() => null)
    } else {
      body = await res.text().catch(() => "")
    }
    return { ok: res.ok, status: res.status, contentType, body }
  } finally {
    clearTimeout(timer)
  }
}

async function notifyDiscordAlert(title, description) {
  if (!DISCORD_WEBHOOK_URL) return
  try {
    await fetch(DISCORD_WEBHOOK_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        embeds: [
          {
            title: `⚠️ WA-API: ${title}`,
            description: String(description).slice(0, 1800),
            color: 0xe74c3c,
            timestamp: new Date().toISOString(),
          },
        ],
      }),
    })
  } catch {
    // Ignore webhook delivery failures
  }
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload)
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    "Cache-Control": "no-store",
  })
  res.end(body)
}

async function readJsonBody(req, maxBytes = 256 * 1024) {
  const chunks = []
  let total = 0
  for await (const chunk of req) {
    total += chunk.length
    if (total > maxBytes) {
      throw new Error("Payload too large")
    }
    chunks.push(chunk)
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim()
  if (!raw) return {}
  return JSON.parse(raw)
}

function extractRawList(gowaBody) {
  const results = gowaBody?.results
  if (Array.isArray(results)) return results
  if (results && typeof results === "object") {
    if (Array.isArray(results.data)) return results.data
    if (Array.isArray(results.devices)) return results.devices
    if (Array.isArray(results.list)) return results.list
    if (results.device || results.id || results.device_id) return [results]
  }
  if (Array.isArray(gowaBody?.data)) return gowaBody.data
  if (Array.isArray(gowaBody?.devices)) return gowaBody.devices
  return []
}

function normalizeDevice(raw) {
  const id = String(raw.id || raw.device_id || "").trim()
  const jid = String(raw.jid || raw.device || raw.phone_number || "").trim()
  const name = String(raw.name || raw.display_name || id || jid || "").trim()
  const state = String(raw.state || raw.status || "").toLowerCase()

  let connected = false
  if (typeof raw.is_logged_in === "boolean") {
    connected = raw.is_logged_in
  } else if (typeof raw.logged_in === "boolean") {
    connected = raw.logged_in
  } else if (typeof raw.is_connected === "boolean") {
    connected = raw.is_connected
  } else if (typeof raw.connected === "boolean") {
    connected = raw.connected
  } else if (state) {
    connected =
      state === "logged_in" ||
      state === "logged in" ||
      state === "connected" ||
      state === "online" ||
      state === "active"
  } else if (jid) {
    connected = true
  }

  return {
    id,
    name,
    device: jid || id,
    jid,
    state: state || (connected ? "connected" : "disconnected"),
    connected,
  }
}

async function listGowaDevices() {
  // Try GOWA v8 multi-device registry endpoint first: GET /devices
  const v8 = await gowaFetch("/devices", { method: "GET" })
  if (v8.ok) {
    const baseDevices = extractRawList(v8.body).map(normalizeDevice)
    // Enrich each v8 device with live status (/devices/{id}/status or /app/status)
    const enriched = await Promise.all(
      baseDevices.map(async (dev) => {
        if (!dev.id) return dev
        let st = await gowaFetch(
          `/devices/${encodeURIComponent(dev.id)}/status`,
          {
            method: "GET",
            headers: deviceHeaders(dev.id),
          }
        )
        if (!st.ok) {
          st = await gowaFetch("/app/status", {
            method: "GET",
            headers: deviceHeaders(dev.id),
          })
        }
        if (!st.ok || !st.body) return dev
        const liveRaw =
          st.body?.results && typeof st.body.results === "object"
            ? st.body.results
            : st.body
        const merged = normalizeDevice({ ...dev, ...liveRaw, id: dev.id })
        return {
          ...merged,
          connected: Boolean(merged.connected || dev.connected),
          jid: merged.jid || dev.jid,
          device: merged.jid || dev.jid || dev.id,
        }
      })
    )
    return { ok: true, mode: "v8", devices: enriched, raw: v8.body }
  }

  // Fallback to legacy GOWA endpoint: GET /app/devices
  const legacy = await gowaFetch("/app/devices", { method: "GET" })
  if (legacy.ok) {
    const devices = extractRawList(legacy.body).map(normalizeDevice)
    return { ok: true, mode: "legacy", devices, raw: legacy.body }
  }

  // If GOWA is reachable (e.g. returned 400 "no device") rather than auth/5xx, treat as 0 devices
  if (v8.status === 401 || legacy.status === 401) {
    return {
      ok: false,
      status: 502,
      error: "GOWA Basic Auth ditolak (HTTP 401). Cek GOWA_BASIC_AUTH.",
    }
  }

  return {
    ok: false,
    status: 502,
    error:
      v8.body?.message ||
      legacy.body?.message ||
      `GOWA returned HTTP ${v8.status} on /devices and HTTP ${legacy.status} on /app/devices`,
  }
}

async function resolveOrCreateDeviceId(createIfMissing = false) {
  const list = await listGowaDevices()
  if (!list.ok) {
    return { ok: false, error: list.error, deviceId: null }
  }

  const active =
    list.devices.find((d) => d.connected && d.id) ||
    list.devices.find((d) => d.id)

  if (active?.id) {
    return { ok: true, mode: list.mode, deviceId: active.id, devices: list.devices }
  }

  if (!createIfMissing || list.mode !== "v8") {
    return { ok: true, mode: list.mode, deviceId: null, devices: list.devices }
  }

  // Create default device slot in GOWA v8 before QR login
  let created = await gowaFetch("/devices", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ device_id: DEFAULT_DEVICE_ID }),
  })

  if (!created.ok) {
    // Fallback: let GOWA auto-generate device ID with empty body
    created = await gowaFetch("/devices", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    })
  }

  if (!created.ok) {
    // Re-check list in case device already existed
    const retry = await listGowaDevices()
    const existing = retry.ok ? retry.devices.find((d) => d.id) : null
    if (existing?.id) {
      return { ok: true, mode: "v8", deviceId: existing.id, devices: retry.devices }
    }
    console.error("[wa-api] POST /devices failed:", created.status, created.body)
    return {
      ok: false,
      error:
        created.body?.message ||
        `Gagal membuat device slot di GOWA (HTTP ${created.status}).`,
      deviceId: null,
    }
  }

  const createdId =
    created.body?.results?.id ||
    created.body?.results?.device_id ||
    created.body?.id ||
    DEFAULT_DEVICE_ID

  return { ok: true, mode: "v8", deviceId: String(createdId), devices: [] }
}

function deviceHeaders(deviceId, extra = {}) {
  return {
    ...extra,
    ...(deviceId ? { "X-Device-Id": deviceId } : {}),
  }
}

async function handleStatus(res) {
  const list = await listGowaDevices()
  if (!list.ok) {
    return sendJson(res, 502, {
      ok: false,
      connected: false,
      error: list.error,
      queueLength,
    })
  }

  const connected = list.devices.some((d) => d.connected)

  return sendJson(res, 200, {
    ok: true,
    connected,
    devices: list.devices,
    queueLength,
    antiBan: {
      minDelayMs: ANTI_BAN_MIN_DELAY_MS,
      maxDelayMs: ANTI_BAN_MAX_DELAY_MS,
    },
  })
}

async function handleLoginQr(res) {
  const resolved = await resolveOrCreateDeviceId(true)
  if (!resolved.ok) {
    return sendJson(res, 502, {
      ok: false,
      error: resolved.error || "Gagal menyiapkan device di GOWA.",
    })
  }

  // Try GOWA v8 per-device endpoint first: GET /devices/{id}/login, then fallback to GET /app/login
  let upstream =
    resolved.mode === "v8" && resolved.deviceId
      ? await gowaFetch(
          `/devices/${encodeURIComponent(resolved.deviceId)}/login`,
          {
            method: "GET",
            headers: deviceHeaders(resolved.deviceId),
          }
        )
      : { ok: false, status: 404, body: null }

  if (!upstream.ok && upstream.status === 404) {
    upstream = await gowaFetch("/app/login", {
      method: "GET",
      headers: deviceHeaders(resolved.deviceId),
    })
  }

  if (!upstream.ok) {
    console.error("[wa-api] login QR upstream failed:", upstream.status, upstream.body)
    const message =
      upstream.body?.message ||
      (typeof upstream.body === "string" ? upstream.body : "") ||
      `GOWA returned HTTP ${upstream.status} on login`
    return sendJson(res, upstream.status === 400 ? 400 : 502, {
      ok: false,
      error: message,
      raw: upstream.body,
    })
  }

  const results = upstream.body?.results || {}
  const qrLink = results.qr_link || results.qrLink || null
  const qrDuration = Number(results.qr_duration || results.qrDuration || 30)

  if (!qrLink) {
    return sendJson(res, 200, {
      ok: true,
      alreadyConnected: true,
      message: upstream.body?.message || "Device sudah terhubung.",
      qrDataUrl: null,
      qrDuration: 0,
      raw: upstream.body,
    })
  }

  // Fetch QR PNG image server-side with Basic Auth so clients don't need direct access to GOWA
  let qrUrl = qrLink
  if (qrLink.startsWith("/")) {
    qrUrl = `${GOWA_URL}${qrLink}`
  } else {
    try {
      const parsed = new URL(qrLink)
      qrUrl = `${GOWA_URL}${parsed.pathname}${parsed.search}`
    } catch {
      qrUrl = `${GOWA_URL}/${qrLink.replace(/^\/+/, "")}`
    }
  }

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS)
  try {
    const imgRes = await fetch(qrUrl, {
      headers: gowaHeaders(deviceHeaders(resolved.deviceId)),
      signal: controller.signal,
    })
    if (!imgRes.ok) {
      return sendJson(res, 502, {
        ok: false,
        error: `Gagal mengunduh gambar QR dari GOWA (HTTP ${imgRes.status}).`,
      })
    }
    const mime = imgRes.headers.get("content-type") || "image/png"
    const arrayBuffer = await imgRes.arrayBuffer()
    const base64 = Buffer.from(arrayBuffer).toString("base64")
    return sendJson(res, 200, {
      ok: true,
      alreadyConnected: false,
      qrDataUrl: `data:${mime};base64,${base64}`,
      qrDuration,
      deviceId: resolved.deviceId,
    })
  } finally {
    clearTimeout(timer)
  }
}

async function handleReconnect(res) {
  const resolved = await resolveOrCreateDeviceId(false)
  const attempts = []
  if (resolved.mode === "v8" && resolved.deviceId) {
    const id = encodeURIComponent(resolved.deviceId)
    attempts.push({ path: `/devices/${id}/reconnect`, method: "POST" })
    attempts.push({ path: `/devices/${id}/reconnect`, method: "GET" })
  }
  attempts.push({ path: "/app/reconnect", method: "GET" })

  let last = { ok: false, status: 502, body: null }
  for (const attempt of attempts) {
    last = await gowaFetch(attempt.path, {
      method: attempt.method,
      headers: deviceHeaders(resolved.deviceId),
    })
    if (last.ok) {
      return sendJson(res, 200, {
        ok: true,
        message: last.body?.message || "Reconnect triggered.",
        raw: last.body,
      })
    }
  }

  console.error("[wa-api] reconnect failed:", last.status, last.body)
  return sendJson(res, 502, {
    ok: false,
    error:
      last.body?.message ||
      `GOWA returned HTTP ${last.status} on reconnect`,
    raw: last.body,
  })
}

async function handleLogout(res) {
  const resolved = await resolveOrCreateDeviceId(false)
  const attempts = []
  if (resolved.mode === "v8" && resolved.deviceId) {
    const id = encodeURIComponent(resolved.deviceId)
    attempts.push({ path: `/devices/${id}/logout`, method: "POST" })
    attempts.push({ path: `/devices/${id}/logout`, method: "GET" })
  }
  attempts.push({ path: "/app/logout", method: "GET" })

  let last = { ok: false, status: 502, body: null }
  for (const attempt of attempts) {
    last = await gowaFetch(attempt.path, {
      method: attempt.method,
      headers: deviceHeaders(resolved.deviceId),
    })
    if (last.ok) {
      return sendJson(res, 200, {
        ok: true,
        message: last.body?.message || "Logged out successfully.",
        raw: last.body,
      })
    }
  }

  console.error("[wa-api] logout failed:", last.status, last.body)
  return sendJson(res, 502, {
    ok: false,
    error:
      last.body?.message ||
      `GOWA returned HTTP ${last.status} on logout`,
    raw: last.body,
  })
}

function enqueueSend(taskFn) {
  queueLength += 1
  const run = queueTail.then(async () => {
    try {
      return await taskFn()
    } finally {
      queueLength = Math.max(0, queueLength - 1)
    }
  })
  queueTail = run.catch(() => {})
  return run
}

async function handleSend(req, res) {
  let body
  try {
    body = await readJsonBody(req)
  } catch (err) {
    return sendJson(res, 400, {
      ok: false,
      error: err instanceof Error ? err.message : "Invalid JSON body",
    })
  }

  const rawPhone = String(body.phone || "").trim()
  const message = String(body.message || "").trim()
  const replyMessageId = body.replyMessageId
    ? String(body.replyMessageId).trim()
    : undefined
  const isForwarded = Boolean(body.isForwarded)

  if (!rawPhone) {
    return sendJson(res, 400, { ok: false, error: "Field 'phone' wajib diisi." })
  }
  if (!message) {
    return sendJson(res, 400, {
      ok: false,
      error: "Field 'message' wajib diisi.",
    })
  }

  const jid = normalizeIndonesianPhone(rawPhone)
  if (!jid) {
    return sendJson(res, 400, {
      ok: false,
      error: "Format nomor telepon tidak valid. Gunakan 08... atau 628...",
    })
  }

  const resolved = await resolveOrCreateDeviceId(false)
  const startedAt = Date.now()

  const result = await enqueueSend(async () => {
    let delayAppliedMs = 0
    if (lastSentAt > 0 && ANTI_BAN_MAX_DELAY_MS > 0) {
      const targetDelay = randomInt(
        ANTI_BAN_MIN_DELAY_MS,
        ANTI_BAN_MAX_DELAY_MS
      )
      const elapsed = Date.now() - lastSentAt
      if (elapsed < targetDelay) {
        delayAppliedMs = targetDelay - elapsed
        await sleep(delayAppliedMs)
      }
    }

    const payload = {
      phone: jid,
      message,
      ...(replyMessageId ? { reply_message_id: replyMessageId } : {}),
      ...(isForwarded ? { is_forwarded: true } : {}),
    }

    const upstream = await gowaFetch("/send/message", {
      method: "POST",
      headers: deviceHeaders(resolved.deviceId, {
        "Content-Type": "application/json",
      }),
      body: JSON.stringify(payload),
    })

    lastSentAt = Date.now()

    if (!upstream.ok) {
      const errMsg =
        upstream.body?.message ||
        (typeof upstream.body === "string" ? upstream.body : "") ||
        `GOWA returned HTTP ${upstream.status}`
      await notifyDiscordAlert(
        "Gagal Kirim Pesan",
        `Tujuan: \`${jid}\`\nError: ${errMsg}`
      )
      return {
        ok: false,
        status: upstream.status >= 400 && upstream.status < 500 ? 400 : 502,
        error: errMsg,
        delayAppliedMs,
        durationMs: Date.now() - startedAt,
        gowa: upstream.body,
      }
    }

    return {
      ok: true,
      status: 200,
      phone: rawPhone,
      jid,
      delayAppliedMs,
      durationMs: Date.now() - startedAt,
      gowa: upstream.body,
    }
  })

  const { status, ...responseBody } = result
  return sendJson(res, status, responseBody)
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`)
  const pathname = url.pathname.replace(/\/+$/, "") || "/"
  const method = (req.method || "GET").toUpperCase()

  try {
    // Public health endpoint for Dokploy/Docker healthchecks
    if (method === "GET" && pathname === "/health") {
      return sendJson(res, 200, {
        ok: true,
        service: "wa-api",
        queueLength,
        timestamp: new Date().toISOString(),
      })
    }

    // All other endpoints require X-API-Key
    if (!WA_API_KEY) {
      return sendJson(res, 500, {
        ok: false,
        error: "Server misconfigured: WA_API_KEY is not set.",
      })
    }
    if (!isAuthorized(req)) {
      return sendJson(res, 401, {
        ok: false,
        error: "Unauthorized. Provide a valid X-API-Key header.",
      })
    }

    if (method === "GET" && pathname === "/status") {
      return await handleStatus(res)
    }
    if (method === "GET" && pathname === "/login/qr") {
      return await handleLoginQr(res)
    }
    if (method === "POST" && pathname === "/reconnect") {
      return await handleReconnect(res)
    }
    if (method === "POST" && pathname === "/logout") {
      return await handleLogout(res)
    }
    if (method === "POST" && pathname === "/send") {
      return await handleSend(req, res)
    }

    return sendJson(res, 404, {
      ok: false,
      error: `Route ${method} ${pathname} not found.`,
    })
  } catch (err) {
    const cause =
      err instanceof Error && "cause" in err ? err.cause : undefined
    const detail = cause?.code
      ? `${cause.code}${cause.message ? `: ${cause.message}` : ""}`
      : cause?.message
    const baseMsg =
      err instanceof Error ? err.message : "Internal server error"
    const message = detail ? `${baseMsg} (${detail})` : baseMsg
    console.error(`[wa-api] ${method} ${pathname} error:`, err)
    return sendJson(res, 500, { ok: false, error: message })
  }
})

server.listen(PORT, HOST, () => {
  console.log(
    `[wa-api] listening on http://${HOST}:${PORT} -> GOWA=${GOWA_URL} (anti-ban delay ${ANTI_BAN_MIN_DELAY_MS}-${ANTI_BAN_MAX_DELAY_MS}ms)`
  )
  if (!WA_API_KEY) {
    console.warn("[wa-api] WARNING: WA_API_KEY is empty! Requests will be rejected.")
  }
})
