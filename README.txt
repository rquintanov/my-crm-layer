ElevenLabs (agente Karla) -> Clientify  |  API V2
==================================================

Endpoint: POST /api/elevenlabs-webhook  (Vercel)
Si el cliente ya existe (mismo teléfono o mismo email real) reutiliza su contacto,
su comercial y su oportunidad abierta; si no, crea contacto + nota + campos,
asigna comercial y crea deal. Los emails de relleno (no_email@kruceros.com...) se ignoran.
Docs API V2: https://api-plus.clientify.com/api/docs/v2/overview/

Variables de entorno (Vercel)
-----------------------------
CLIENTIFY_TOKEN             API key V2 (Clientify > Ajustes > API, requiere add-on de API)
CLIENTIFY_BASE_URL          Opcional. Por defecto https://api-plus.clientify.com/v2
                            (si sigue apuntando a la API 1 se ignora)
CLIENTIFY_AGENT_EMAILS      Emails de los comerciales para el reparto, separados por comas
CLIENTIFY_DEAL_STAGE_ID     Id de la etapa donde se crean los deals (se resuelve su embudo y nombre)
  o bien
CLIENTIFY_DEAL_PIPELINE_ID + CLIENTIFY_DEAL_STAGE_NAME
DEFAULT_DEAL_AMOUNT         Importe por defecto del deal (opcional)
CLIENTIFY_CF_DESTINO_NAME, CLIENTIFY_CF_FECHA_NAME, CLIENTIFY_CF_ADULTOS_NAME,
CLIENTIFY_CF_NINOS_NAME, CLIENTIFY_CF_URGENCIA_NAME
                            Opcionales. NOMBRE del campo personalizado (en V2 ya no se usa el id)
ELEVENLABS_SECRET           Opcional. Se compara con la cabecera x-elevenlabs-secret
DRY_RUN                     "true" para no tocar Clientify
DEDUP_MAX_PHONES            Opcional (por defecto 3). Un contacto con más teléfonos se
                            considera una fusión errónea y no se reutiliza

Comprobar la configuracion (solo lectura, no crea nada)
-------------------------------------------------------
npm install
node --env-file=.env scripts/check-clientify-v2.mjs
