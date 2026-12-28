# Plan de los 7 arreglos (28 dic)

Orden por dolor real, no por número.

## 1. Arranque bloqueado por el llavero (el peor)
- Dónde: `desktop/main/main.mjs`, fase `storage` (~línea 3883) espera `settings.environment()` antes de arrancar el motor.
- Qué hacer: no bloquear el arranque en esa espera. Si el llavero no responde en unos segundos, seguir con un entorno vacío, arrancar el motor y abrir el puerto; cuando la llave se desbloquee, actualizar estado y avisar en la UI qué falta. Las rutas que necesiten una llave guardada responden con un error explicable.
- Cuidado: el motor recibe el entorno al arrancar; si las llaves llegan después, hay que reiniciar el motor o inyectarlas sin reiniciar. Decidir en la implementación y documentarlo.
- Prueba: en un Mac sin la llave aprobada, `curl 127.0.0.1:4310/api/instinct/status` responde (no "conexión rechazada") y la UI dice "faltan llaves".

## 2. `computer snapshot` sin app → usar la app en primer plano
- Dónde: `src/server/mcp.ts` (resolución de app) y `desktop/main/computer-helper.mjs`.
- Qué hacer: si no viene `app`, resolver la app activa; solo fallar si no hay ninguna.
- Prueba: snapshot sin parámetro devuelve árbol.

## 3. `computer key` no debe reventar con error de osascript
- Qué hacer: capturar el fallo y devolver `{ok:false, error, message}`; probar con una tecla inválida y con una válida.

## 4. `GET /approvals` debe listar lo pendiente
- Qué hacer: devolver la misma lista que ve el dueño; añadir prueba de contrato.

## 5. `POST /approve` con el agente controlador
- Qué hacer: si el agente es el controlador, permitir aprobar/denegar y registrar en audit; si no, 403 claro.

## 6. `upload/start`: aceptar `size` además de `totalSize`
- Qué hacer: alias en el parseo; actualizar el brief si hace falta.

## 7. `llmReady=false`: explicar qué falta
- Qué hacer: `/status` con el motivo concreto y el paso para resolverlo.

## Cómo se prueba todo
- `pnpm exec tsx --test tests/mcp-server.test.ts` en verde.
- Build e instalación solo con Erik avisado; luego probar contra el nodo real cada punto.
