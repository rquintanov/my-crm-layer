// Comprobación SOLO LECTURA de la configuración para la API V2 de Clientify.
// No crea ni modifica nada en la cuenta.
//
// Uso:  node --env-file=.env scripts/check-clientify-v2.mjs
//
// Variables que lee: CLIENTIFY_TOKEN, CLIENTIFY_BASE_URL (opcional),
// CLIENTIFY_AGENT_EMAILS, CLIENTIFY_DEAL_STAGE_ID o
// CLIENTIFY_DEAL_PIPELINE_ID + CLIENTIFY_DEAL_STAGE_NAME,
// CLIENTIFY_CF_*_NAME
import axios from "axios";

const base = (() => {
  const b = (process.env.CLIENTIFY_BASE_URL || "").trim().replace(/\/$/, "");
  return !b || /\/v1$/.test(b) || /api\.clientify\.(net|com)/.test(b) ? "https://api-plus.clientify.com/v2" : b;
})();
const token = (process.env.CLIENTIFY_TOKEN || "").replace(/[\r\n'"]/g, "").trim();
const http = axios.create({
  baseURL: base,
  headers: { Authorization: `Token ${token}`, Accept: "application/json" },
  timeout: 25000,
  validateStatus: () => true
});

let problems = 0;
const ok   = (m) => console.log(`  OK   ${m}`);
const bad  = (m) => { problems++; console.log(`  FAIL ${m}`); };
const info = (m) => console.log(`       ${m}`);

console.log(`Base: ${base}\n`);

/* 1. Autenticación y add-on de API */
console.log("1) API key");
if (!token) { bad("CLIENTIFY_TOKEN vacío"); process.exit(1); }
const auth = await http.get("/users/?page_size=1&fields=id");
if (auth.status === 200) ok("La key funciona con la API V2");
else if (auth.status === 401) { bad("401: key inválida (¿es la key antigua de la API 1?)"); process.exit(1); }
else if (auth.status === 403) { bad("403: la cuenta no tiene el add-on de API contratado o falta permiso"); process.exit(1); }
else { bad(`Respuesta inesperada ${auth.status}: ${JSON.stringify(auth.data)}`); process.exit(1); }

/* 2. Comerciales para el reparto */
console.log("\n2) Comerciales (CLIENTIFY_AGENT_EMAILS)");
const emails = (process.env.CLIENTIFY_AGENT_EMAILS || "").split(",").map(s => s.trim()).filter(Boolean);
if (!emails.length) bad("CLIENTIFY_AGENT_EMAILS vacío → no se asignará comercial");
for (const email of emails) {
  const r = await http.get(`/users/?search=${encodeURIComponent(email)}&fields=id,email,username,full_name,is_active`);
  const u = (r.data?.results || []).find(x => String(x.email || "").toLowerCase() === email.toLowerCase());
  if (u) ok(`${email} → id ${u.id} (${u.full_name || u.username})${u.is_active === false ? "  ¡INACTIVO!" : ""}`);
  else bad(`${email} no existe como usuario en esta cuenta`);
}

/* 3. Embudo y etapa del deal */
console.log("\n3) Embudo / etapa del deal");
if (process.env.CLIENTIFY_DEAL_PIPELINE_ID && process.env.CLIENTIFY_DEAL_STAGE_NAME) {
  ok(`Configurado a mano: embudo ${process.env.CLIENTIFY_DEAL_PIPELINE_ID}, etapa "${process.env.CLIENTIFY_DEAL_STAGE_NAME}"`);
} else if (process.env.CLIENTIFY_DEAL_STAGE_ID) {
  const stageId = String(process.env.CLIENTIFY_DEAL_STAGE_ID).match(/(\d+)\/?\s*$/)?.[1];
  const r = stageId ? await http.get(`/deals/pipelines/stages/${stageId}/`) : { status: 0, data: "no contiene un id numérico" };
  if (r.status === 200) ok(`Etapa ${r.data.id} "${r.data.name}" del embudo ${r.data.pipeline_id} "${r.data.pipeline_desc}"`);
  else bad(`CLIENTIFY_DEAL_STAGE_ID=${process.env.CLIENTIFY_DEAL_STAGE_ID} → ${r.status} ${JSON.stringify(r.data)}`);
} else {
  bad("Sin etapa configurada → no se crearán deals");
}
const pipes = await http.get("/deals/pipelines/?page_size=100");
if (pipes.status === 200) {
  info("Embudos disponibles:");
  for (const p of pipes.data.results || []) {
    info(`  [${p.id}] ${p.name}: ` + (p.stages || []).map(s => `${s.id}="${s.name}"`).join(", "));
  }
}

/* 4. Campos personalizados */
console.log("\n4) Campos personalizados (CLIENTIFY_CF_*_NAME)");
const cf = await http.get("/custom-fields/?page_size=250");
const names = new Set((cf.data?.results || []).map(f => f.name));
for (const key of ["DESTINO", "FECHA", "ADULTOS", "NINOS", "URGENCIA"]) {
  const v = process.env[`CLIENTIFY_CF_${key}_NAME`];
  if (!v) info(`CLIENTIFY_CF_${key}_NAME sin definir (opcional; el dato ya va en la nota)`);
  else if (names.has(v)) ok(`CLIENTIFY_CF_${key}_NAME="${v}" existe`);
  else bad(`CLIENTIFY_CF_${key}_NAME="${v}" no existe en la cuenta`);
}
if (cf.status === 200) {
  info("Campos disponibles: " + (cf.data.results || []).map(f => `"${f.name}"`).join(", "));
}

console.log(problems ? `\n${problems} problema(s) a revisar.` : "\nTodo listo para la API V2.");
process.exit(problems ? 1 : 0);
