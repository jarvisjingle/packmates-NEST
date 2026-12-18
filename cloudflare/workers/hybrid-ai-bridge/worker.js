/**
 * Hybrid AI Bridge — Cloudflare Worker
 * Version: 0.2.1
 *
 * Reliability goals:
 * - idempotent task submission when the client retries after a network timeout;
 * - atomic queue/agent claims to avoid duplicate model execution;
 * - expiring leases and scheduled recovery for interrupted Gemini work;
 * - token-bound Qwen leases with renewal and idempotent result reporting;
 * - bounded request/response sizes and defensive validation;
 * - provider-native Gemini payloads and streaming pass-through.
 */

const VERSION = "0.2.1";
const MAX_JSON_BYTES = 1024 * 1024;
const MAX_GEMINI_BODY_BYTES = 20 * 1024 * 1024;
const MAX_PROMPT_CHARS = 200_000;
const MAX_MESSAGE_CHARS = 64_000;
const MAX_RESULT_CHARS = 800_000;
const MAX_METADATA_CHARS = 16_000;
const GEMINI_LEASE_MS = 180_000;
const QWEN_LEASE_MS = 180_000;
const MAX_GEMINI_ATTEMPTS = 5;

const JSON_HEADERS = {
  "content-type": "application/json; charset=utf-8",
  "cache-control": "no-store, max-age=0",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer"
};

function json(data, status = 200, extra = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { ...JSON_HEADERS, ...extra }
  });
}

function nowIso() {
  return new Date().toISOString();
}

function validModel(model) {
  return typeof model === "string" && /^[A-Za-z0-9._-]{1,128}$/.test(model);
}

function safeError(error, secret = "") {
  let value = String(error ?? "Unknown error");
  if (secret) value = value.split(secret).join("[redacted]");
  return value.slice(0, 4_000);
}

function bytesEqual(a, b) {
  const x = new TextEncoder().encode(String(a ?? ""));
  const y = new TextEncoder().encode(String(b ?? ""));
  if (x.length !== y.length) return false;
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
  return diff === 0;
}

async function authorized(request, env) {
  const header = request.headers.get("authorization") || "";
  const supplied = header.startsWith("Bearer ") ? header.slice(7).trim() : "";
  return Boolean(env.BRIDGE_TOKEN) && bytesEqual(supplied, env.BRIDGE_TOKEN);
}

async function readBytesLimited(request, maxBytes) {
  const declared = Number(request.headers.get("content-length") || 0);
  if (Number.isFinite(declared) && declared > maxBytes) {
    const error = new Error("request_body_too_large");
    error.status = 413;
    throw error;
  }
  if (!request.body) return new Uint8Array();
  const reader = request.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel("request_body_too_large");
        const error = new Error("request_body_too_large");
        error.status = 413;
        throw error;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const result = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    result.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return result;
}

async function readJsonLimited(request, maxBytes = MAX_JSON_BYTES) {
  let bytes;
  try {
    bytes = await readBytesLimited(request, maxBytes);
  } catch (error) {
    if (error?.status === 413) throw error;
    throw new Error("request_body_read_failed");
  }
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    return JSON.parse(text);
  } catch {
    const error = new Error("invalid_json");
    error.status = 400;
    throw error;
  }
}

function normaliseNativeJson(value, fieldName) {
  if (value == null) return null;
  let parsed = value;
  if (typeof value === "string") {
    try { parsed = JSON.parse(value); }
    catch { throw new Error(`${fieldName}_must_be_valid_json`); }
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`${fieldName}_must_be_a_json_object`);
  }
  const encoded = JSON.stringify(parsed);
  if (encoded.length > MAX_JSON_BYTES) throw new Error(`${fieldName}_too_large`);
  return encoded;
}

async function taskById(db, id) {
  return db.prepare("SELECT * FROM tasks WHERE id = ?").bind(id).first();
}

function publicTask(task) {
  if (!task) return null;
  const {
    qwen_lease_token: _qwenLeaseToken,
    gemini_lease_token: _geminiLeaseToken,
    ...safe
  } = task;
  return safe;
}

