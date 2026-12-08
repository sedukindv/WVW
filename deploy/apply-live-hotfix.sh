#!/usr/bin/env bash
set -Eeuo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SERVICE="${VWSHUB_SERVICE:-vwshub.service}"
APP_DIR="${VWSHUB_APP_DIR:-}"
DATA_DIR="${VWSHUB_DATA_DIR:-/var/lib/vwshub}"
DROPIN_DIR="/etc/systemd/system/${SERVICE}.d"
API_ENV="/etc/vwshub-mediamtx.env"
BACKUP_DIR="/var/backups/vwshub"
STAMP="$(date +%Y%m%d-%H%M%S)"
BACKUP="$BACKUP_DIR/live-hotfix-pre-$STAMP.tar.gz"
LOCK_FILE="/run/lock/vwshub-live-hotfix.lock"

fail(){ echo "ERROR: $*" >&2; exit 1; }
log(){ printf '\n===== %s =====\n' "$*"; }

[[ "$EUID" -eq 0 ]] || fail "Запусти от root: bash deploy/apply-live-hotfix.sh"
[[ -f "$ROOT/hub/media.py" && -f "$ROOT/hub/live_mtx.py" ]] || fail "Распакуй полный архив патча и повтори запуск."
command -v systemctl >/dev/null || fail "systemd не найден."

exec 9>"$LOCK_FILE"
flock -n 9 || fail "Другой установщик WVSHub уже работает."

if [[ -z "$APP_DIR" ]]; then
  APP_DIR="$(systemctl show -p WorkingDirectory --value "$SERVICE" 2>/dev/null || true)"
fi
[[ -n "$APP_DIR" && "$APP_DIR" != "/" ]] || APP_DIR="/opt/vwshub"
[[ -f "$APP_DIR/hub/media.py" && -f "$APP_DIR/app.py" ]] || fail "Не найден установленный VWSHub в $APP_DIR. Задай VWSHUB_APP_DIR."
systemctl cat "$SERVICE" >/dev/null 2>&1 || fail "Служба $SERVICE не найдена. Задай VWSHUB_SERVICE."

MEDIAMTX_BIN="$(command -v mediamtx 2>/dev/null || true)"
if [[ -z "$MEDIAMTX_BIN" ]]; then
  for candidate in /usr/local/bin/mediamtx /usr/bin/mediamtx; do
    [[ -x "$candidate" ]] && MEDIAMTX_BIN="$candidate" && break
  done
fi
[[ -n "$MEDIAMTX_BIN" ]] || fail "Не найден бинарный файл MediaMTX. Патч не применён; установи MediaMTX или задай PATH."
getent passwd vwshub >/dev/null || fail "Системный пользователь vwshub не найден."
getent group vwshub >/dev/null || fail "Системная группа vwshub не найдена."

# Avoid colliding with the existing WVW MediaMTX service / its ports.
for port in 19997 18554; do
  if ss -H -ltn "sport = :$port" 2>/dev/null | grep -q .; then
    ss -ltnp "sport = :$port" || true
    fail "Порт $port уже занят. Патч не применён."
  fi
done

install -d -m 0700 "$BACKUP_DIR"
install -d -m 0755 /etc

