#!/bin/zsh
# Aplica cambios del engine a la app instalada SIN re-firmar.
# Regla aprendida el 27 dic 2026: re-firmar cambia la firma, macOS deja de darle
# la llave "nod Safe Storage" y Nod queda en bucle con "could not read its saved key".
# Copiar archivos del engine no necesita firma nueva: la app sigue arrancando igual.
set -euo pipefail
REPO="${1:-/Users/erik/.gemini/antigravity/scratch/nod-no-apikey}"
APP="/Applications/Nod.app"
ENGINE="$APP/Contents/Resources/engine"
BACKUP="$HOME/Documents/Nod-antes-de-aplicar.app"
cd "$REPO"

# Deshabilitado el 27 dic 2026: copiar archivos dentro de Nod.app invalida la
# firma del bundle y macOS ya no deja abrir la app. El pre-vuelo pasa igual y la
# app muere al arrancar (comprobado dos veces). Los cambios se aplican con el
# build compilado de GitHub Actions: Package macOS & Verify Windows > nod-arm64.zip
if [ "${NOD_APPLY_ENGINE_FORCE:-0}" != "1" ]; then
  echo "Deshabilitado: copiar archivos dentro de Nod.app rompe el arranque de la app."
  echo "Instala el zip del build de GitHub Actions (Package macOS & Verify Windows)."
  echo "Para forzar la copia igual: NOD_APPLY_ENGINE_FORCE=1 $0"
  exit 1
fi

FILES=(
  "src/server/mcp.ts"
  "src/server/computer-helpers.ts"
  "src/server/account-store.ts"
)

echo "Respaldo en $BACKUP"
rm -rf "$BACKUP"
ditto "$APP" "$BACKUP"

for f in "${FILES[@]}"; do
  [ -f "$REPO/$f" ] || { echo "falta $f en el repo"; exit 1; }
  mkdir -p "$ENGINE/$(dirname "$f")"
  cp "$REPO/$f" "$ENGINE/$f"
  echo "aplicado $f"
done

# Pre-vuelo: comprobar que los archivos copiados cargan con el mismo loader que usa la app
NODE_BIN="/Applications/Nod.app/Contents/MacOS/nod"
TSX="$ENGINE/node_modules/tsx/dist/loader.mjs"
if [ -x "$NODE_BIN" ] && [ -f "$TSX" ]; then
  for f in "${FILES[@]}"; do
    OUT=$(NODE_PATH="$ENGINE/node_modules" ELECTRON_RUN_AS_NODE=1 "$NODE_BIN" --import "$TSX" \
      -e "import('$ENGINE/$f').then(()=>console.log('ok')).catch(e=>{console.log('FALLO '+e.message);process.exit(1)})" 2>&1 | tail -1)
    echo "pre-vuelo $f: $OUT"
    if [ "$OUT" != "ok" ]; then
      echo "Pre-vuelo fallo en $f. Restauro y no reinicio."
      rm -rf "$APP"
      ditto "$BACKUP" "$APP"
      exit 1
    fi
  done
fi

COMMIT_SHORT=$(git rev-parse --short HEAD)
printf '{\n  "version": "0.10.15",\n  "commit": "%s"\n}\n' "$COMMIT_SHORT" > "$ENGINE/build-info.json"
printf '{\n  "version": "0.10.15",\n  "commit": "%s"\n}\n' "$COMMIT_SHORT" > "$APP/Contents/Resources/app/build-info.json"
echo "build-info -> $COMMIT_SHORT"
echo "NO se re-firma (a proposito)."

pkill -f Nod.app/Contents/MacOS/nod || true
sleep 3
open -a "$APP"

UP=0
for i in {1..30}; do
  if curl -s -m 2 -o /dev/null http://127.0.0.1:4310/health; then UP=1; break; fi
  sleep 3
done

if [ "$UP" = "1" ]; then
  echo "OK: la app arranco con los cambios."
  echo "Recuerda: en el HUD hay que volver a elegir Instinct (el reinicio suelta el control)."
else
  echo "FALLO: no arranco. Restauro el respaldo."
  pkill -f Nod.app/Contents/MacOS/nod || true
  sleep 2
  rm -rf "$APP"
  ditto "$BACKUP" "$APP"
  open -a "$APP"
  echo "restaurada la version anterior"
  exit 1
fi