async function applyRateLimit(request, env) {
  if (!env.API_LIMITER?.limit) return null;
  const key = request.headers.get("cf-connecting-ip") || "unknown-client";
  try {
    const result = await env.API_LIMITER.limit({ key });
    if (!result?.success) return json({ error: "rate_limited", retry_after_seconds: 60 }, 429, { "retry-after": "60" });
  } catch (error) {
    // Fail closed if the binding exists but cannot enforce its policy.
    console.error("rate_limit_binding_error", safeError(error));
    return json({ error: "rate_limit_unavailable" }, 503);
  }
  return null;
}

async function handleFetch(request, env) {
  const requestId = crypto.randomUUID();
  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, "") || "/";
  const method = request.method.toUpperCase();
  const responseHeaders = { "x-bridge-request-id": requestId };

  if (method === "OPTIONS") {
    const headers = {
      ...responseHeaders,
      "access-control-allow-methods": "GET,POST,OPTIONS",
      "access-control-allow-headers": "authorization,content-type,idempotency-key",
      "access-control-max-age": "86400",
      "vary": "Origin"
    };
    if (env.CORS_ORIGIN && request.headers.get("origin") === env.CORS_ORIGIN) {
      headers["access-control-allow-origin"] = env.CORS_ORIGIN;
    }
    return new Response(null, { status: 204, headers });
  }

  if (path === "/health" && method === "GET") {
    const healthLimited = await applyRateLimit(request, env);
    if (healthLimited) return healthLimited;
    try {
      await env.DB.prepare("SELECT 1 AS ok").first();
      return json({
        status: "ok",
        service: "hybrid-ai-bridge",
        version: VERSION,
        database: "connected",
        queue_binding: Boolean(env.GEMINI_QUEUE),
        qwen_transport: "authenticated-polling-with-leases",
        timestamp: nowIso(),
        request_id: requestId
      }, 200, responseHeaders);
    } catch (error) {
      console.error("health_database_error", requestId, safeError(error));
      return json({ status: "degraded", service: "hybrid-ai-bridge", version: VERSION,
        error: "database_unavailable", request_id: requestId }, 503, responseHeaders);
    }
  }

  if (!(await authorized(request, env))) {
    return json({ error: "unauthorized", request_id: requestId }, 401,
      { ...responseHeaders, "www-authenticate": "Bearer" });
  }

  const limited = await applyRateLimit(request, env);
  if (limited) return limited;

  if (path === "/v1/status" && method === "GET") {
    let database = "connected";
    try { await env.DB.prepare("SELECT 1").first(); }
    catch { database = "error"; }
    return json({
      service: "hybrid-ai-bridge", version: VERSION, database,
      gemini_api_key_configured: Boolean(env.GEMINI_API_KEY),
      gemini_model_configured: Boolean(env.GEMINI_MODEL),
      queue_binding: Boolean(env.GEMINI_QUEUE),
      rate_limit_binding: Boolean(env.API_LIMITER),
      timestamp: nowIso()
    }, 200, responseHeaders);
  }

  // Gemini provider-native REST proxy. The API key is injected only at the edge.
  const geminiMatch = path.match(/^\/v1\/gemini\/([^/]+)\/(generateContent|streamGenerateContent)$/);
  if (geminiMatch && method === "POST") {
    if (!env.GEMINI_API_KEY) return json({ error: "gemini_not_configured" }, 503, responseHeaders);
    let model;
    try { model = decodeURIComponent(geminiMatch[1]); }
    catch { return json({ error: "invalid_model_encoding" }, 400, responseHeaders); }
    if (!validModel(model)) return json({ error: "invalid_model" }, 400, responseHeaders);
    const contentType = request.headers.get("content-type") || "";
    if (!contentType.toLowerCase().includes("application/json")) {
      return json({ error: "content_type_must_be_application_json" }, 415, responseHeaders);
    }
    try {
      const bodyBytes = await readBytesLimited(request, MAX_GEMINI_BODY_BYTES);
      const query = new URLSearchParams(url.searchParams);
      query.delete("key");
      if (geminiMatch[2] === "streamGenerateContent") query.set("alt", "sse");
      const suffix = query.toString() ? `?${query.toString()}` : "";
      const upstreamUrl = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:${geminiMatch[2]}${suffix}`;
      const upstream = await fetch(upstreamUrl, {
        method: "POST",
        headers: { "content-type": "application/json", "x-goog-api-key": env.GEMINI_API_KEY },
        body: bodyBytes
      });
      const headers = new Headers(responseHeaders);
      headers.set("content-type", upstream.headers.get("content-type") || "application/json");
      headers.set("cache-control", "no-store, max-age=0");
      for (const name of ["retry-after", "x-request-id", "x-goog-request-id"]) {
        const value = upstream.headers.get(name);
        if (value) headers.set(name, value);
      }
      return new Response(upstream.body, { status: upstream.status, headers });
    } catch (error) {
      if (error?.status === 413) return json({ error: "request_body_too_large" }, 413, responseHeaders);
      console.error("gemini_proxy_error", requestId, safeError(error, env.GEMINI_API_KEY));
      return json({ error: "gemini_upstream_unavailable", request_id: requestId }, 502, responseHeaders);
    }
  }

  if (path === "/v1/tasks" && method === "POST") {
    let body;
    try { body = await readJsonLimited(request); }
    catch (error) { return json({ error: error?.status === 413 ? "request_body_too_large" : "invalid_json" }, error?.status || 400, responseHeaders); }
    if (!body || typeof body !== "object" || Array.isArray(body)) return json({ error: "invalid_request_object" }, 400, responseHeaders);
    const target = body.target || "both";
    if (!["gemini", "qwen", "both"].includes(target)) return json({ error: "invalid_target" }, 400, responseHeaders);
    if (typeof body.prompt !== "string" || !body.prompt.trim() || body.prompt.length > MAX_PROMPT_CHARS) {
      return json({ error: "prompt_required_or_too_large", max_characters: MAX_PROMPT_CHARS }, 400, responseHeaders);
    }

    const idempotencyKey = request.headers.get("idempotency-key")?.trim() || null;
    if (idempotencyKey && (!/^[A-Za-z0-9._:-]{8,120}$/.test(idempotencyKey))) {
      return json({ error: "invalid_idempotency_key" }, 400, responseHeaders);
    }
    if (idempotencyKey) {
      const existing = await env.DB.prepare("SELECT id, target, gemini_status, qwen_status FROM tasks WHERE idempotency_key = ?")
        .bind(idempotencyKey).first();
      if (existing) return json({ ...existing, deduplicated: true }, 200, responseHeaders);
    }

    let geminiRequest, qwenRequest;
    try {
      geminiRequest = normaliseNativeJson(body.gemini_request, "gemini_request");
      qwenRequest = normaliseNativeJson(body.qwen_request, "qwen_request");
    } catch (error) { return json({ error: error.message }, 400, responseHeaders); }

    const metadataObject = body.metadata && typeof body.metadata === "object" && !Array.isArray(body.metadata)
      ? { ...body.metadata } : {};
    const requestedModel = body.gemini_model ?? metadataObject.gemini_model ?? env.GEMINI_MODEL ?? null;
    if (requestedModel !== null && !validModel(requestedModel)) return json({ error: "invalid_gemini_model" }, 400, responseHeaders);
    if (requestedModel) metadataObject.gemini_model = requestedModel;
    const metadata = Object.keys(metadataObject).length ? JSON.stringify(metadataObject) : null;
    if (metadata && metadata.length > MAX_METADATA_CHARS) return json({ error: "metadata_too_large" }, 400, responseHeaders);

    const id = crypto.randomUUID();
    const now = nowIso();
    const geminiStatus = target === "qwen" ? "not_requested" : (requestedModel ? "queued" : "blocked_config");
    const qwenStatus = target === "gemini" ? "not_requested" : "queued";
    const geminiError = geminiStatus === "blocked_config" ? "Set gemini_model in the request or GEMINI_MODEL as a Worker variable." : null;

    try {
      await env.DB.prepare(
        `INSERT INTO tasks
         (id, created_at, updated_at, target, prompt, gemini_request, qwen_request,
          gemini_status, qwen_status, gemini_error, metadata, idempotency_key)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).bind(id, now, now, target, body.prompt, geminiRequest, qwenRequest,
        geminiStatus, qwenStatus, geminiError, metadata, idempotencyKey).run();
    } catch (error) {
      if (idempotencyKey) {
        const existing = await env.DB.prepare("SELECT id, target, gemini_status, qwen_status FROM tasks WHERE idempotency_key = ?")
          .bind(idempotencyKey).first();
        if (existing) return json({ ...existing, deduplicated: true }, 200, responseHeaders);
      }
      console.error("task_insert_error", requestId, safeError(error));
      return json({ error: "task_storage_failed", request_id: requestId }, 503, responseHeaders);
    }

    let finalGeminiStatus = geminiStatus;
    let finalGeminiError = geminiError;
    if (geminiStatus === "queued") {
      if (!env.GEMINI_QUEUE?.send) {
        finalGeminiStatus = "failed";
        finalGeminiError = "gemini_queue_binding_unavailable";
      } else {
        try { await env.GEMINI_QUEUE.send({ task_id: id }); }
        catch (error) {
          finalGeminiStatus = "failed";
          finalGeminiError = "queue_send_failed: " + safeError(error);
        }
      }
      if (finalGeminiStatus !== geminiStatus) {
        await env.DB.prepare("UPDATE tasks SET gemini_status=?, gemini_error=?, updated_at=? WHERE id=?")
          .bind(finalGeminiStatus, finalGeminiError, nowIso(), id).run();
      }
    }
    return json({ id, target, gemini_status: finalGeminiStatus, qwen_status: qwenStatus,
      status_url: `/v1/tasks/${id}`, request_id: requestId }, 202, responseHeaders);
  }

  const taskMatch = path.match(/^\/v1\/tasks\/([0-9a-f-]{36})(?:\/(retry|retry-qwen|messages))?$/i);
  if (taskMatch && method === "GET" && !taskMatch[2]) {
    const task = await taskById(env.DB, taskMatch[1]);
    if (!task) return json({ error: "not_found" }, 404, responseHeaders);
    return json(publicTask(task), 200, responseHeaders);
  }

  if (taskMatch && taskMatch[2] === "retry" && method === "POST") {
    let retryBody = {};
    try { retryBody = await readJsonLimited(request, 32 * 1024); }
    catch (error) { return json({ error: "invalid_json" }, error?.status || 400, responseHeaders); }
    if (!retryBody || typeof retryBody !== "object" || Array.isArray(retryBody)) return json({ error: "invalid_retry_body" }, 400, responseHeaders);
    const id = taskMatch[1];
    const task = await taskById(env.DB, id);
    if (!task) return json({ error: "not_found" }, 404, responseHeaders);
    if (task.gemini_status !== "failed" && task.gemini_status !== "blocked_config") {
      return json({ error: "gemini_task_not_retryable", current_status: task.gemini_status }, 409, responseHeaders);
    }
    if (!env.GEMINI_API_KEY) return json({ error: "gemini_not_configured" }, 503, responseHeaders);
    let retryMetadata = {};
    try { retryMetadata = task.metadata ? JSON.parse(task.metadata) : {}; } catch { retryMetadata = {}; }
    if (retryBody.gemini_model !== undefined) {
      if (!validModel(retryBody.gemini_model)) return json({ error: "invalid_gemini_model" }, 400, responseHeaders);
      retryMetadata.gemini_model = retryBody.gemini_model;
    }
    if (!validModel(retryMetadata.gemini_model || env.GEMINI_MODEL)) {
      return json({ error: "gemini_model_required" }, 400, responseHeaders);
    }
    const update = await env.DB.prepare(
      "UPDATE tasks SET gemini_status='queued', gemini_error=NULL, gemini_lease_until=NULL, metadata=?, updated_at=? WHERE id=? AND gemini_status IN ('failed','blocked_config')"
    ).bind(JSON.stringify(retryMetadata), nowIso(), id).run();
    if (update?.meta?.changes !== 1) return json({ error: "retry_race", current_status: (await taskById(env.DB, id))?.gemini_status }, 409, responseHeaders);
    try { await env.GEMINI_QUEUE.send({ task_id: id }); }
    catch (error) {
      await env.DB.prepare("UPDATE tasks SET gemini_status='failed', gemini_error=?, updated_at=? WHERE id=?")
        .bind("queue_send_failed: " + safeError(error), nowIso(), id).run();
      return json({ error: "queue_send_failed", id }, 503, responseHeaders);
    }
    return json({ id, gemini_status: "queued" }, 202, responseHeaders);
  }


  if (taskMatch && taskMatch[2] === "retry-qwen" && method === "POST") {
    const id = taskMatch[1];
    const task = await taskById(env.DB, id);
    if (!task) return json({ error: "not_found" }, 404, responseHeaders);
    if (task.qwen_status !== "failed") {
      return json({ error: "qwen_task_not_retryable", current_status: task.qwen_status }, 409, responseHeaders);
    }
    const update = await env.DB.prepare(
      "UPDATE tasks SET qwen_status='queued', qwen_result=NULL, qwen_error=NULL, qwen_lease_until=NULL, qwen_lease_token=NULL, updated_at=? WHERE id=? AND qwen_status='failed'"
    ).bind(nowIso(), id).run();
    if (update?.meta?.changes !== 1) return json({ error: "retry_race" }, 409, responseHeaders);
    return json({ id, qwen_status: "queued" }, 202, responseHeaders);
  }

  if (taskMatch && taskMatch[2] === "messages" && method === "GET") {
    const task = await env.DB.prepare("SELECT id FROM tasks WHERE id = ?").bind(taskMatch[1]).first();
    if (!task) return json({ error: "not_found" }, 404, responseHeaders);
    const rows = await env.DB.prepare(
      "SELECT id, task_id, from_agent, to_agent, content, created_at FROM agent_messages WHERE task_id = ? ORDER BY created_at LIMIT 500"
    ).bind(taskMatch[1]).all();
    return json({ messages: rows.results || [] }, 200, responseHeaders);
  }

  if (taskMatch && taskMatch[2] === "messages" && method === "POST") {
    let body;
    try { body = await readJsonLimited(request, 96 * 1024); }
    catch (error) { return json({ error: "invalid_json" }, error?.status || 400, responseHeaders); }
    if (!body || !["user", "gemini", "qwen"].includes(body.from_agent) ||
        !["user", "gemini", "qwen", "both"].includes(body.to_agent) ||
        typeof body.content !== "string" || !body.content.trim() || body.content.length > MAX_MESSAGE_CHARS) {
      return json({ error: "invalid_message" }, 400, responseHeaders);
    }
    const task = await env.DB.prepare("SELECT id FROM tasks WHERE id = ?").bind(taskMatch[1]).first();
    if (!task) return json({ error: "not_found" }, 404, responseHeaders);
    const messageId = crypto.randomUUID();
    await env.DB.prepare(
      "INSERT INTO agent_messages (id, task_id, from_agent, to_agent, content, created_at) VALUES (?, ?, ?, ?, ?, ?)"
    ).bind(messageId, taskMatch[1], body.from_agent, body.to_agent, body.content, nowIso()).run();
    return json({ id: messageId, stored: true }, 201, responseHeaders);
  }

  if (path === "/v1/agents/qwen/heartbeat" && method === "POST") {
    let body = {};
    try { body = await readJsonLimited(request, 32 * 1024); }
    catch (error) { return json({ error: "invalid_json" }, error?.status || 400, responseHeaders); }
    if (!body || typeof body !== "object" || Array.isArray(body)) return json({ error: "invalid_heartbeat" }, 400, responseHeaders);
    const now = nowIso();
    await env.DB.prepare(
      `INSERT INTO agent_presence (agent, last_seen, client_version, capabilities)
       VALUES ('qwen', ?, ?, ?)
       ON CONFLICT(agent) DO UPDATE SET last_seen=excluded.last_seen,
       client_version=excluded.client_version, capabilities=excluded.capabilities`
    ).bind(now, String(body.client_version || "").slice(0, 80),
      body.capabilities == null ? null : JSON.stringify(body.capabilities).slice(0, MAX_METADATA_CHARS)).run();
    return json({ agent: "qwen", status: "online", last_seen: now }, 200, responseHeaders);
  }

  if (path === "/v1/agents/qwen/next" && method === "GET") {
    const nowMs = Date.now();
    const leaseUntil = nowMs + QWEN_LEASE_MS;
    const leasedRows = await env.DB.prepare(
      `UPDATE tasks
       SET qwen_status='leased', qwen_attempts=qwen_attempts+1,
           qwen_lease_until=?, qwen_lease_token=lower(hex(randomblob(16))), updated_at=?
       WHERE id = (
         SELECT id FROM tasks
         WHERE qwen_status='queued' OR (qwen_status='leased' AND qwen_lease_until < ?)
         ORDER BY created_at LIMIT 1
       )
       AND (qwen_status='queued' OR (qwen_status='leased' AND qwen_lease_until < ?))
       RETURNING id, target, prompt, qwen_request, gemini_status, gemini_result, metadata, qwen_attempts, qwen_lease_token`
    ).bind(leaseUntil, nowIso(), nowMs, nowMs).all();
    const leased = leasedRows?.results?.[0] || null;
    return json({ tasks: leased ? [leased] : [], lease_ms: QWEN_LEASE_MS }, 200, responseHeaders);
  }

  if (path === "/v1/agents/qwen/lease" && method === "POST") {
    let body;
    try { body = await readJsonLimited(request, 16 * 1024); }
    catch (error) { return json({ error: "invalid_json" }, error?.status || 400, responseHeaders); }
    if (!body || typeof body.task_id !== "string" || typeof body.lease_token !== "string") {
      return json({ error: "invalid_lease_request" }, 400, responseHeaders);
    }
    const currentTask = await taskById(env.DB, body.task_id);
    if (!currentTask) return json({ error: "not_found" }, 404, responseHeaders);
    if (["completed", "failed"].includes(currentTask.qwen_status) && currentTask.qwen_lease_token === body.lease_token) {
      return json({ task_id: body.task_id, terminal_status: currentTask.qwen_status, already_terminal: true }, 200, responseHeaders);
    }
    const newUntil = Date.now() + QWEN_LEASE_MS;
    const update = await env.DB.prepare(
      "UPDATE tasks SET qwen_lease_until=?, updated_at=? WHERE id=? AND qwen_status='leased' AND qwen_lease_token=?"
    ).bind(newUntil, nowIso(), body.task_id, body.lease_token).run();
    if (update?.meta?.changes !== 1) return json({ error: "lease_lost" }, 409, responseHeaders);
    return json({ task_id: body.task_id, lease_until: newUntil, lease_ms: QWEN_LEASE_MS }, 200, responseHeaders);
  }

  if (path === "/v1/agents/qwen/result" && method === "POST") {
    let body;
    try { body = await readJsonLimited(request, MAX_JSON_BYTES); }
    catch (error) { return json({ error: "invalid_json" }, error?.status || 400, responseHeaders); }
    if (!body || typeof body.task_id !== "string" || typeof body.lease_token !== "string" ||
        !["completed", "failed"].includes(body.status)) return json({ error: "invalid_result" }, 400, responseHeaders);
    let resultText = null;
    if (body.status === "completed") {
      try { resultText = JSON.stringify(body.result ?? null); }
      catch { return json({ error: "result_not_serializable" }, 400, responseHeaders); }
      if (resultText.length > MAX_RESULT_CHARS) return json({ error: "result_too_large", max_characters: MAX_RESULT_CHARS }, 413, responseHeaders);
    }
    const errorText = body.error == null ? null : String(body.error).slice(0, 4_000);
    const task = await taskById(env.DB, body.task_id);
    if (!task) return json({ error: "not_found" }, 404, responseHeaders);
    // A repeated result upload after a lost HTTP response is safe and idempotent.
    if (["completed", "failed"].includes(task.qwen_status) && task.qwen_lease_token === body.lease_token) {
      return json({ id: body.task_id, qwen_status: task.qwen_status, deduplicated: true }, 200, responseHeaders);
    }
    if (task.qwen_status !== "leased" || task.qwen_lease_token !== body.lease_token || Number(task.qwen_lease_until || 0) < Date.now()) {
      return json({ error: "task_lease_lost", current_status: task.qwen_status }, 409, responseHeaders);
    }
    const update = await env.DB.prepare(
      `UPDATE tasks SET qwen_status=?, qwen_result=?, qwen_error=?,
       qwen_lease_until=NULL, updated_at=? WHERE id=? AND qwen_status='leased' AND qwen_lease_token=?`
    ).bind(body.status, resultText, errorText, nowIso(), body.task_id, body.lease_token).run();
    if (update?.meta?.changes !== 1) return json({ error: "result_race_lost" }, 409, responseHeaders);
    return json({ id: body.task_id, qwen_status: body.status }, 200, responseHeaders);
  }

  if (path === "/v1/agents/presence" && method === "GET") {
    const rows = await env.DB.prepare(
      "SELECT agent, last_seen, client_version, capabilities FROM agent_presence"
    ).all();
    const currentTime = Date.now();
    const agents = (rows.results || []).map(item => {
      const seen = Date.parse(item.last_seen);
      const ageSeconds = Number.isFinite(seen) ? Math.max(0, Math.floor((currentTime - seen) / 1000)) : null;
      return { ...item, age_seconds: ageSeconds, online: ageSeconds !== null && ageSeconds <= 90 };
    });
    return json({ agents }, 200, responseHeaders);
  }

  return json({ error: "not_found", request_id: requestId }, 404, responseHeaders);
}

