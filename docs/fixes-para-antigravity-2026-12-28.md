# Fallos a corregir en Nod (auditoría 27 dic + prueba desde cero 28 dic)

Cada punto: síntoma observado, qué se espera, cómo verificarlo. Todos se vieron contra el nodo real en la Mac de Erik.

## 1. `computer` con acción `key` revienta
- Síntoma: error interno de `osascript` al enviar una tecla.
- Esperado: la tecla se envía o se devuelve un error claro (`{ok:false, error:"...", message:"..."}`), nunca un fallo interno del sistema.
- Verificar: POST /api/computer con `{action:"key", key:"escape"}` responde ok y la tecla llega a la app activa.

## 2. `computer` con `snapshot` sin app devuelve "Invalid app"
- Síntoma: sin `app`, responde `Invalid app`.
- Esperado: sin `app`, tomar la app en primer plano; con `app`, la indicada.
- Verificar: snapshot sin parámetro devuelve el árbol de la ventana activa.

## 3. `GET /approvals` vacío con aprobaciones pendientes
- Síntoma: hay aprobaciones esperando en la UI y el endpoint devuelve lista vacía.
- Esperado: la misma lista que ve el dueño.
- Verificar: provocar una aprobación y leerla por HTTP antes de resolverla.

## 4. `POST /approve` pide aprobación del dueño en la UI para aprobaciones de control
- Síntoma: un agente no puede resolver una aprobación de control sin que el dueño toque la UI.
- Esperado: si el agente es el controlador, puede aprobar o denegar; queda en el audit.
- Verificar: con el agente seleccionado, aprobar una acción y ver el registro en audit.log.

## 5. `upload/start` pide `totalSize` y el brief dice `size`
- Síntoma: el contrato no coincide con la documentación; subir un archivo falla si se sigue el brief.
- Esperado: aceptar `size` (y `totalSize` como alias) o corregir el brief.
- Verificar: subir un archivo con `size` responde ok.

## 6. Modelo sin configurar (`llmReady=false`)
- Síntoma: `/status` reporta `llmReady=false`.
- Esperado: o se configura el modelo del agente o el estado explica exactamente qué falta y dónde.
- Verificar: /status con `llmReady=true` tras configurarlo.

## 7. NUEVO (28 dic, prueba desde cero): la app no escucha hasta que se aprueba el llavero
- Síntoma: en un Mac nuevo, el primer arranque se queda en "Unlocking your saved API keys…" con el diálogo del llavero abierto. Mientras nadie lo apruebe, el puerto 4310 no escucha y el Funnel devuelve 502. Para un desconocido la app parece congelada.
- Esperado: el servidor HTTP arranca primero; el llavero se resuelve en segundo plano y la UI dice qué falta. Las rutas que necesiten una llave guardada responden con un error explicable hasta que se desbloquee.
- Verificar: en un Mac sin la llave aprobada, `curl localhost:4310/api/instinct/status` responde algo distinto de "conexión rechazada".
- Reproducido con captura de pantalla del diálogo; README ya documenta el clic, pero la app no debería depender de eso para arrancar.
