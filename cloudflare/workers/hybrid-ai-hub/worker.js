const VERSION = "1.0.3";
const DEFAULT_MODEL = "gemini-4-hydrogen";
const DEFAULT_TEMPERATURE = 1.0;
const DEFAULT_MAX_OUTPUT_TOKENS = null;
const MAX_BODY_BYTES = 2 * 1024 * 1024;
const MAX_RESULT_BYTES = 1_500_000;
const GEMINI_MAX_SEGMENTS = 16;
const GEMINI_LEASE_MS = 14 * 60 * 1000;
const GEMINI_SEGMENT_TIMEOUT_MS = 13 * 60 * 1000;
const QWEN_LEASE_MS = 180000;

const HEADERS = {
  "content-type": "application/json; charset=utf-8",
  "cache-control": "no-store, max-age=0",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer"
};

function response(data, status = 200, extra = {}) {
  return new Response(JSON.stringify(data), { status, headers: { ...HEADERS, ...extra } });
}
function iso() { return new Date().toISOString(); }
function errStatus(message, status = 400) { const e = new Error(message); e.status = status; return e; }
function validModel(x) { return typeof x === "string" && /^[A-Za-z0-9._-]{1,128}$/.test(x); }
function safeError(e) { return String(e?.message || e || "unknown_error").slice(0, 3000); }
function utf8Length(s) { return new TextEncoder().encode(s).length; }
async function constantTimeEqual(a, b) {
  const enc = new TextEncoder();
  const [x, y] = await Promise.all([
    crypto.subtle.digest("SHA-256", enc.encode(String(a || ""))),
    crypto.subtle.digest("SHA-256", enc.encode(String(b || "")))
  ]);
  const xa = new Uint8Array(x), ya = new Uint8Array(y);
  let diff = 0;
  for (let i = 0; i < xa.length; i++) diff |= xa[i] ^ ya[i];
  return diff === 0 && Boolean(a) && Boolean(b);
}
async function auth(request, env) {
  const h = request.headers.get("authorization") || "";
  const value = h.startsWith("Bearer ") ? h.slice(7).trim() : "";
  return env.BRIDGE_TOKEN ? constantTimeEqual(value, env.BRIDGE_TOKEN) : false;
}
async function readJson(request, max = MAX_BODY_BYTES) {
  const declared = Number(request.headers.get("content-length") || 0);
  if (Number.isFinite(declared) && declared > max) throw errStatus("body_too_large", 413);
  const bytes = await readStreamBytesLimited(request.body, max);
  try {
    const value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("not_object");
    return value;
  } catch { throw errStatus("invalid_json_object", 400); }
}
async function readStreamBytesLimited(stream,max,errorMessage="body_too_large"){
   if(!stream)return new Uint8Array();
   const reader=stream.getReader(),chunks=[];let size=0;
   try{
     while(true){
       const {done,value}=await reader.read();if(done)break;
       size+=value.byteLength;
       if(size>max){try{await reader.cancel("body_too_large")}catch{}throw errStatus(errorMessage,413)}
       chunks.push(value);
     }
   }finally{try{reader.releaseLock()}catch{}}
   const bytes=new Uint8Array(size);let offset=0;
   for(const chunk of chunks){bytes.set(chunk,offset);offset+=chunk.byteLength}
   return bytes;
 }
 async function readResponseTextLimited(response,maxBytes){
   const declared=Number(response.headers.get("content-length")||0);
   if(Number.isFinite(declared)&&declared>maxBytes)throw errStatus("gemini_result_exceeds_storage_limit",413);
   const bytes=await readStreamBytesLimited(response.body,maxBytes,"gemini_result_exceeds_storage_limit");
   return new TextDecoder("utf-8",{fatal:true}).decode(bytes);
 }
