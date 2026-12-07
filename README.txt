ElevenLabs (agente Karla) -> Clientify  |  API V2
==================================================

Endpoint: POST /api/elevenlabs-webhook  (Vercel)
Crea contacto + nota + campos personalizados, asigna comercial y crea deal.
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

Comprobar la configuracion (solo lectura, no crea nada)
-------------------------------------------------------
npm install
node --env-file=.env scripts/check-clientify-v2.mjs