async function readResponseTextLimited(response, maxBytes) {
  if (!response.body) return "";
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel("response_body_too_large");
        const error = new Error("Gemini response exceeds bridge storage limit");
        error.retryable = false;
        throw error;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const combined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(combined);
}

async function processGeminiMessage(message, env) {
  const taskId = message?.body?.task_id;
  if (typeof taskId !== "string" || !/^[0-9a-f-]{36}$/i.test(taskId)) return;

  const now = Date.now();
  // Atomic compare-and-set: only one delivery can claim a queued task.
  const claimedRows = await env.DB.prepare(
    `UPDATE tasks SET gemini_status='processing', gemini_attempts=gemini_attempts+1,
       gemini_lease_until=?, gemini_error=NULL, updated_at=?
     WHERE id=? AND gemini_status='queued'
     RETURNING *`
  ).bind(now + GEMINI_LEASE_MS, nowIso(), taskId).all();
  const task = claimedRows?.results?.[0] || null;
  if (!task) return; // duplicate delivery, stale message, or already terminal

  if (!env.GEMINI_API_KEY) {
    await env.DB.prepare(
      "UPDATE tasks SET gemini_status='blocked_config', gemini_error='GEMINI_API_KEY Worker secret is not configured', gemini_lease_until=NULL, updated_at=? WHERE id=? AND gemini_status='processing'"
    ).bind(nowIso(), taskId).run();
    return;
  }

  let metadata = {};
  try { metadata = task.metadata ? JSON.parse(task.metadata) : {}; }
  catch { metadata = {}; }
  const model = metadata.gemini_model || env.GEMINI_MODEL;
  if (!validModel(model)) {
    await env.DB.prepare(
      "UPDATE tasks SET gemini_status='blocked_config', gemini_error='A valid gemini_model or GEMINI_MODEL is required', gemini_lease_until=NULL, updated_at=? WHERE id=? AND gemini_status='processing'"
    ).bind(nowIso(), taskId).run();
    return;
  }

  let requestBody;
  try { requestBody = task.gemini_request ? JSON.parse(task.gemini_request) : null; }
  catch { requestBody = null; }
  if (!requestBody || typeof requestBody !== "object" || Array.isArray(requestBody)) {
    requestBody = { contents: [{ role: "user", parts: [{ text: task.prompt }] }] };
  }

  const attempt = Number(task.gemini_attempts || 1);
  let timeoutId;
  const controller = new AbortController();
  try {
    timeoutId = setTimeout(() => controller.abort("gemini_timeout"), 110_000);
    const response = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`,
      {
        method: "POST",
        headers: { "content-type": "application/json", "x-goog-api-key": env.GEMINI_API_KEY },
        body: JSON.stringify(requestBody),
        signal: controller.signal
      }
    );
    const responseText = await readResponseTextLimited(response, MAX_RESULT_CHARS);
    if (!response.ok) {
      const retryable = response.status === 408 || response.status === 425 || response.status === 429 || response.status >= 500;
      if (retryable && attempt < MAX_GEMINI_ATTEMPTS) {
        await env.DB.prepare(
          "UPDATE tasks SET gemini_status='queued', gemini_lease_until=NULL, gemini_error=?, updated_at=? WHERE id=? AND gemini_status='processing'"
        ).bind(`Gemini HTTP ${response.status}: ${responseText.slice(0, 3000)}`, nowIso(), taskId).run();
        message.retry({ delaySeconds: Math.min(120, 5 * (2 ** Math.max(0, attempt - 1))) });
        return;
      }
      await env.DB.prepare(
        "UPDATE tasks SET gemini_status='failed', gemini_error=?, gemini_lease_until=NULL, updated_at=? WHERE id=? AND gemini_status='processing'"
      ).bind(`Gemini HTTP ${response.status}: ${responseText.slice(0, 4000)}`, nowIso(), taskId).run();
      return;
    }
    const update = await env.DB.prepare(
      "UPDATE tasks SET gemini_status='completed', gemini_result=?, gemini_error=NULL, gemini_lease_until=NULL, updated_at=? WHERE id=? AND gemini_status='processing'"
    ).bind(responseText, nowIso(), taskId).run();
    if (update?.meta?.changes !== 1) console.warn("gemini_result_not_committed", taskId);
  } catch (error) {
    const retryable = attempt < MAX_GEMINI_ATTEMPTS && error?.retryable !== false;
    const detail = safeError(error, env.GEMINI_API_KEY);
    if (retryable) {
      await env.DB.prepare(
        "UPDATE tasks SET gemini_status='queued', gemini_lease_until=NULL, gemini_error=?, updated_at=? WHERE id=? AND gemini_status='processing'"
      ).bind(detail, nowIso(), taskId).run();
      message.retry({ delaySeconds: Math.min(120, 5 * (2 ** Math.max(0, attempt - 1))) });
    } else {
      await env.DB.prepare(
        "UPDATE tasks SET gemini_status='failed', gemini_error=?, gemini_lease_until=NULL, updated_at=? WHERE id=? AND gemini_status='processing'"
      ).bind(detail, nowIso(), taskId).run();
    }
  } finally {
    if (timeoutId) clearTimeout(timeoutId);
  }
}

async function recoverGeminiTasks(env) {
  const now = Date.now();
  // Recover crashes after an atomic claim but before a result was stored.
  await env.DB.prepare(
    "UPDATE tasks SET gemini_status='queued', gemini_lease_until=NULL, gemini_error='Recovered expired processing lease', updated_at=? WHERE gemini_status='processing' AND gemini_lease_until < ?"
  ).bind(nowIso(), now).run();
  // Re-enqueue any queued tasks. Duplicate Queue messages are safe due to atomic claim.
  const pending = await env.DB.prepare(
    "SELECT id FROM tasks WHERE gemini_status='queued' ORDER BY created_at LIMIT 50"
  ).all();
  for (const item of pending.results || []) {
    try { await env.GEMINI_QUEUE.send({ task_id: item.id }); }
    catch (error) { console.error("scheduled_requeue_error", item.id, safeError(error)); }
  }
}

export default {
  async fetch(request, env) {
    try { return await handleFetch(request, env); }
    catch (error) {
      const requestId = crypto.randomUUID();
      console.error("unhandled_request_error", requestId, safeError(error));
      const status = error?.status && Number.isInteger(error.status) ? error.status : 500;
      return json({ error: status === 413 ? "request_body_too_large" : "internal_error", request_id: requestId }, status);
    }
  },

  async queue(batch, env) {
    for (const message of batch.messages) {
      try { await processGeminiMessage(message, env); }
      catch (error) {
        console.error("queue_message_error", safeError(error));
        try { message.retry({ delaySeconds: 30 }); }
        catch (retryError) { console.error("queue_retry_error", safeError(retryError)); }
      }
    }
  },

  async scheduled(_controller, env, ctx) {
    ctx.waitUntil(recoverGeminiTasks(env));
  }
};
