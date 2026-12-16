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


/* ───────────── Datos del lead ───────────── */

/* Emails de relleno que Karla inventa cuando el cliente no da email
 * (no_email@kruceros.com, no-email@..., sinemail@...). No se guardan ni se usan
 * para buscar: con la API 1 un email así fusionó decenas de clientes en un solo contacto. */
function isPlaceholderEmail(email) {
  const e = String(email || "").trim().toLowerCase();
  if (!e || !e.includes("@")) return true;
  const [local, domain] = e.split("@");
  if (domain === "kruceros.com") return true; // ningún cliente tiene email de Kruceros
  return /^(no|sin|none|null|test|ninguno|noemail|sinemail)([-_.]?(e?-?mail|correo))?$/.test(local);
}
const realEmail = (email) => (isPlaceholderEmail(email) ? null : String(email).trim());

/* Teléfonos de relleno (600000000, 666666666, 123456789...): varios clientes reales
 * del CRM los tienen, así que no sirven para identificar a nadie */
function isPlaceholderPhone(key) {
  return /^(\d)\1{8}$/.test(key)          // 666666666
    || /^\d0{8}$/.test(key)               // 600000000
    || /^\d{2}0{7}$/.test(key)            // 610000000
    || ["123456789", "987654321", "012345678"].includes(key);
}

/* Clave de teléfono: últimos 9 dígitos (es como compara Clientify). null si no sirve para buscar */
function phoneKey(phone) {
  const d = String(phone || "").replace(/\D/g, "");
  if (d.length < 9) return null;
  const key = d.slice(-9);
  return isPlaceholderPhone(key) ? null : key;
}

/* Fecha prevista de cierre: solo si es válida y futura (si no, el deal nace "Vencido") */
function futureIsoDate(v) {
  const s = isoDateOrUndefined(v);
  if (!s) return undefined;
  return s >= new Date().toISOString().slice(0, 10) ? s : undefined;
}

/* ───────────── Búsqueda de contacto existente ─────────────
 * La API 1 de Clientify fusionaba sola los contactos con el mismo email/teléfono al crearlos.
 * La API 2 no, así que lo hacemos aquí: primero por teléfono y, si no, por email real. */
const CONTACT_FIELDS = "id,created,first_name,last_name,owner_id,owner_name,emails,phones";
// Un contacto con muchos teléfonos es una fusión errónea (p. ej. el de "no_email"): no se reutiliza
const MAX_PHONES_TRUSTED = Number(process.env.DEDUP_MAX_PHONES || 3);

const contactHasPhone = (c, key) => (c.phones || []).some(p => phoneKey(p.phone) === key);
const contactHasEmail = (c, email) =>
  (c.emails || []).some(e => String(e.email || "").toLowerCase() === String(email).toLowerCase());

async function findExistingContact({ phone, email }) {
  const key = phoneKey(phone);
  const mail = realEmail(email);
  const ignored = [];

  const pick = (list, matches, by) => {
    // Ordenados por creación ascendente: nos quedamos con el más antiguo que sea fiable
    for (const c of list.filter(matches)) {
      if ((c.phones || []).length > MAX_PHONES_TRUSTED) { ignored.push(c.id); continue; }
      return { contact: c, matchedBy: by, ignored };
    }
    return null;
  };

  if (key) {
    const r = await api("get", `/contacts/?phone=${key}&order_by=created&page_size=50&fields=${CONTACT_FIELDS}`);
    const found = pick(r?.results || [], c => contactHasPhone(c, key), "phone");
    if (found) return found;
  }
  if (mail) {
    const r = await api("get", `/contacts/?query=${encodeURIComponent(mail)}&order_by=created&page_size=50&fields=${CONTACT_FIELDS}`);
    const found = pick(r?.results || [], c => contactHasEmail(c, mail), "email");
    if (found) return found;
  }
  return { contact: null, matchedBy: null, ignored };
}

/* ───────────── API helpers ───────────── */
async function createContact({ first_name, last_name, email, phone, source }, trace) {
  // POST /v2/contacts/ solo admite datos básicos; email y teléfono van como sub-recursos
  const contact = await api("post", "/contacts/", {
    first_name,
    last_name,
    contact_source: source || "AI Agent"
  });
  await addContactDetails(contact, { email, phone }, trace);
  return contact;
}

/* Añade email/teléfono si el contacto aún no los tiene */
async function addContactDetails(contact, { email, phone }, trace) {
  const id = contact.id;
  const mail = realEmail(email);
  const key = phoneKey(phone);
  if (mail && !contactHasEmail(contact, mail)) {
    await soft("contact.email", () => api("post", `/contacts/${id}/emails/`, { email: mail, type: 4 /* Main */ }), trace);
  }
  if (phone && !(key && contactHasPhone(contact, key))) {
    await soft("contact.phone", () => api("post", `/contacts/${id}/phones/`, { phone: String(phone), type: 2 /* Mobile */ }), trace);
  }
}

