/****************************************************************
* ElevenLabs → Clientify (API V2)
* - Crea SIEMPRE un contacto nuevo (email, teléfono y tags como
*   sub-recursos), añade nota y campos personalizados
* - Reparte por hash y asigna OWNER al CONTACTO
* - Crea el DEAL en el embudo/etapa configurados y le fuerza el OWNER
* - Devuelve owners efectivos + trazas
* - Reintentos automáticos (timeouts, 5xx y 429 con Retry-After)
*
* Docs API V2: https://api-plus.clientify.com/api/docs/v2/overview/
****************************************************************/
import axios from "axios";

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

/* ───────────── Helpers de entrada ───────────── */
function isDryRun(req) {
  return (
    process.env.DRY_RUN === "true" ||
    req.query?.dryRun === "1" ||
    req.headers["x-dry-run"] === "true"
  );
}

function wrapIfFlat(raw) {
  if (!raw || typeof raw !== "object") return raw;
  if (raw.payload && raw.type && raw.intent) return raw;
  if (raw.name || raw.email || raw.phone || raw.last_name) {
    const {
      name, last_name, email, phone,
      summary, source, tags,
      destino_crucero, fecha_crucero, adultos, ninos, urgencia_compra,
      intent, type, ...rest
    } = raw;
    return {
      type  : type   || "intent_detected",
      intent: intent || "create_lead",
      payload: {
        name, last_name, email, phone, summary, source, tags,
        destino_crucero, fecha_crucero, adultos, ninos, urgencia_compra
      },
      ...rest
    };
  }
  return raw;
}

function splitName(full = "", last = "") {
  if (last) return { first_name: String(full).trim(), last_name: String(last).trim() };
  const parts = String(full).trim().split(/\s+/);
  return parts.length > 1
    ? { first_name: parts[0], last_name: parts.slice(1).join(" ") }
    : { first_name: parts[0] || "", last_name: "" };
}

const normalizeInt = (v) => (v === undefined || v === null || v === "" ? undefined :
  (n => Number.isFinite(n) ? n : undefined)(Number(String(v).replace(/[^\d.-]/g, ""))));

const cleanDate = (v) => v ? String(v).trim() : undefined;

/* La API V2 solo acepta fechas YYYY-MM-DD (o ISO 8601) y responde 400 si no */
const isoDateOrUndefined = (v) => {
  const s = cleanDate(v);
  return s && /^\d{4}-\d{2}-\d{2}/.test(s) ? s.slice(0, 10) : undefined;
};

function normalizeTags(tags) {
  if (Array.isArray(tags)) return tags.map(t => String(t).trim()).filter(Boolean);
  if (typeof tags === "string") return tags.split(",").map(t => t.trim()).filter(Boolean);
  return [];
}

/* ───────────── Config Clientify V2 ───────────── */
const V2_DEFAULT_BASE = "https://api-plus.clientify.com/v2";

function resolveBaseUrl() {
  const fromEnv = (process.env.CLIENTIFY_BASE_URL || "").trim().replace(/\/$/, "");
  // Si en Vercel sigue configurada la URL de la API 1, la ignoramos: las rutas /v2/ no existen allí
  if (!fromEnv || /\/v1$/.test(fromEnv) || /api\.clientify\.(net|com)/.test(fromEnv)) {
    if (fromEnv) console.warn(`CLIENTIFY_BASE_URL apunta a la API 1 (${fromEnv}); se usa ${V2_DEFAULT_BASE}`);
    return V2_DEFAULT_BASE;
  }
  return fromEnv;
}

