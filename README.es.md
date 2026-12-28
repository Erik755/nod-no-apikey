# nod-no-apikey — Controla Nod con Muse, Instinct o cualquier Agente IA Externo (sin API Key)

**El [n8n-io/nod](https://github.com/n8n-io/nod) original exige una API key de pago por uso. `nod-no-apikey` convierte a Nod en un motor de ejecución local que puedes controlar directamente con tus agentes de suscripción (como Muse o Instinct) vía MCP y HTTP — sin necesidad de API key dentro de Nod.**

> [!NOTE]
> Fork no oficial de comunidad de [n8n-io/nod](https://github.com/n8n-io/nod) (Apache-2.0). Sin afiliación, patrocinio ni respaldo de n8n, Meta, Instinct, Apple, Google, Anthropic, OpenAI ni Microsoft. **Nod +MCP no recoge ninguna información ni telemetría** (100% local). Las políticas de privacidad y términos de los agentes externos que conectes no son responsabilidad nuestra.

🇺🇸 [Read in English (`README.md`)](./README.md)

![Demo de 30 segundos: Nod con el HUD flotante de Muse](docs/assets/nod-demo.gif)

---

## ¿Por qué existe este fork? (Comparativa de costos)

El motivo: en algunos lugares de México Muse Desktop no funciona / no está disponible, así que necesité otra vía para conectar mi agente por suscripción a mi Mac. También uso Instinct porque, en mi experiencia, es ilimitado y gratis.

Usar un agente de _computer use_ con capturas de pantalla, árboles de interfaz y ciclos de varios pasos consume tokens muy rápido con APIs de pago por uso. Si ya pagas una suscripción económica —o vives en un lugar de México donde Muse Desktop no funciona / no está disponible— `nod-no-apikey` te permite conectar tu agente en la nube directamente a tu equipo local a través de Nod.

| Concepto                           | API Key por uso (Nod original)                                                     | Suscripción externa (`nod-no-apikey`)                                  |
| ---------------------------------- | ---------------------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| **Modelo de cobro**                | Por token de entrada/salida (capturas y reintentos disparan el costo)              | Suscripción mensual fija que ya pagas                                  |
| **Costo en automatización diaria** | Variable e impredecible; escala rápido con capturas y ciclos (ejemplo ilustrativo) | Costo fijo predecible                                                  |
| **API key dentro de Nod**          | Obligatoria                                                                        | **No requerida (`llmReady: false` funciona nativamente)**              |
| **Múltiples agentes**              | Un solo modelo configurado                                                         | **Selector en vivo (HUD flotante)** entre Muse, Instinct, Claude, etc. |
| **Disponibilidad regional**        | Sujeta a facturación de API                                                        | Funciona desde cualquier país donde tengas acceso a tu agente          |

---

## Instalación en 1 solo comando (macOS, Linux y Windows)

Todo en **un solo comando** — verifica/instala Node.js 24+ y pnpm 10+, clona o actualiza el repo, instala dependencias, crea `.env` con un `NOD_MCP_TOKEN` de 256 bits, compila la interfaz, prepara PostgreSQL y abre **Nod +MCP** usando **tu navegador real** (sin descargar ni arrancar la máquina virtual de 1.7 GB):

**macOS y Linux:**

```bash
curl -fsSL https://raw.githubusercontent.com/Erik755/nod-no-apikey/main/scripts/install.sh | bash
```

**Windows (PowerShell):**

```powershell
irm https://raw.githubusercontent.com/Erik755/nod-no-apikey/main/scripts/install.ps1 | iex
```

Si ya clonaste el repositorio localmente, corre `./scripts/install.sh` (macOS/Linux) o `.\scripts\install.ps1` (Windows). Para compilar un paquete reproducible (`Nod.app` + `nod-arm64.dmg`) sin sobrescribir `/Applications/Nod.app`, ejecuta `NOD_BUILD_ONLY=1 ./scripts/install.sh` (este mismo flujo también compila macOS y valida Windows en [`.github/workflows/package-macos.yml`](./.github/workflows/package-macos.yml)).

### Configuración inicial en macOS (App sin firmar y orden de permisos)

Como las compilaciones de comunidad usan firma ad-hoc (no están notarizadas con una cuenta de pago de Apple Developer), macOS puede advertirte la primera vez que abras la app:

1. **Si macOS bloquea la app («no se puede abrir» / «dañada» / «desarrollador no verificado»):**
   - Ejecuta una sola vez en Terminal:
     ```bash
     xattr -cr /Applications/Nod.app
     ```
   - O abre **Ajustes del Sistema → Privacidad y seguridad**, baja a **Seguridad** y haz clic en **Abrir de todos modos** junto a **Nod**.
2. **Otorga los permisos de macOS en este orden exacto al abrir por primera vez:**
   1. **Llavero (`Nod Safe Storage`):** cuando macOS muestre el aviso de acceso al Llavero para Nod, haz clic en **Permitir siempre** (Nod espera ese clic antes de abrir el puerto `4310`).
   2. **Accesibilidad:** abre **Ajustes del Sistema → Privacidad y seguridad → Accesibilidad** y activa **Nod** (necesario para clics, atajos de teclado y lectura de ventanas).
   3. **Grabación de pantalla y audio del sistema:** abre **Ajustes del Sistema → Privacidad y seguridad → Grabación de pantalla y audio del sistema** y activa **Nod** (necesario para capturas de ventana). Si macOS pide reiniciar Nod, acepta.
   4. **Activar Computer Use dentro de Nod:** ve a **Settings → Computer use** dentro de Nod y activa **«Let Nod use apps on this Mac»**.
   5. **Automatización (avisos para Instinct en Mac):** si usas Instinct, pulsa **Send test** una vez en **Settings → MCP Agent** y acepta cuando macOS pida permiso para Mensajes / Mail.
   6. **Conservar permisos en futuras recompilaciones (opcional, una sola vez):** crea un certificado autofirmado llamado `Nod Local Dev` en **Acceso a Llaveros → Asistente para Certificados → Crear un certificado…** (Tipo: **Firma de código / Code Signing**). `build-app.mjs` lo detecta automáticamente para conservar tus permisos. _(Si actualizas sin ese certificado, `install.sh` limpia los registros ad-hoc viejos con `tccutil reset` para que puedas volver a encender el interruptor sin borrar ni dar de alta la app a mano.)_

### Conecta tu agente (Muse, Instinct, Gemini CLI o Claude Code)

Dentro de Nod (**Settings → MCP Agent**), elige tu agente y verás todo dividido de forma muy simple en **Instrucciones para el usuario** y **Prompt para el agente (solo copiar y pegar)** (que además le pide leer `macos-navigation` en Mac o `windows-navigation` en Windows antes de empezar):

1. Expón el puerto `4310` con una **URL HTTPS fija y privada** usando Tailscale. Instala Tailscale, inicia sesión y corre (la app de macOS no pone `tailscale` en el PATH, así que va con la ruta completa):
   ```bash
   /Applications/Tailscale.app/Contents/MacOS/Tailscale funnel --bg 4310
   ```
   El comando imprime la dirección `https://<maquina>.<tailnet>.ts.net`; pégala en el campo **Fixed public URL**. Si la pierdes, `/Applications/Tailscale.app/Contents/MacOS/Tailscale funnel status` la vuelve a mostrar.
2. **Muse / Gemini CLI / Claude Code (MCP directo — no necesitan correo ni iMessage):**
   - Conectan directo a `https://tu-tunel-tailscale/api/mcp` (**Streamable HTTP**, `Authorization: Bearer <token>`, `X-Agent-Name: Muse|Gemini|Claude`).
   - **Nunca pongas tokens en la URL** (`/api/instinct/{token}/*` se rechaza con `token_in_path_deprecated`).
3. **Instinct (HTTP + avisos para despertar):**
   - **En Mac:** Nod avisa a Instinct por **iMessage** (recomendado para no llenar tu bandeja de Enviados) y/o **Mail**. **Es obligatorio** capturar tu número de iMessage y/o correo en **Settings → MCP Agent** y pulsar **Send test**, porque si no los colocas, Instinct no recibe los avisos.
   - **En Windows:** Apple iMessage y Mail no existen en Windows. Puedes configurar una cuenta Gmail aparte por SMTP en `.env` (`NOD_SMTP_USER`, `NOD_SMTP_PASS`, `NOD_SMTP_HOST=smtp.gmail.com`, `NOD_SMTP_PORT=465`) con una contraseña de aplicación, o dejar que Instinct consulte directo por HTTP `/next`.
4. **Activa el agente:** abre la ventana flotante, elige tu agente y pulsa **Activar**. Un agente conectado pero sin activar puede leer el estado pero no tus mensajes, así que este es el paso que enciende el chat. La ventana principal muestra **conectado** cuando el agente está vivo; la primera respuesta puede tardar un minuto mientras el agente lee sus instrucciones y se configura.

5. **Cómo funciona el aviso para despertar:** Nod manda un correo a la dirección que guardes (en Mac usa Mail) cada vez que llega un mensaje. El prompt que genera incluye una **REGLA DE ALERTA**: un correo cuyo asunto empiece con `[Nod]` significa que el usuario te está escribiendo en Nod, así que el agente debe ponerse a escuchar `/api/instinct/next` de inmediato en vez de esperar a que se lo digan. Pulsa **Guardar y mandar prueba** una vez para confirmar que el aviso sí llega al buzón del agente.

6. **Mini-chat flotante siempre encima:** pulsa el botón **💬** en la ventanita flotante (visible incluso sobre apps en pantalla completa) para ver al instante cuando el agente te pregunta algo y contestar ahí mismo sin que el agente te robe el foco mientras escribes.

---

## Arquitectura

```mermaid
flowchart LR
  U["Usuario (Chat Nod + HUD Flotante)"] --> S["Servidor Local Nod (:4310)"]
  M["Muse / Cliente MCP"] -- "POST /api/mcp (Bearer)" --> S
  I["Instinct / Cliente HTTP"] -- "POST/GET /api/instinct/* (Bearer)" --> S
  S --> L["Candado Exclusivo activeController + Reclamo Atómico"]
  L --> C["Computer Use y Navegador Nativo"]
  L --> B["Navegador Chromium de Nod"]
  L --> F["Archivos Seguros + Subida por Chunks"]
  L --> A["Aprobación Humana Pendiente"]
```

- **MCP Streamable HTTP + API HTTP:** 19 herramientas MCP en `/api/mcp` (incluyendo skills integradas `nod_list_skills` / `nod_get_skill` con `macos-navigation` para navegar y hacer tareas de escritorio en MacBook) y API JSON en `/api/instinct/*` (`POST` con JSON para mutaciones; `GET` se conserva por compatibilidad con header `Deprecation: true` y marcado `deprecated` en `/log`).
- **Control exclusivo por `activeController`:** solo el agente seleccionado en el HUD flotante (`connected: true`) puede responder o ejecutar acciones de escritorio, navegador o archivos. Cualquier otro agente recibe `{ "ok": false, "error": "controller_not_active", "message": "..." }` sin efectos secundarios.
- **Anti-duplicados y long-poll confiable:**
  - Idempotencia por `(agentId, replyToMessageId)` en `nod_post_reply` y `POST /reply`: una respuesta nueva devuelve `published: true`; si ya existía respuesta, mantiene `ok: true` con `deduplicated: true`, `published: false`, `alreadyAnswered: true`, `reason: "already_answered"`, `textDiscarded: true|false` y el `messageId` existente sin publicar un duplicado. Los clientes deben revisar `deduplicated` / `published` (no solo `ok`) para saber si su texto se publicó o se deduplicó.
  - Reclamo atómico de mensajes y cursor monotónico `seq` / `afterSeq` en `nod_wait_message` y `/next`, con hilos (`threadId`) aislados por `agentId`.
  - Al cambiar o pausar el controlador, los long-polls del controlador anterior terminan de inmediato con el nuevo `activeController` e invalidan sus reclamos.
- **Presencia y heartbeat:** los controladores reportan actividad vía `nod_heartbeat` / `POST /heartbeat` (o cualquier petición autenticada). `/status` y `/controller` (autenticados) exponen `alive` (`online` / `stale` / `offline`) e historial (`history`). Si deseas desconexión automática a los 60 s sin actividad, activa `NOD_MCP_HEARTBEAT_AUTO_DISCONNECT=true`.
- **Chat en tiempo real (WebSocket), streaming dual, interrupción y adjuntos:** Una conexión WebSocket persistente por sesión (`/api/instinct/ws` para agentes y `/api/chat/ws` para la app/HUD) con heartbeat cada 20 s y reconexión con backoff exponencial. Soporta streaming parcial (`"Escribiendo…"` vía WS `delta` o `POST /stream/delta`) y agentes sin parciales (`"Pensando…"` hasta la respuesta completa), interrupción inmediata (< 1 s) al enviar un nuevo mensaje, señal `user_typing` + `typing_window` (`nod_window` / `floating_hud`, regresa a `false` tras 2 s sin teclas), origen de ventana (`origin`, `windowLabel`, `fromFloatingHud`) para todos los agentes, y envío de fotos, archivos y notas de voz guardados en disco (`localPath`) y descargables en `GET /api/instinct/attachment/:id`.
- **Navegador y audio:** `/status` (autenticado) indica `browserAudioToSystemSpeakers: false` para el navegador Chromium en contenedor e incluyen `open_native_browser(url)` para abrir enlaces en el navegador nativo con audio por las bocinas del sistema.

---

## Privacidad y datos (Cero telemetría)

- **Nod +MCP NO recoge información del usuario:** Se eliminó y deshabilitó por completo toda telemetría de uso (PostHog), encuestas, envío de trazas de conversación, exportadores OTLP, webhooks de registro de correo y envíos externos de reportes de error. La app de escritorio aplica una política CSP estricta (`connect-src 'self'`) y desactiva por defecto el sondeo automático de actualizaciones.
- **100% local en tu equipo:** Tus chats, base de datos local, skills, configuración de avisos y tokens (`mode 0600`) viven únicamente en tu computadora.
- **Los agentes externos NO son responsabilidad nuestra:** Al conectar un agente de IA externo (**Muse**, **Instinct**, **Gemini**, **Claude**, etc.) o un servicio de túnel/mensajería (**Tailscale**, **iMessage/Mail**, **Gmail SMTP**), cada proveedor opera bajo **sus propias políticas de privacidad y términos de servicio**. `nod-no-apikey` y sus mantenedores no controlan ni asumen responsabilidad alguna sobre cómo esos agentes externos recopilan, procesan, almacenan o comparten la información que tú decidas enviarles.
- Consulta [`PRIVACY.md`](./PRIVACY.md) para el detalle completo y cómo borrar todos tus datos locales.

---

## Seguridad

- **Solo `Authorization: Bearer`:** las rutas con token en la URL (`/api/instinct/{token}/*`) se rechazan con `token_in_path_deprecated`.
- **Tokens individuales por agente con rotación sin cortes:** emite tokens separados por perfil (`POST /api/mcp/agent-tokens/rotate`) con ventana de gracia de 10 minutos para no tumbar la conexión activa. Nunca se registran tokens en `/log` ni en avisos.
- **No exponer a internet sin VPN/Tailscale:** mantén Nod en `127.0.0.1:4310` y accede únicamente mediante **Tailscale** o una VPN privada con HTTPS.
- **Confirmación antes de borrar archivos, pagar o enviar correo:** borrar o sobrescribir archivos existentes, comandos `rm`, envíos de correo o pagos crean una aprobación pendiente visible en la app con el detalle exacto y solo se ejecutan tras tu confirmación.
- **Bitácora auditable:** `GET /api/instinct/log?download=true` exporta en JSON el historial completo (agente, ruta/herramienta, `agentId`, `replyToMessageId`, resultado, duración, deduplicaciones y rechazos) sin tokens.

---

## Compatibilidad de plataformas (macOS y Windows)

- **macOS — Compatibilidad completa:** app de escritorio, HUD flotante, Computer Use completo, navegador nativo, navegador Chromium, archivos seguros, subida por chunks, aprobaciones y avisos opcionales por Mail/Messages.
- **Windows — Compatibilidad parcial:**
  - **Funciona en Windows:** servidor MCP (`/api/mcp`), API HTTP (`/api/instinct/*`), autenticación Bearer y tokens por agente, candado exclusivo `activeController`, hilos aislados, `afterSeq`, navegador Chromium (`agent-browser-win32-x64.exe`), archivos locales seguros, subida por chunks, aprobaciones, `/health`, `/log` y scripts de empaquetado Electron (`desktop:windows:build`).
  - **Entrada de escritorio en Windows (implementada, pendiente de verificación en Windows real):** clic/movimiento/scroll por coordenadas, escritura y atajos corren vía PowerShell + `user32`/`SendKeys`; `open_native_browser` y abrir/activar apps usan `cmd /c start`. El job de CI en Windows (`windows-2025`) cubre instalación, build y pruebas, pero la entrada interactiva aún no se verifica en un escritorio Windows real: trátala como parcial hasta esa prueba.
  - **Limitaciones exactas en Windows hoy:**
    1. Los avisos por Mail/Messages son exclusivos de macOS; en Windows el relay devuelve un error claro — usa un canal de correo.
    2. Los permisos de Accesibilidad y Grabación de pantalla son específicos de macOS.
    3. La entrada por coordenadas y el navegador nativo en Windows están implementados pero no verificados en un escritorio Windows real (CI cubre instalación, build y la suite MCP).

---

## Verificación y pruebas

```bash
pnpm run typecheck
pnpm run lint
pnpm run build
pnpm exec tsx --test tests/mcp-server.test.ts
```

---

## Autor

Creado y mantenido por **Erik**.

- GitHub: [github.com/Erik755](https://github.com/Erik755)

---

## Licencia y atribución

Licenciado bajo **Apache License 2.0** — consulta [`LICENSE`](./LICENSE) y [`NOTICE`](./NOTICE).
Proyecto original: [n8n-io/nod](https://github.com/n8n-io/nod).