async function addTags(contactId, tags, trace) {
  for (const name of normalizeTags(tags)) {
    await soft(`contact.tag:${name}`, () => api("post", `/contacts/${contactId}/tags/`, { name }), trace);
  }
}

async function addNote(contactId, title, text, trace) {
  if (!text) return;
  return soft("contact.note", () =>
    api("post", `/contacts/${contactId}/note/`, { name: title, comment: text }), trace);
}

/* Crea o actualiza los campos personalizados (en un contacto existente pueden estar ya) */
async function upsertCustomFields(contactId, map, isExisting, trace) {
  const entries = Object.entries(map)
    .map(([k, v]) => ({ field: CF_NAMES[k], value: v }))
    .filter(e => e.field && e.value !== undefined && e.value !== null && e.value !== "");
  if (!entries.length) return;

  let current = new Map();
  if (isExisting) {
    const r = await soft("contact.customfields.read", () =>
      api("get", `/contacts/${contactId}/customfields/?page_size=250`), trace);
    current = new Map((r?.results || []).map(v => [v.field, v.id]));
  }
  for (const { field, value } of entries) {
    const existingId = current.get(field);
    await soft(`contact.customfield:${field}`, () => existingId
      ? api("patch", `/contacts/${contactId}/customfields/${existingId}/`, { value: String(value) })
      : api("post", `/contacts/${contactId}/customfields/`, { field, value: String(value) }), trace);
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

/* Deal abierto (status 1) del contacto en el embudo de Karla, el más reciente */
async function findOpenDeal(contactId, pipelineId) {
  const r = await api("get", `/contacts/${contactId}/deals/?page_size=100&fields=id,created,status,pipeline_id,owner_id,owner,owner_name`);
  return (r?.results || [])
    .filter(d => Number(d.status) === 1 && Number(d.pipeline_id) === Number(pipelineId))
    .sort((a, b) => String(b.created).localeCompare(String(a.created)))[0] || null;
}

async function createDeal({ contactId, name, amount = 0, stage, fecha }) {
  const body = {
    name,
    amount: (Number(amount) || 0).toFixed(2), // V2: decimal como string
    contact_id: Number(contactId),
    pipeline_id: stage.pipeline_id,
    pipeline_stage_desc: stage.stage_name
  };
  const expected = futureIsoDate(fecha);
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

/* email → id de los usuarios activos de la cuenta (una sola llamada, cacheada 10 min) */
let usersCache = null, usersCacheAt = 0;
async function getActiveUsersByEmail() {
  if (usersCache && Date.now() - usersCacheAt < 10 * 60 * 1000) return usersCache;
  const map = new Map();
  let path = "/users/?is_active=true&page_size=250&fields=id,email";
  for (let i = 0; path && i < 10; i++) {
    const r = await api("get", path);
    for (const u of r?.results || []) if (u.email) map.set(String(u.email).toLowerCase(), String(u.id));
    path = r?.next ? r.next.replace(/^https?:\/\/[^/]+\/v2/, "") : null;
  }
  usersCache = map; usersCacheAt = Date.now();
  return map;
}

/* Comerciales del reparto que existen y están activos en Clientify: [{email, id}] */
async function getAgents(trace) {
  const emails = getAgentEmails();
  if (!emails.length) return { agents: [], missing: [] };
  const users = await soft("users.read", () => getActiveUsersByEmail(), trace) || new Map();
  const agents = [], missing = [];
  for (const email of emails) {
    const id = users.get(email.toLowerCase());
    if (id) agents.push({ email, id }); else missing.push(email);
  }
  if (missing.length) console.warn("Comerciales del reparto que no existen o no están activos:", missing.join(", "));
  return { agents, missing };
}

function pickAgentByHash(contactId, agents) {
  if (!agents.length) return null;
  const n = Number(String(contactId).replace(/[^\d]/g, "")) || 0;
  return agents[n % agents.length];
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
    const {
      name, last_name, email, phone, summary, source, tags,
      destino_crucero, fecha_crucero, adultos, ninos, urgencia_compra
    } = payload;
    const { first_name, last_name: ln } = splitName(name, last_name);

    /* ─── ¿Ya existe este cliente? ─── */
    // Si la búsqueda falla, se crea el contacto igualmente: nunca se pierde un lead
    const lookup = await soft("contact.lookup", () => findExistingContact({ phone, email }), trace)
      || { contact: null, matchedBy: null, ignored: [] };
    const isExisting = !!lookup.contact;

    let contact;
    if (isExisting) {
      contact = lookup.contact;
      await addContactDetails(contact, { email, phone }, trace);
    } else {
      contact = await createContact({ first_name, last_name: ln, email, phone, source }, trace);
    }
    await addTags(contact.id, tags, trace);

    // El resumen va en la nota (POST /v2/contacts/ no admite "summary")
    const nombreLlamada = [first_name, ln].filter(Boolean).join(" ");
    const nota =
      (isExisting ? `Nueva llamada de un cliente que ya existía en el CRM.\n- Nombre indicado en la llamada: ${nombreLlamada}\n` : "") +
      `Datos del lead:\n` +
      (destino_crucero ? `- Destino crucero: ${destino_crucero}\n` : "") +
      (fecha_crucero   ? `- Fecha crucero: ${fecha_crucero}\n`   : "") +
      (normalizeInt(adultos) ? `- Adultos: ${normalizeInt(adultos)}\n` : "") +
      (normalizeInt(ninos)   ? `- Niños: ${normalizeInt(ninos)}\n`     : "") +
      (urgencia_compra ? `- Urgencia de compra: ${urgencia_compra}\n` : "") +
      (summary ? `- Resumen: ${summary}\n` : "");

    await addNote(contact.id, isExisting ? "Datos del Agente (nueva llamada)" : "Datos del Agente", nota, trace);
    await upsertCustomFields(contact.id, {
      destino  : destino_crucero,
      fecha    : cleanDate(fecha_crucero),
      adultos  : normalizeInt(adultos),
      ninos    : normalizeInt(ninos),
      urgencia : urgencia_compra
    }, isExisting, trace);

    /* ─── Reparto ─── */
    // Cliente que ya existía: se queda con su comercial si sigue en el reparto.
    // Si no (baja, o no tenía), se elige por hash entre los comerciales activos.
    const { agents, missing: missingAgents } = await getAgents(trace);
    const existingOwnerId = isExisting && contact.owner_id != null ? String(contact.owner_id) : null;
    const keptAgent = existingOwnerId ? agents.find(a => a.id === existingOwnerId) : null;
    const chosen = keptAgent || pickAgentByHash(contact.id, agents);
    const chosenOwnerId = chosen?.id || null;
    const chosenOwnerEmail = chosen?.email || null;
    const ownerKept = !!keptAgent;

    /* ─── Owner del CONTACTO ─── */
    let contactOwnerAfter = ownerOf(contact);
    if (chosenOwnerId && !ownerKept) {
      // Responde con un texto ("Owner changed to: ..."), así que se verifica leyendo el contacto.
      // En V2 los GET de detalle exigen ?fields=
      const changed = await soft("contact.owner", () =>
        api("put", `/contacts/${contact.id}/owner/`, { owner: chosenOwnerId }), trace);
      if (changed !== null) {
        const read = await soft("contact.owner.verify", () =>
          api("get", `/contacts/${contact.id}/?fields=id,owner,owner_id,owner_name`), trace);
        if (read) contactOwnerAfter = ownerOf(read);
      }
    }

    /* ─── DEAL: reutilizar el abierto o crear uno nuevo ─── */
    let deal = null, dealOwnerAfter = null, dealReused = false;
    const stage = await resolveDealStage();

    if (stage) {
      const openDeal = isExisting
        ? await soft("deal.lookup", () => findOpenDeal(contact.id, stage.pipeline_id), trace)
        : null;

      if (openDeal) {
        // El cliente ya tiene una oportunidad abierta: se le añade la nota en vez de duplicarla
        deal = openDeal; dealReused = true;
        await soft("deal.note", () =>
          api("post", `/deals/${deal.id}/note/`, { name: "Nueva llamada a Karla", comment: nota }), trace);
      } else {
        const amount = process.env.DEFAULT_DEAL_AMOUNT ? Number(process.env.DEFAULT_DEAL_AMOUNT) : 0;
        const dealName = `Crucero: ${destino_crucero || "Destino"} · ${cleanDate(fecha_crucero) || "Fecha"}`;
        deal = await createDeal({ contactId: contact.id, name: dealName, amount, stage, fecha: fecha_crucero });
      }
      dealOwnerAfter = ownerOf(deal);

      // Si no hereda el owner, se fuerza. Ojo: en deals, un owner que no resuelve NO da error (se ignora)
      if (chosenOwnerId && dealOwnerAfter.id !== chosenOwnerId) {
        const patched = await soft("deal.owner", () =>
          api("patch", `/deals/${deal.id}/`, { owner: chosenOwnerId }), trace);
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
      contactReused: isExisting,
      matchedBy: lookup.matchedBy,
      ignoredMergedContacts: lookup.ignored,
      dealId: deal?.id || null,
      dealReused,
      contactOwnerId: contactOwnerAfter?.id || null,
      contactOwnerName: contactOwnerAfter?.name || null,
      dealOwnerId: dealOwnerAfter?.id || null,
      dealOwnerName: dealOwnerAfter?.name || null,
      chosenOwnerEmail,
      chosenOwnerId,
      ownerKept,
      missingAgents,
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
