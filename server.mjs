import crypto from "node:crypto"
import http from "node:http"

const PORT = Number(process.env.PORT || 3001)
const HOST = process.env.HOST || "0.0.0.0"

const GOWA_URL = (process.env.GOWA_URL || "http://gowa:3000").replace(/\/+$/, "")
const GOWA_BASIC_AUTH = (process.env.GOWA_BASIC_AUTH || "").trim()
const WA_API_KEY = (process.env.WA_API_KEY || "").trim()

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

function extractDevices(gowaBody) {
  const results = gowaBody?.results
  if (Array.isArray(results)) return results
  if (Array.isArray(gowaBody?.data)) return gowaBody.data
  if (results && typeof results === "object" && results.device) {
    return [results]
  }
  return []
}

async function handleStatus(res) {
  const upstream = await gowaFetch("/app/devices", { method: "GET" })
  if (!upstream.ok) {
    return sendJson(res, 502, {
      ok: false,
      connected: false,
      error:
        upstream.body?.message ||
        `GOWA returned HTTP ${upstream.status} on /app/devices`,
      queueLength,
    })
  }

  const devices = extractDevices(upstream.body)
  const connected = devices.length > 0

  return sendJson(res, 200, {
    ok: true,
    connected,
    devices,
    queueLength,
    antiBan: {
      minDelayMs: ANTI_BAN_MIN_DELAY_MS,
      maxDelayMs: ANTI_BAN_MAX_DELAY_MS,
    },
  })
}

async function handleLoginQr(res) {
  const upstream = await gowaFetch("/app/login", { method: "GET" })
  if (!upstream.ok) {
    const message =
      upstream.body?.message ||
      (typeof upstream.body === "string" ? upstream.body : "") ||
      `GOWA returned HTTP ${upstream.status} on /app/login`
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
      headers: gowaHeaders(),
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
    })
  } finally {
    clearTimeout(timer)
  }
}

async function handleReconnect(res) {
  const upstream = await gowaFetch("/app/reconnect", { method: "GET" })
  if (!upstream.ok) {
    return sendJson(res, 502, {
      ok: false,
      error:
        upstream.body?.message ||
        `GOWA returned HTTP ${upstream.status} on /app/reconnect`,
      raw: upstream.body,
    })
  }
  return sendJson(res, 200, {
    ok: true,
    message: upstream.body?.message || "Reconnect triggered.",
    raw: upstream.body,
  })
}

async function handleLogout(res) {
  const upstream = await gowaFetch("/app/logout", { method: "GET" })
  if (!upstream.ok) {
    return sendJson(res, 502, {
      ok: false,
      error:
        upstream.body?.message ||
        `GOWA returned HTTP ${upstream.status} on /app/logout`,
      raw: upstream.body,
    })
  }
  return sendJson(res, 200, {
    ok: true,
    message: upstream.body?.message || "Logged out successfully.",
    raw: upstream.body,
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
      headers: { "Content-Type": "application/json" },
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