async function getTask(db, id) {
  return db.prepare("SELECT * FROM tasks WHERE id = ?").bind(id).first();
}
function publicTask(t) {
  if (!t) return null;
  const { qwen_lease_token, gemini_lease_token, gemini_continuation_token, ...safe } = t;
  return safe;
}
function normalizeGeminiRequest(task) {
  let body = {};
  if (task.gemini_request) body = JSON.parse(task.gemini_request);
  if (!Array.isArray(body.contents)) body.contents = [{ role: "user", parts: [{ text: task.prompt }] }];
  if (!body.generationConfig || typeof body.generationConfig !== "object") body.generationConfig = {};
  // No fixed output cap: respect explicit task limits, otherwise use the model default.
  const model = task.gemini_model || DEFAULT_MODEL;
  // Gemini 4 currently ignores custom sampling values; retain the requested app default
  // in metadata but do not send a parameter the provider says has no effect.
  if (/^gemini-4-/i.test(model)) {
    delete body.generationConfig.temperature;
    if (!body.generationConfig.thinkingConfig ||
        typeof body.generationConfig.thinkingConfig !== "object" ||
        Array.isArray(body.generationConfig.thinkingConfig)) {
      body.generationConfig.thinkingConfig = {};
    }
    // Gemini 4 defaults to high thinking. Use low for the fast bridge path;
    // callers can opt into medium, high, or xhigh in gemini_request.
    if (typeof body.generationConfig.thinkingConfig.thinkingLevel !== "string") {
      body.generationConfig.thinkingConfig.thinkingLevel = "low";
    }
  } else if (body.generationConfig.temperature == null) {
    body.generationConfig.temperature = DEFAULT_TEMPERATURE;
  }
  return body;
}
function responseText(payload) {
  const out = [];
  for (const c of payload?.candidates || []) {
    for (const p of c?.content?.parts || []) if (typeof p.text === "string") out.push(p.text);
  }
  return out.join("\n");
}
async function geminiGenerateSegment(task, env, continuationToken = null) {
  if (!env.GEMINI_API_KEY) throw errStatus("gemini_secret_missing", 503);
  const model = task.gemini_model || env.GEMINI_MODEL || DEFAULT_MODEL;
  if (!validModel(model)) throw errStatus("invalid_gemini_model", 400);
  const body = normalizeGeminiRequest(task);
  if (continuationToken) body.continuationToken = continuationToken;
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
  let upstream;
  try {
    upstream = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json", "x-goog-api-key": env.GEMINI_API_KEY },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(GEMINI_SEGMENT_TIMEOUT_MS)
    });
  } catch (e) { const err = errStatus(`gemini_transport_error: ${safeError(e)}`, 503); err.retryable = true; throw err; }
  const raw = await readResponseTextLimited(upstream, MAX_RESULT_BYTES);
  if (!upstream.ok) {
    const retryable = upstream.status === 408 || upstream.status === 425 || upstream.status === 429 || upstream.status >= 500;
    const e = errStatus(`gemini_http_${upstream.status}: ${raw.slice(0, 1500)}`, retryable ? 503 : 400);
    e.retryable = retryable;
    throw e;
  }
  try { return JSON.parse(raw); } catch { throw errStatus("gemini_invalid_json_response", 502); }
}
function assembleGeminiResult(model, segments) {
  const text = segments.map(responseText).filter(Boolean).join("");
  const result = { provider: "google-gemini", model, segments, text, continued: segments.length > 1 };
  if (utf8Length(JSON.stringify(result)) > MAX_RESULT_BYTES) throw errStatus("gemini_result_exceeds_storage_limit", 413);
  return result;
}
async function geminiGenerate(task, env) {
  const model = task.gemini_model || env.GEMINI_MODEL || DEFAULT_MODEL;
  const segments = [];
  let continuationToken = null;
  for (let i = 0; i < GEMINI_MAX_SEGMENTS; i++) {
    const part = await geminiGenerateSegment(task, env, continuationToken);
    segments.push(part);
    continuationToken = part.continuationToken || null;
    if (!continuationToken) return assembleGeminiResult(model, segments);
    assembleGeminiResult(model, segments);
  }
  throw errStatus("gemini_continuation_segment_limit_reached", 502);
}
async function updateTask(db, id, fields) {
  const keys = Object.keys(fields);
  const sql = `UPDATE tasks SET ${keys.map(k => `${k} = ?`).join(", ")}, updated_at = ? WHERE id = ?`;
  await db.prepare(sql).bind(...keys.map(k => fields[k]), iso(), id).run();
}
async function handleTaskSubmission(request, env) {
  const body = await readJson(request);
  const target = body.target || "both";
  if (!["gemini", "qwen", "both"].includes(target)) throw errStatus("invalid_target", 400);
  if (typeof body.prompt !== "string" || !body.prompt.trim() || body.prompt.length > 200000) throw errStatus("prompt_required_or_too_large", 400);
  const idem = request.headers.get("idempotency-key")?.trim() || null;
  if (idem && !/^[A-Za-z0-9._:-]{8,120}$/.test(idem)) throw errStatus("invalid_idempotency_key", 400);
  if (idem) {
    const old = await env.DB.prepare("SELECT id,target,gemini_status,qwen_status FROM tasks WHERE idempotency_key=?").bind(idem).first();
    if (old) return response({ ...old, deduplicated: true }, 200);
  }
  const model = body.gemini_model || env.GEMINI_MODEL || DEFAULT_MODEL;
  if (target !== "qwen" && !validModel(model)) throw errStatus("invalid_gemini_model", 400);
  for (const [k, v] of [["gemini_request", body.gemini_request], ["qwen_request", body.qwen_request]]) {
    if (v != null && (!v || typeof v !== "object" || Array.isArray(v))) throw errStatus(`${k}_must_be_object`, 400);
  }
  const id = crypto.randomUUID();
  const now = iso();
  const geminiStatus = target === "qwen" ? "not_requested" : "queued";
  const qwenStatus = target === "gemini" ? "not_requested" : "queued";
  const metadata = {
    temperature_default: DEFAULT_TEMPERATURE,
    context_policy: "ollama-resource-default",
    max_output_tokens_target: null,
    created_by: "hybrid-ai-hub"
  };
  await env.DB.prepare(`INSERT INTO tasks
    (id,created_at,updated_at,target,prompt,gemini_model,gemini_request,qwen_request,gemini_status,qwen_status,metadata,idempotency_key)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`)
    .bind(id, now, now, target, body.prompt, model,
      body.gemini_request ? JSON.stringify(body.gemini_request) : null,
      body.qwen_request ? JSON.stringify(body.qwen_request) : null,
      geminiStatus, qwenStatus, JSON.stringify(metadata), idem).run();
  if (geminiStatus === "queued") {
    try { await env.GEMINI_QUEUE.send({ task_id: id }); }
    catch (e) {
      await updateTask(env.DB, id, { gemini_status: "failed", gemini_error: `queue_send_failed: ${safeError(e)}` });
      throw errStatus("gemini_queue_send_failed_task_saved", 503);
    }
  }
  return response({ id, target, gemini_status: geminiStatus, qwen_status: qwenStatus, status_url: `/v1/tasks/${id}` }, 202);
}
async function fetchHandler(request, env) {
  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, "") || "/";
  const method = request.method.toUpperCase();
  const requestId = crypto.randomUUID();
  const extra = { "x-bridge-request-id": requestId };
  if (path === "/health" && method === "GET") {
    try {
      await env.DB.prepare("SELECT 1 AS ok").first();
      return response({ status: "ok", service: "hybrid-ai-hub", version: VERSION, database: "connected", queue: Boolean(env.GEMINI_QUEUE), timestamp: iso() }, 200, extra);
    } catch { return response({ status: "degraded", service: "hybrid-ai-hub", version: VERSION, database: "unavailable" }, 503, extra); }
  }
  if (!(await auth(request, env))) return response({ error: "unauthorized", request_id: requestId }, 401, { ...extra, "www-authenticate": "Bearer" });
  if (path === "/v1/status" && method === "GET") {
    let db = "connected"; try { await env.DB.prepare("SELECT 1").first(); } catch { db = "error"; }
    return response({ service: "hybrid-ai-hub", version: VERSION, database: db, gemini_key_configured: Boolean(env.GEMINI_API_KEY), default_model: env.GEMINI_MODEL || DEFAULT_MODEL, defaults: { temperature: DEFAULT_TEMPERATURE, context_policy: "ollama-resource-default", max_output_tokens: DEFAULT_MAX_OUTPUT_TOKENS }, queue: Boolean(env.GEMINI_QUEUE) }, 200, extra);
  }
  const direct = path.match(/^\/v1\/gemini\/([^/]+)\/generate$/);
  if (direct && method === "POST") {
    const model = decodeURIComponent(direct[1]);
    if (!validModel(model)) return response({ error: "invalid_gemini_model" }, 400, extra);
    const fakeTask = { gemini_model: model, gemini_request: null, prompt: "" };
    try {
      const body = await readJson(request, MAX_BODY_BYTES);
      fakeTask.prompt = typeof body.prompt === "string" ? body.prompt : "";
      fakeTask.gemini_request = body.request ? JSON.stringify(body.request) : null;
      const result = await geminiGenerate(fakeTask, env);
      return response(result, 200, extra);
    } catch (e) { return response({ error: safeError(e) }, e.status || 502, extra); }
  }
  if (path === "/v1/tasks" && method === "POST") {
    try { const r = await handleTaskSubmission(request, env); const h = new Headers(r.headers); h.set("x-bridge-request-id", requestId); return new Response(r.body, {status:r.status,headers:h}); }
    catch (e) { return response({ error: safeError(e), request_id: requestId }, e.status || 500, extra); }
  }
  let m = path.match(/^\/v1\/tasks\/([0-9a-f-]{36})(?:\/(messages))?$/i);
  if (m && method === "GET" && !m[2]) {
    const t = await getTask(env.DB, m[1]); if (!t) return response({error:"not_found"},404,extra); return response(publicTask(t),200,extra);
  }
  if (m && m[2] === "messages" && method === "POST") {
    const b = await readJson(request, 128*1024);
    if (!["user","gemini","qwen","system"].includes(b.from_agent) || !["user","gemini","qwen","both"].includes(b.to_agent) || typeof b.content !== "string" || !b.content.trim() || b.content.length > 64000) return response({error:"invalid_message"},400,extra);
    if (!(await getTask(env.DB,m[1]))) return response({error:"not_found"},404,extra);
    const id = crypto.randomUUID(); await env.DB.prepare("INSERT INTO agent_messages(id,task_id,from_agent,to_agent,content,created_at) VALUES(?,?,?,?,?,?)").bind(id,m[1],b.from_agent,b.to_agent,b.content,iso()).run();
    return response({id,stored:true},201,extra);
  }
  if (m && m[2] === "messages" && method === "GET") {
    const rows = await env.DB.prepare("SELECT id,from_agent,to_agent,content,created_at FROM agent_messages WHERE task_id=? ORDER BY created_at LIMIT 500").bind(m[1]).all();
    return response({messages:rows.results||[]},200,extra);
  }
  if (path === "/v1/agents/qwen/heartbeat" && method === "POST") {
    const b = await readJson(request,32768); const now=iso();
    await env.DB.prepare(`INSERT INTO agent_presence(agent,last_seen,client_version,capabilities) VALUES('qwen',?,?,?) ON CONFLICT(agent) DO UPDATE SET last_seen=excluded.last_seen,client_version=excluded.client_version,capabilities=excluded.capabilities`).bind(now,String(b.client_version||VERSION).slice(0,80),JSON.stringify(b.capabilities||{}).slice(0,16000)).run();
    return response({agent:"qwen",status:"online",last_seen:now},200,extra);
  }
  if (path === "/v1/agents/qwen/next" && method === "GET") {
    const now = Date.now(), until = now + QWEN_LEASE_MS;
    const r = await env.DB.prepare(`UPDATE tasks SET qwen_status='leased',qwen_attempts=qwen_attempts+1,qwen_lease_until=?,qwen_lease_token=lower(hex(randomblob(16))),updated_at=? WHERE id=(SELECT id FROM tasks WHERE qwen_status='queued' OR (qwen_status='leased' AND qwen_lease_until<?) ORDER BY created_at LIMIT 1) AND (qwen_status='queued' OR (qwen_status='leased' AND qwen_lease_until<?)) RETURNING id,prompt,qwen_request,qwen_attempts,qwen_lease_token`).bind(until,iso(),now,now).all();
    return response({tasks:r.results||[],lease_ms:QWEN_LEASE_MS},200,extra);
  }
  if (path === "/v1/agents/qwen/lease" && method === "POST") {
    const b=await readJson(request,16000); if(typeof b.task_id!=="string"||typeof b.lease_token!=="string") return response({error:"invalid_lease"},400,extra);
    const r=await env.DB.prepare("UPDATE tasks SET qwen_lease_until=?,updated_at=? WHERE id=? AND qwen_status='leased' AND qwen_lease_token=?").bind(Date.now()+QWEN_LEASE_MS,iso(),b.task_id,b.lease_token).run();
    return r.meta?.changes===1 ? response({renewed:true,lease_ms:QWEN_LEASE_MS},200,extra) : response({error:"lease_lost"},409,extra);
  }
  if (path === "/v1/agents/qwen/result" && method === "POST") {
    const b=await readJson(request,MAX_BODY_BYTES);
    if(typeof b.task_id!=="string"||typeof b.lease_token!=="string"||!["completed","failed"].includes(b.status)) return response({error:"invalid_result"},400,extra);
    const value=b.status==="completed"?JSON.stringify(b.result??null):null;
    if(value && utf8Length(value)>MAX_RESULT_BYTES) return response({error:"result_too_large"},413,extra);
    const existing = await getTask(env.DB, b.task_id);
    if (existing && ["completed", "failed"].includes(existing.qwen_status) && existing.qwen_lease_token === b.lease_token && existing.qwen_status === b.status) {
      return response({ stored: true, already_committed: true }, 200, extra);
    }
    const r=await env.DB.prepare("UPDATE tasks SET qwen_status=?,qwen_result=?,qwen_error=?,qwen_lease_until=NULL,updated_at=? WHERE id=? AND qwen_status='leased' AND qwen_lease_token=?").bind(b.status,value,b.error?String(b.error).slice(0,3000):null,iso(),b.task_id,b.lease_token).run();
    return r.meta?.changes===1 ? response({stored:true},200,extra) : response({error:"lease_lost_or_already_completed"},409,extra);
  }
  if (path === "/v1/agents/presence" && method === "GET") {
    const rows=await env.DB.prepare("SELECT agent,last_seen,client_version,capabilities FROM agent_presence").all(); return response({agents:rows.results||[]},200,extra);
  }
  return response({error:"not_found",path},404,extra);
}

