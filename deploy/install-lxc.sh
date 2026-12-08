#!/usr/bin/env bash
set -Eeuo pipefail

APP_DIR="/opt/vwshub"
DATA_DIR="/var/lib/vwshub"
SERVICE_USER="vwshub"
SERVICE_GROUP="vwshub"
SERVICE_NAME="vwshub"
PORT="5000"
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

log() { printf '\n===== %s =====\n' "$*"; }
fail() { echo "ERROR: $*" >&2; exit 1; }

[[ "$EUID" -eq 0 ]] || fail "Запусти установщик от root: sudo ./deploy/install-lxc.sh"
[[ -f "$ROOT/app.py" && -f "$ROOT/requirements.txt" && -f "$ROOT/hub/core.py" && -f "$ROOT/ui/index.html" ]] || fail "Не найдены app.py, requirements.txt или hub/core.py. Распакуй полный архив, а не один hotfix overlay."

if command -v ss >/dev/null 2>&1 && ss -H -ltn "sport = :$PORT" | grep -q .; then
  ss -ltnp "sport = :$PORT" || true
  fail "Порт $PORT уже занят. Освободи его или измени PORT в deploy/install-lxc.sh и unit-файле."
fi

log "Установка системных зависимостей"
export DEBIAN_FRONTEND=noninteractive
apt-get update
apt-get install -y --no-install-recommends \
  ca-certificates curl ffmpeg iproute2 python3 python3-dev \
  python3-pip python3-venv build-essential

log "Создание системной учетной записи и каталогов"
if ! getent group "$SERVICE_GROUP" >/dev/null; then
  groupadd --system "$SERVICE_GROUP"
fi
if ! id "$SERVICE_USER" >/dev/null 2>&1; then
  useradd --system --gid "$SERVICE_GROUP" --home-dir "$DATA_DIR" \
    --no-create-home --shell /usr/sbin/nologin "$SERVICE_USER"
fi
install -d -o root -g root -m 0755 "$APP_DIR"
install -d -o "$SERVICE_USER" -g "$SERVICE_GROUP" -m 0750 "$DATA_DIR"

log "Размещение WVW 1.0.0"
cp -a "$ROOT/." "$APP_DIR/"
chown -R "$SERVICE_USER:$SERVICE_GROUP" "$APP_DIR"
chmod -R u=rwX,go=rX "$APP_DIR"

log "Создание Python окружения"
python3 -m venv "$APP_DIR/.venv"
"$APP_DIR/.venv/bin/python" -m pip install --upgrade pip setuptools wheel
"$APP_DIR/.venv/bin/python" -m pip install --upgrade -r "$APP_DIR/requirements.txt"

log "Установка systemd службы"
cat > "/etc/systemd/system/${SERVICE_NAME}.service" <<UNIT
[Unit]
Description=WVW 1.0.0
Wants=network-online.target
After=network-online.target

[Service]
Type=simple
User=${SERVICE_USER}
Group=${SERVICE_GROUP}
WorkingDirectory=${APP_DIR}
Environment=PYTHONUNBUFFERED=1
Environment=VWSHUB_DATA_DIR=${DATA_DIR}
Environment=COOKIE_SECURE=0
ExecStart=${APP_DIR}/.venv/bin/python ${APP_DIR}/app.py
Restart=on-failure
RestartSec=5
TimeoutStartSec=90
TimeoutStopSec=30
UMask=0077
NoNewPrivileges=true
PrivateTmp=true
ProtectHome=true
ProtectSystem=strict
ReadWritePaths=${APP_DIR} ${DATA_DIR} /tmp
RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6

[Install]
WantedBy=multi-user.target
UNIT

systemctl daemon-reload
systemctl enable --now "${SERVICE_NAME}.service"

log "Проверка запуска"
sleep 2
if ! systemctl is-active --quiet "${SERVICE_NAME}.service"; then
  systemctl status "${SERVICE_NAME}.service" --no-pager -l || true
  journalctl -u "${SERVICE_NAME}.service" -n 100 --no-pager || true
  fail "VWSHub не запустился. Передай журнал службы для анализа."
fi

HTTP_CODE="$(curl --connect-timeout 3 --max-time 10 -sS -o /dev/null -w '%{http_code}' "http://127.0.0.1:${PORT}/" || true)"
printf 'HTTP status: %s\n' "${HTTP_CODE:-no response}"

log "Установка завершена"
printf 'VWSHub:       http://%s:%s/\n' "$(hostname -I | awk '{print $1}')" "$PORT"
printf 'Service:      systemctl status %s\n' "$SERVICE_NAME"
printf 'Live logs:    journalctl -u %s -f\n' "$SERVICE_NAME"
printf 'Data:         %s\n' "$DATA_DIR"
printf 'Application:  %s\n' "$APP_DIR"
echo "Создай первого администратора локально или через SSH-туннель на 127.0.0.1:5000. Стандартного логина и пароля нет."
