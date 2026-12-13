# Posts para X y LinkedIn (Español)

## Versión X (hilo corto)

**Post 1:**
Muse Desktop todavía no está disponible en México, y usar Nod con API key por uso sale carísimo cuando hay capturas y ciclos largos.

Así que hice un fork open-source de `n8n-io/nod`: **`nod-no-apikey`** — conectas Muse, Instinct o cualquier agente por suscripción directo a tu Mac vía MCP y HTTP, sin API key dentro de Nod.

Repo 👉 https://github.com/Erik755/nod-no-apikey

**Post 2:**
¿Qué incluye por debajo?

- MCP Streamable HTTP (`/api/mcp`, 19 tools) + API HTTP con `POST` y solo `Authorization: Bearer` (nunca tokens en la URL)
- Ventana flotante (HUD) para cambiar entre Muse e Instinct en 1 clic con candado exclusivo en el servidor (`controller_not_active`)
- Anti-duplicados (`replyToMessageId`) + reclamo atómico + cursor `afterSeq`
- Aprobación humana en la app antes de borrar/sobrescribir archivos, enviar correos o pagar
- Tokens individuales por agente con rotación sin cortes y `/log` auditable sin secretos

**Post 3:**
Soporte completo en macOS y parcial en Windows (servidor, MCP, navegador Chromium, archivos y aprobaciones corren en Windows; el control nativo de clics/teclado ya está implementado y pendiente de verificación en un escritorio Windows real).

_Aviso: fork no oficial de `n8n-io/nod` (Apache-2.0). Sin afiliación con n8n, Meta, Instinct, Apple, Google, Anthropic, OpenAI ni Microsoft. Nod +MCP no recoge telemetría; cada usuario conecta su cuenta bajo los términos y políticas de privacidad de cada agente externo._

Si lo pruebas o quieres sumar soporte completo de Windows, PRs súper bienvenidos 🙌
— Erik (https://github.com/Erik755)

---

## Versión LinkedIn

**En algunos lugares de México Muse Desktop no funciona / no está disponible — así que conecté Muse e Instinct a Nod sin pagar API key por uso.**

El motivo: en algunos lugares de México Muse Desktop no funciona / no está disponible, así que necesité otra vía para conectar mi agente por suscripción a mi Mac. También uso Instinct porque, en mi experiencia, es ilimitado y gratis.

Cuando pruebas agentes con _computer use_ real (capturas de pantalla, navegador, archivos locales), una API key por token se dispara rapidísimo. Y si ya pagas una suscripción en la nube, tiene todo el sentido aprovecharla como cerebro de tu equipo local.

Por eso armé **`nod-no-apikey`**, un fork open-source (Apache-2.0) de `n8n-io/nod` que convierte a Nod en un motor de ejecución local controlado por agentes externos vía **MCP (Streamable HTTP)** y **HTTP JSON**:

- **Cero API keys dentro de Nod:** corre con `llmReady: false` mientras Muse, Instinct u otro agente controla el flujo.
- **Control exclusivo con HUD flotante:** puedes tener varios agentes conectados y elegir con un clic cuál tiene el control; cualquier otro agente recibe `controller_not_active` sin efectos secundarios.
- **Diseño robusto contra duplicados:** idempotencia por `replyToMessageId`, reclamo atómico de mensajes, secuencia monotónica `afterSeq`, hilos aislados por agente y corte inmediato de long-polls al cambiar de controlador.
- **Seguridad práctica:** solo autenticación `Authorization: Bearer`, tokens por agente con rotación sin cortes, túnel privado (Tailscale/VPN), bitácora auditable sin tokens y aprobaciones visibles en la app antes de borrar o sobrescribir archivos, enviar correos o pagar.
- **Plataformas:** soporte completo en macOS y compatibilidad parcial en Windows (servidor, MCP, navegador Chromium, archivos y subida por chunks funcionando; control de escritorio por coordenadas implementado en Windows, pendiente de verificación en escritorio real).

Código fuente, guía en 3 pasos y pruebas automatizadas aquí:
🔗 https://github.com/Erik755/nod-no-apikey

_Nota: Fork no oficial de `n8n-io/nod` (Apache-2.0). Sin afiliación con n8n, Meta, Instinct, Apple, Google, Anthropic, OpenAI ni Microsoft. Nod +MCP es 100% local y no recoge datos ni telemetría; las políticas de privacidad y términos de los agentes externos que conectes no son responsabilidad nuestra._

¿Qué agente conectarías primero a tu computadora?

— Erik (https://github.com/Erik755)