async function consumeGemini(message, env) {
  const taskId = message.body?.task_id;
  if (typeof taskId !== "string") { message.ack(); return; }
  const now = Date.now();
  const claim = await env.DB.prepare(`UPDATE tasks
    SET gemini_status='running', gemini_attempts=gemini_attempts+1,
        gemini_lease_until=?, gemini_lease_token=lower(hex(randomblob(16))), updated_at=?
    WHERE id=? AND (gemini_status='queued' OR (gemini_status='running' AND COALESCE(gemini_lease_until,0) < ?))
    RETURNING *`).bind(now + GEMINI_LEASE_MS, iso(), taskId, now).first();
  if (!claim) {
    const current = await getTask(env.DB, taskId);
    if (!current || ["completed", "failed", "not_requested"].includes(current.gemini_status)) { message.ack(); return; }
    const wait = current.gemini_status === "running" ? Math.max(30, Math.ceil((Number(current.gemini_lease_until || now + 30000) - now) / 1000) + 5) : 30;
    message.retry({ delaySeconds: Math.min(900, wait) });
    return;
  }
  const leaseToken = claim.gemini_lease_token;
  try {
    const prior = claim.gemini_segments ? JSON.parse(claim.gemini_segments) : [];
    if (!Array.isArray(prior) || prior.length >= GEMINI_MAX_SEGMENTS) throw errStatus("gemini_continuation_segment_limit_reached", 502);
    const segment = await geminiGenerateSegment(claim, env, claim.gemini_continuation_token || null);
    const segments = [...prior, segment];
    const continuation = segment.continuationToken || null;
    const model = claim.gemini_model || env.GEMINI_MODEL || DEFAULT_MODEL;
    assembleGeminiResult(model, segments);
    if (continuation) {
      const saved = await env.DB.prepare(`UPDATE tasks SET gemini_status='queued', gemini_segments=?, gemini_continuation_token=?, gemini_lease_until=NULL, gemini_lease_token=NULL, gemini_error=NULL, updated_at=? WHERE id=? AND gemini_lease_token=?`)
        .bind(JSON.stringify(segments), continuation, iso(), taskId, leaseToken).run();
      if (saved?.meta?.changes !== 1) { message.ack(); return; }
      try { await env.GEMINI_QUEUE.send({ task_id: taskId }); message.ack(); }
      catch { message.retry({ delaySeconds: 30 }); }
      return;
    }
    const result = assembleGeminiResult(model, segments);
    const saved = await env.DB.prepare(`UPDATE tasks SET gemini_status='completed', gemini_result=?, gemini_segments=NULL, gemini_continuation_token=NULL, gemini_lease_until=NULL, gemini_lease_token=NULL, gemini_error=NULL, updated_at=? WHERE id=? AND gemini_lease_token=?`)
      .bind(JSON.stringify(result), iso(), taskId, leaseToken).run();
    if (saved?.meta?.changes === 1) message.ack(); else message.ack();
  } catch (e) {
    const retryable = e.retryable || (e.status >= 500 && e.status !== 501);
    if (retryable && Number(claim.gemini_attempts || 0) < MAX_GEMINI_ATTEMPTS) {
      await env.DB.prepare(`UPDATE tasks SET gemini_status='queued', gemini_lease_until=NULL, gemini_lease_token=NULL, gemini_error=?, updated_at=? WHERE id=? AND gemini_lease_token=?`)
        .bind(safeError(e), iso(), taskId, leaseToken).run();
      message.retry({ delaySeconds: 30 });
    } else {
      await env.DB.prepare(`UPDATE tasks SET gemini_status='failed', gemini_lease_until=NULL, gemini_lease_token=NULL, gemini_error=?, updated_at=? WHERE id=? AND gemini_lease_token=?`)
        .bind(safeError(e), iso(), taskId, leaseToken).run();
      message.ack();
    }
  }
}

export default {
  async fetch(request, env) { try { return await fetchHandler(request, env); } catch (e) { return response({error:safeError(e)},e.status||500); } },
  async queue(batch, env) { for (const message of batch.messages) await consumeGemini(message, env); }
};