API_PASSWORD="$(python3 -c 'import secrets; print(secrets.token_hex(32))')"
[[ ${#API_PASSWORD} -ge 64 ]] || fail "Не удалось создать API-ключ MediaMTX."

log "Проверка конфигурации отдельного MediaMTX"
TMP_CONFIG="$(mktemp)"
sed "s|@API_PASSWORD@|$API_PASSWORD|g" "$ROOT/deploy/vwshub-mediamtx.yml.in" > "$TMP_CONFIG"
# Validate using a temporary config path before stopping VWSHub.
if ! "$MEDIAMTX_BIN" --validate-conf="$TMP_CONFIG" >/dev/null 2>&1; then
  rm -f "$TMP_CONFIG"
  fail "Текущий MediaMTX не принял конфигурацию sidecar. VWSHub не остановлен и не изменён."
fi
rm -f "$TMP_CONFIG"

SIDECAR_WAS_ACTIVE=0
SIDECAR_WAS_ENABLED=0
systemctl is-active --quiet vwshub-mediamtx.service && SIDECAR_WAS_ACTIVE=1 || true
systemctl is-enabled --quiet vwshub-mediamtx.service && SIDECAR_WAS_ENABLED=1 || true

log "Резервное копирование"
TMP_BACKUP_ROOT="$(mktemp -d)"
mkdir -p "$TMP_BACKUP_ROOT/app/hub" "$TMP_BACKUP_ROOT/etc/systemd/system" "$TMP_BACKUP_ROOT/etc/vwshub-service-dropin"
cp -a "$APP_DIR/hub/media.py" "$TMP_BACKUP_ROOT/app/hub/media.py"
cp -a "$APP_DIR/hub/workspace.py" "$TMP_BACKUP_ROOT/app/hub/workspace.py"
if [[ -f "$APP_DIR/hub/live_mtx.py" ]]; then
  cp -a "$APP_DIR/hub/live_mtx.py" "$TMP_BACKUP_ROOT/app/hub/live_mtx.py"
  touch "$TMP_BACKUP_ROOT/app/hub/live_mtx.py.present"
fi
if [[ -f /etc/vwshub-mediamtx.yml ]]; then
  cp -a /etc/vwshub-mediamtx.yml "$TMP_BACKUP_ROOT/etc/vwshub-mediamtx.yml"
fi
if [[ -f /etc/systemd/system/vwshub-mediamtx.service ]]; then
  cp -a /etc/systemd/system/vwshub-mediamtx.service "$TMP_BACKUP_ROOT/etc/systemd/system/vwshub-mediamtx.service"
fi
if [[ -f "$API_ENV" ]]; then cp -a "$API_ENV" "$TMP_BACKUP_ROOT/etc/vwshub-mediamtx.env"; fi
if [[ -f "$DROPIN_DIR/20-live-mediamtx.conf" ]]; then
  cp -a "$DROPIN_DIR/20-live-mediamtx.conf" "$TMP_BACKUP_ROOT/etc/vwshub-service-dropin/20-live-mediamtx.conf"
fi
tar -czf "$BACKUP" -C "$TMP_BACKUP_ROOT" .
rm -rf "$TMP_BACKUP_ROOT"
chmod 0600 "$BACKUP"

log "Остановка только VWSHub"
WAS_ACTIVE=0
systemctl is-active --quiet "$SERVICE" && WAS_ACTIVE=1 || true
if [[ "$WAS_ACTIVE" -eq 1 ]]; then systemctl stop "$SERVICE"; fi

ROLLBACK_NEEDED=1
rollback(){
  rc=$?
  trap - EXIT
  if [[ "$ROLLBACK_NEEDED" -eq 1 ]]; then
    echo "Установка прервана; выполняю откат файлов VWSHub." >&2
    systemctl stop vwshub-mediamtx.service >/dev/null 2>&1 || true
    RESTORE_TMP="$(mktemp -d)"
    tar -xzf "$BACKUP" -C "$RESTORE_TMP" 2>/dev/null || true
    [[ -f "$RESTORE_TMP/app/hub/media.py" ]] && cp -a "$RESTORE_TMP/app/hub/media.py" "$APP_DIR/hub/media.py"
    [[ -f "$RESTORE_TMP/app/hub/workspace.py" ]] && cp -a "$RESTORE_TMP/app/hub/workspace.py" "$APP_DIR/hub/workspace.py"
    if [[ -f "$RESTORE_TMP/app/hub/live_mtx.py.present" ]]; then
      cp -a "$RESTORE_TMP/app/hub/live_mtx.py" "$APP_DIR/hub/live_mtx.py"
    else
      rm -f "$APP_DIR/hub/live_mtx.py"
    fi
    if [[ -f "$RESTORE_TMP/etc/vwshub-mediamtx.yml" ]]; then
      cp -a "$RESTORE_TMP/etc/vwshub-mediamtx.yml" /etc/vwshub-mediamtx.yml
    else
      rm -f /etc/vwshub-mediamtx.yml
    fi
    if [[ -f "$RESTORE_TMP/etc/systemd/system/vwshub-mediamtx.service" ]]; then
      cp -a "$RESTORE_TMP/etc/systemd/system/vwshub-mediamtx.service" /etc/systemd/system/vwshub-mediamtx.service
    else
      rm -f /etc/systemd/system/vwshub-mediamtx.service
      systemctl disable --now vwshub-mediamtx.service >/dev/null 2>&1 || true
    fi
    if [[ -f "$RESTORE_TMP/etc/vwshub-mediamtx.env" ]]; then
      cp -a "$RESTORE_TMP/etc/vwshub-mediamtx.env" "$API_ENV"
    else
      rm -f "$API_ENV"
    fi
    if [[ -f "$RESTORE_TMP/etc/vwshub-service-dropin/20-live-mediamtx.conf" ]]; then
      install -d -m 0755 "$DROPIN_DIR"
      cp -a "$RESTORE_TMP/etc/vwshub-service-dropin/20-live-mediamtx.conf" "$DROPIN_DIR/20-live-mediamtx.conf"
    else
      rm -f "$DROPIN_DIR/20-live-mediamtx.conf"
    fi
    rm -rf "$RESTORE_TMP"
    systemctl daemon-reload || true
    if [[ -f /etc/systemd/system/vwshub-mediamtx.service ]]; then
      if [[ "$SIDECAR_WAS_ENABLED" -eq 1 ]]; then
        systemctl enable vwshub-mediamtx.service >/dev/null 2>&1 || true
      else
        systemctl disable vwshub-mediamtx.service >/dev/null 2>&1 || true
      fi
      if [[ "$SIDECAR_WAS_ACTIVE" -eq 1 ]]; then
        systemctl start vwshub-mediamtx.service || true
      fi
    fi
    if [[ "$WAS_ACTIVE" -eq 1 ]]; then systemctl start "$SERVICE" || true; fi
  fi
  exit "$rc"
}
trap rollback EXIT

log "Размещение Live-модуля"
install -o root -g root -m 0644 "$ROOT/hub/media.py" "$APP_DIR/hub/media.py"
install -o root -g root -m 0644 "$ROOT/hub/workspace.py" "$APP_DIR/hub/workspace.py"
install -o root -g root -m 0644 "$ROOT/hub/live_mtx.py" "$APP_DIR/hub/live_mtx.py"

log "Установка отдельного MediaMTX sidecar"
sed "s|@API_PASSWORD@|$API_PASSWORD|g" "$ROOT/deploy/vwshub-mediamtx.yml.in" > /etc/vwshub-mediamtx.yml
chown root:vwshub /etc/vwshub-mediamtx.yml
chmod 0640 /etc/vwshub-mediamtx.yml
cat > "$API_ENV" <<ENV
VWSHUB_LIVE_MEDIAMTX_USER=vwshub-api
VWSHUB_LIVE_MEDIAMTX_PASSWORD=$API_PASSWORD
ENV
chown root:vwshub "$API_ENV"
chmod 0640 "$API_ENV"
install -d -o root -g root -m 0755 "$DROPIN_DIR"
cat > "$DROPIN_DIR/20-live-mediamtx.conf" <<ENVUNIT
[Unit]
Wants=vwshub-mediamtx.service
After=vwshub-mediamtx.service

[Service]
EnvironmentFile=$API_ENV
ENVUNIT
chmod 0644 "$DROPIN_DIR/20-live-mediamtx.conf"
UNIT_TMP="$(mktemp)"
sed "s|@MEDIAMTX_BIN@|$MEDIAMTX_BIN|g" "$ROOT/deploy/vwshub-mediamtx.service.in" > "$UNIT_TMP"
install -o root -g root -m 0644 "$UNIT_TMP" /etc/systemd/system/vwshub-mediamtx.service
rm -f "$UNIT_TMP"

"$MEDIAMTX_BIN" --validate-conf=/etc/vwshub-mediamtx.yml >/dev/null
systemctl daemon-reload
systemctl enable --now vwshub-mediamtx.service
api_check() {
  VWSHUB_LIVE_MEDIAMTX_USER=vwshub-api \
  VWSHUB_LIVE_MEDIAMTX_PASSWORD="$API_PASSWORD" \
  python3 - <<'PYAPI'
import base64, os, urllib.request
user=os.environ["VWSHUB_LIVE_MEDIAMTX_USER"]
password=os.environ["VWSHUB_LIVE_MEDIAMTX_PASSWORD"]
request=urllib.request.Request(
    "http://127.0.0.1:19997/v3/paths/list",
    headers={"Authorization":"Basic "+base64.b64encode(f"{user}:{password}".encode()).decode()})
with urllib.request.urlopen(request, timeout=3) as response:
    if response.status != 200:
        raise SystemExit(1)
PYAPI
}
for attempt in $(seq 1 15); do
  if api_check >/dev/null 2>&1; then break; fi
  sleep 1
done
api_check || fail "VWSHub MediaMTX sidecar не отвечает на защищённый Control API."

log "Проверка Python-компиляции"
PYTHON_BIN="$APP_DIR/.venv/bin/python"
[[ -x "$PYTHON_BIN" ]] || PYTHON_BIN="$(command -v python3)"
"$PYTHON_BIN" -m py_compile "$APP_DIR/hub/media.py" "$APP_DIR/hub/live_mtx.py" "$APP_DIR/hub/workspace.py"

log "Запуск VWSHub"
if [[ "$WAS_ACTIVE" -eq 1 ]]; then
  systemctl start "$SERVICE"
  for attempt in $(seq 1 20); do
    if systemctl is-active --quiet "$SERVICE"; then break; fi
    sleep 1
  done
  systemctl is-active --quiet "$SERVICE" || fail "VWSHub не запустился; смотри journalctl -u $SERVICE."
  log "HTTP smoke test"
  PORT="${VWSHUB_PORT:-5000}"
  HTTP_CODE="$(curl --connect-timeout 2 --max-time 6 -sS -o /dev/null -w '%{http_code}' "http://127.0.0.1:$PORT/" || true)"
  printf 'VWSHub HTTP: %s\n' "${HTTP_CODE:-no response}"
  [[ "$HTTP_CODE" =~ ^(200|302|401)$ ]] || fail "Неожиданный HTTP-ответ VWSHub: ${HTTP_CODE:-no response}."
fi

ROLLBACK_NEEDED=0
trap - EXIT
log "Установка завершена"
printf 'VWSHub app:       %s\n' "$APP_DIR"
printf 'VWSHub service:   %s\n' "$SERVICE"
printf 'Private MediaMTX: 127.0.0.1:19997 API / 127.0.0.1:18554 RTSP\n'
printf 'Backup:           %s\n' "$BACKUP"
printf 'VWSHub status:    systemctl status %s\n' "$SERVICE"
printf 'MediaMTX status:  systemctl status vwshub-mediamtx\n'
echo "Существующий mediamtx.service и WVW не изменялись."
