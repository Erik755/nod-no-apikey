#!/bin/zsh
# Repo ⇄ app: sube los cambios al repo y los aplica a la app Nod instalada.
set -euo pipefail
REPO="${1:-/Users/erik/.gemini/antigravity/scratch/nod-no-apikey}"
APP="/Applications/Nod.app"
ENGINE="$APP/Contents/Resources/engine"
BACKUP="$HOME/Documents/Nod-autobackup.app"
GIT_EMAIL="52841743+Erik755@users.noreply.github.com"
cd "$REPO"

git pull --ff-only >/dev/null 2>&1 || echo "aviso: sin pull, sigo con lo local"

if [ -n "$(git status --porcelain)" ]; then
  git add -A
  git -c user.email="$GIT_EMAIL" -c user.name="Erik Sanchez" commit -q -m "chore: sincroniza cambios de la app"
  echo "commit hecho"
fi

if git push >/dev/null 2>&1; then echo "repo actualizado en GitHub"; else echo "aviso: no se pudo subir a GitHub"; fi

CHANGED=$(git diff --name-only HEAD~1 HEAD 2>/dev/null | grep '^src/' || true)
if [ -z "$CHANGED" ]; then
  echo "nada que aplicar a la app"
  exit 0
fi

rm -rf "$BACKUP"
ditto "$APP" "$BACKUP"

echo "$CHANGED" | while IFS= read -r f; do
  [ -f "$REPO/$f" ] || continue
  mkdir -p "$ENGINE/$(dirname "$f")"
  cp "$REPO/$f" "$ENGINE/$f"
  echo "aplicado $f"
done

COMMIT_SHORT=$(git rev-parse --short HEAD)
VER=$(python3 -c 'import json,sys;print(json.load(open(sys.argv[1])).get("version","0.10.15"))' "$ENGINE/build-info.json" 2>/dev/null || echo "0.10.15")
printf '{\n  "version": "%s",\n  "commit": "%s"\n}\n' "$VER" "$COMMIT_SHORT" > "$ENGINE/build-info.json"
printf '{\n  "version": "%s",\n  "commit": "%s"\n}\n' "$VER" "$COMMIT_SHORT" > "$APP/Contents/Resources/app/build-info.json"
echo "build-info actualizado a $COMMIT_SHORT"

# NO se re-firma: re-firmar cambia la firma y macOS deja de darle la llave "nod Safe Storage"
# (27 dic 2026: dejo Nod en bucle con "could not read its saved key"). Copiar archivos basta.
echo "sin re-firmar (a proposito)"
pkill -f Nod || true
sleep 3
open -a "$APP"
UP=0
for i in {1..30}; do
  if curl -s -m 2 -o /dev/null http://127.0.0.1:4310/health; then UP=1; break; fi
  sleep 3
done

if [ "$UP" = "1" ]; then
  echo "OK: app arriba con los cambios"
else
  echo "FALLO: la app no respondio; restauro el respaldo"
  pkill -f Nod || true
  sleep 2
  rm -rf "$APP"
  ditto "$BACKUP" "$APP"
  open -a "$APP"
  echo "restaurada la version anterior"
  exit 1
fi