const CLIENTIFY_BASE = resolveBaseUrl();
const TOKEN = (process.env.CLIENTIFY_TOKEN || "").replace(/[\r\n'"]/g, "").trim();

const clientify = axios.create({
  baseURL: CLIENTIFY_BASE,
  headers: {
    Authorization: `Token ${TOKEN}`, // V2: prefijo "Token" (con "Bearer" responde 401)
    Accept: "application/json",
    "Content-Type": "application/json"
  },
  timeout: 25000,
  validateStatus: () => true
});

/**
 * Llamada a Clientify con reintentos en timeouts, 5xx y 429.
 * Devuelve el body si 2xx; si no, lanza un error con `response`.
 * Límite V2: 100 peticiones/minuto por cuenta.
 */
async function api(method, path, data, { retries = 3 } = {}) {
  for (let attempt = 1; ; attempt++) {
    let r;
    try {
      r = await clientify.request({ method, url: path, data });
    } catch (e) {
      if (attempt >= retries) throw e;
      await sleep(1000 * attempt);
      continue;
    }
    if (r.status >= 200 && r.status < 300) return r.data;

    const retryable = r.status === 429 || r.status >= 500;
    if (retryable && attempt < retries) {
      const retryAfter = Number(r.headers?.["retry-after"]);
      const wait = Number.isFinite(retryAfter) && retryAfter > 0 ? Math.min(retryAfter * 1000, 10000) : 1000 * attempt;
      await sleep(wait);
      continue;
    }
    throw Object.assign(
      new Error(`${method.toUpperCase()} ${path} → ${r.status} ${JSON.stringify(r.data)}`),
      { response: r }
    );
  }
}

/* Ejecuta una llamada no crítica: si falla, se registra pero no aborta el lead */
async function soft(label, fn, trace) {
  try {
    const out = await fn();
    trace.push({ step: label, ok: true });
    return out;
  } catch (e) {
    const status = e.response?.status || null;
    const details = e.response?.data || e.message;
    console.warn(`[${label}] falló`, status, details);
    trace.push({ step: label, ok: false, status, details });
    return null;
  }
}

/* ───────────── Campos personalizados (opcionales) ─────────────
 * En la API V2 los valores se escriben por NOMBRE del campo, no por id.
 * Nombres disponibles: GET /v2/custom-fields/  (ver scripts/check-clientify-v2.mjs)
 */
const CF_NAMES = {
  destino : process.env.CLIENTIFY_CF_DESTINO_NAME  || "",
  fecha   : process.env.CLIENTIFY_CF_FECHA_NAME    || "",
  adultos : process.env.CLIENTIFY_CF_ADULTOS_NAME  || "",
  ninos   : process.env.CLIENTIFY_CF_NINOS_NAME    || "",
  urgencia: process.env.CLIENTIFY_CF_URGENCIA_NAME || ""
};

/* ───────────── API helpers ───────────── */
async function createContact({ first_name, last_name, email, phone, source, tags }, trace) {
  // POST /v2/contacts/ solo admite datos básicos; email, teléfono y tags van como sub-recursos
  const contact = await api("post", "/contacts/", {
    first_name,
    last_name,
    contact_source: source || "AI Agent"
  });
  const id = contact.id;

  if (email) await soft("contact.email", () => api("post", `/contacts/${id}/emails/`, { email, type: 4 /* Main */ }), trace);
  if (phone) await soft("contact.phone", () => api("post", `/contacts/${id}/phones/`, { phone: String(phone), type: 2 /* Mobile */ }), trace);
  for (const name of normalizeTags(tags)) {
    await soft(`contact.tag:${name}`, () => api("post", `/contacts/${id}/tags/`, { name }), trace);
  }
  return contact;
}

async function addNote(contactId, text, trace) {
  if (!text) return;
  return soft("contact.note", () =>
    api("post", `/contacts/${contactId}/note/`, { name: "Datos del Agente", comment: text }), trace);
}

async function updateCustomFields(contactId, map, trace) {
  const entries = Object.entries(map)
    .map(([k, v]) => ({ field: CF_NAMES[k], value: v }))
    .filter(e => e.field && e.value !== undefined && e.value !== null && e.value !== "");
  for (const { field, value } of entries) {
    await soft(`contact.customfield:${field}`, () =>
      api("post", `/contacts/${contactId}/customfields/`, { field, value: String(value) }), trace);
  }
}

/* Embudo y etapa del deal.
 * Opción A: CLIENTIFY_DEAL_PIPELINE_ID + CLIENTIFY_DEAL_STAGE_NAME
 * Opción B: CLIENTIFY_DEAL_STAGE_ID (el mismo id de siempre) → se consulta su embudo y nombre */
let stageCache = null;
async function resolveDealStage() {
  if (stageCache) return stageCache;
  const pipelineId = process.env.CLIENTIFY_DEAL_PIPELINE_ID;
  const stageName  = process.env.CLIENTIFY_DEAL_STAGE_NAME;
  if (pipelineId && stageName) {
    stageCache = { pipeline_id: Number(pipelineId), stage_name: stageName };
    return stageCache;
  }
  // Acepta el id o la URL de la API 1 (".../deals/pipelines/stages/376924/")
  const stageId = String(process.env.CLIENTIFY_DEAL_STAGE_ID || "").match(/(\d+)\/?\s*$/)?.[1];
  if (!stageId) return null;
  const stage = await api("get", `/deals/pipelines/stages/${stageId}/`);
  stageCache = { pipeline_id: Number(stage.pipeline_id), stage_name: stage.name };
  return stageCache;
}

async function createDeal({ contactId, name, amount = 0, stage, fecha }) {
  const body = {
    name,
    amount: (Number(amount) || 0).toFixed(2), // V2: decimal como string
    contact_id: Number(contactId),
    pipeline_id: stage.pipeline_id,
    pipeline_stage_desc: stage.stage_name
  };
  const expected = isoDateOrUndefined(fecha);
  if (expected) body.expected_closed_date = expected;
  return api("post", "/deals/", body);
}

/* Owners: V2 devuelve owner (username), owner_id y owner_name; no el email */
const ownerOf = (obj) => ({
  id   : obj?.owner_id != null ? String(obj.owner_id) : null,
  username: obj?.owner || null,
  name : obj?.owner_name || null
});

/* ───────────── Reparto ───────────── */
function getAgentEmails() {
  const raw = (process.env.CLIENTIFY_AGENT_EMAILS || "").trim();
  return raw ? raw.split(",").map(s => s.trim()).filter(Boolean) : [];
}

function pickEmailByHash(contactId, emails) {
  if (!emails.length) return null;
  const n = Number(String(contactId).replace(/[^\d]/g, "")) || 0;
  return emails[n % emails.length];
}

/* email → id de usuario de Clientify (cacheado). Si no se encuentra, null. */
const userIdCache = new Map();
async function resolveUserIdByEmail(email) {
  if (userIdCache.has(email)) return userIdCache.get(email);
  const data = await api("get", `/users/?search=${encodeURIComponent(email)}&fields=id,email,username`);
  const match = (data?.results || []).find(u => String(u.email || "").toLowerCase() === email.toLowerCase());
  const id = match ? String(match.id) : null;
  userIdCache.set(email, id);
  return id;
}

/* ───────────── Validaciones ───────────── */
function validateEnvelope(b) {
  if (!b || typeof b !== "object")            return "Body vacío o no es JSON";
  if (b.type !== "intent_detected")           return "type debe ser 'intent_detected'";
  if (!b.intent)                              return "Falta 'intent'";
  if (!b.payload || typeof b.payload !== "object") return "Falta 'payload'";
  return null;
}

function validateLeadPayload(p) {
  if (!p?.name && !p?.first_name) return "Falta 'name' o 'first_name'";
  if (!p.email && !p.phone)       return "Debes enviar 'email' o 'phone'";
  return null;
}

/* ───────────── Handler ───────────── */
export default async function handler(req, res) {
  try {
    if (req.method !== "POST") return res.status(405).json({ error: "Use POST" });
    if (!TOKEN) return res.status(500).json({ error: "CLIENTIFY_TOKEN no definido" });

    // Firma simple (opcional)
    if (process.env.ELEVENLABS_SECRET &&
        req.headers["x-elevenlabs-secret"] !== process.env.ELEVENLABS_SECRET) {
      return res.status(401).json({ error: "Invalid signature" });
    }

    const envelope = wrapIfFlat(req.body);
    if (isDryRun(req)) return res.status(200).json({ ok: true, mode: "dry-run", received: envelope });

    const envErr = validateEnvelope(envelope);
    if (envErr) return res.status(400).json({ error: envErr });

    const { intent, payload } = envelope;
    if (intent !== "create_lead") return res.status(200).json({ ok: true, message: `Intent '${intent}' no implementado` });

    const pErr = validateLeadPayload(payload);
    if (pErr) return res.status(400).json({ error: pErr });

    const trace = [];

    /* ─── Crear contacto ─── */
    const {
      name, last_name, email, phone, summary, source, tags,
      destino_crucero, fecha_crucero, adultos, ninos, urgencia_compra
    } = payload;

    const { first_name, last_name: ln } = splitName(name, last_name);
    const contact = await createContact({ first_name, last_name: ln, email, phone, source, tags }, trace);

    // El resumen va en la nota (POST /v2/contacts/ no admite "summary")
    const nota =
      `Datos del lead:\n` +
      (destino_crucero ? `- Destino crucero: ${destino_crucero}\n` : "") +
      (fecha_crucero   ? `- Fecha crucero: ${fecha_crucero}\n`   : "") +
      (normalizeInt(adultos) ? `- Adultos: ${normalizeInt(adultos)}\n` : "") +
      (normalizeInt(ninos)   ? `- Niños: ${normalizeInt(ninos)}\n`     : "") +
      (urgencia_compra ? `- Urgencia de compra: ${urgencia_compra}\n` : "") +
      (summary ? `- Resumen: ${summary}\n` : "");

    await addNote(contact.id, nota, trace);
    await updateCustomFields(contact.id, {
      destino  : destino_crucero,
      fecha    : cleanDate(fecha_crucero),
      adultos  : normalizeInt(adultos),
      ninos    : normalizeInt(ninos),
      urgencia : urgencia_compra
    }, trace);

    /* ─── Reparto ─── */
    // Se elige por hash; si ese email no existe en Clientify (baja, errata) se pasa al siguiente
    const emails = getAgentEmails();
    const intendedOwnerEmail = pickEmailByHash(contact.id, emails);
    let chosenOwnerEmail = null, chosenOwnerId = null;
    const skippedOwnerEmails = [];
    if (intendedOwnerEmail) {
      const start = emails.indexOf(intendedOwnerEmail);
      for (let i = 0; i < emails.length && !chosenOwnerId; i++) {
        const candidate = emails[(start + i) % emails.length];
        const id = await soft(`owner.resolve:${candidate}`, () => resolveUserIdByEmail(candidate), trace);
        if (id) { chosenOwnerEmail = candidate; chosenOwnerId = id; }
        else {
          skippedOwnerEmails.push(candidate);
          console.warn(`No existe usuario de Clientify con email ${candidate}; se prueba el siguiente`);
        }
      }
    }
    const ownerValue = chosenOwnerId; // V2 acepta id, email o username; usamos el id ya verificado

    /* ─── Asignar owner al CONTACTO ─── */
    let contactOwnerAfter = ownerOf(contact);
    if (ownerValue) {
      // Responde con un texto ("Owner changed to: ..."), así que se verifica leyendo el contacto.
      // En V2 los GET de detalle exigen ?fields=
      const changed = await soft("contact.owner", () =>
        api("put", `/contacts/${contact.id}/owner/`, { owner: String(ownerValue) }), trace);
      if (changed !== null) {
        const read = await soft("contact.owner.verify", () =>
          api("get", `/contacts/${contact.id}/?fields=id,owner,owner_id,owner_name`), trace);
        if (read) contactOwnerAfter = ownerOf(read);
      }
    }

    /* ─── Crear DEAL ─── */
    let deal = null, dealOwnerAfter = null;
    const stage = await resolveDealStage();

    if (stage) {
      const amount = process.env.DEFAULT_DEAL_AMOUNT ? Number(process.env.DEFAULT_DEAL_AMOUNT) : 0;
      const dealName = `Crucero: ${destino_crucero || "Destino"} · ${cleanDate(fecha_crucero) || "Fecha"}`;
      deal = await createDeal({ contactId: contact.id, name: dealName, amount, stage, fecha: fecha_crucero });
      dealOwnerAfter = ownerOf(deal);

      // Si no hereda el owner, se fuerza. Ojo: en deals, un owner que no resuelve NO da error (se ignora)
      const alreadyOk = chosenOwnerId ? dealOwnerAfter.id === chosenOwnerId : false;
      if (ownerValue && !alreadyOk) {
        const patched = await soft("deal.owner", () =>
          api("patch", `/deals/${deal.id}/`, { owner: String(ownerValue) }), trace);
        if (patched) dealOwnerAfter = ownerOf(patched);
      }
    } else {
      console.warn("Ni CLIENTIFY_DEAL_STAGE_ID ni CLIENTIFY_DEAL_PIPELINE_ID+CLIENTIFY_DEAL_STAGE_NAME definidos → no se crea deal");
    }

    /* ─── Respuesta ─── */
    return res.status(200).json({
      ok: true,
      base: CLIENTIFY_BASE,
      contactId: contact.id,
      dealId: deal?.id || null,
      contactOwnerId: contactOwnerAfter?.id || null,
      contactOwnerUsername: contactOwnerAfter?.username || null,
      contactOwnerName: contactOwnerAfter?.name || null,
      dealOwnerId: dealOwnerAfter?.id || null,
      dealOwnerUsername: dealOwnerAfter?.username || null,
      dealOwnerName: dealOwnerAfter?.name || null,
      intendedOwnerEmail,
      chosenOwnerEmail,
      chosenOwnerId,
      skippedOwnerEmails,
      ownerMatches: {
        contact: chosenOwnerId ? contactOwnerAfter?.id === chosenOwnerId : null,
        deal   : chosenOwnerId && deal ? dealOwnerAfter?.id === chosenOwnerId : null
      },
      stage,
      debug: { trace }
    });

  } catch (e) {
    console.error("ERROR", e.response?.status, e.response?.config?.url, e.response?.data || e.message);
    return res.status(500).json({
      error: "Clientify integration failed",
      status: e.response?.status,
      url   : e.response?.config?.url,
      details: e.response?.data || e.message
    });
  }
}
