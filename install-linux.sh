#!/usr/bin/env bash
# WVW 1.0.0 — Debian/Ubuntu installer (amd64/arm64).
# Ubuntu 22.04: builds official CPython 3.11 into /opt, without a PPA.
# Usage: sudo bash install-linux.sh [app-dir] [data-dir]
set -Eeuo pipefail

say() { printf '\n[WVW] %s\n' "$*"; }
die() { printf '\n[WVW] ОШИБКА: %s\n' "$*" >&2; exit 1; }

[[ $(id -u) == 0 ]] || die 'Запустите установщик от root: sudo bash install-linux.sh'
command -v apt-get >/dev/null 2>&1 || die 'Этот установщик предназначен для Debian/Ubuntu с apt.'

script_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
if [[ -f "$script_dir/app.py" && -d "$script_dir/wvw" ]]; then
  source_root=$script_dir
elif [[ -f "$script_dir/../app.py" && -d "$script_dir/../wvw" ]]; then
  source_root=$(cd -- "$script_dir/.." && pwd)
else
  die "Не найден каталог WVW рядом с установщиком: $script_dir"
fi
app_dir=${1:-/opt/wvw}
data_dir=${2:-/var/lib/wvw}
[[ $app_dir =~ ^/[a-zA-Z0-9_./-]+$ && $data_dir =~ ^/[a-zA-Z0-9_./-]+$ ]] || die 'Укажите абсолютные пути без пробелов и специальных символов.'
app_dir=$(realpath -m -- "$app_dir")
data_dir=$(realpath -m -- "$data_dir")
[[ $app_dir == /*/* && $data_dir == /*/* && $app_dir != "$data_dir" ]] || die 'Каталоги приложения и данных должны быть отдельными абсолютными путями.'
[[ -f "$source_root/app.py" && -d "$source_root/wvw" ]] || die "Не найден исходный каталог WVW: $source_root"

case $(uname -m) in
  x86_64) media_platform=linux_amd64 ;;
  aarch64|arm64) media_platform=linux_arm64 ;;
  *) die 'Поддерживаются только архитектуры amd64 и arm64.' ;;
esac

. /etc/os-release
os_id=${ID:-unknown}
os_version=${VERSION_ID:-unknown}

say 'Шаг 1/7. Установка системных зависимостей'
apt-get update
DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
  ca-certificates ffmpeg python3

# Use the distribution Python when it is new enough. Never replace /usr/bin/python3.
find_supported_python() {
  local candidate
  for candidate in python3 python3.13 python3.12 python3.11; do
    if command -v "$candidate" >/dev/null 2>&1 && \
       "$candidate" -c 'import sys; raise SystemExit(0 if sys.version_info >= (3,11) else 1)' >/dev/null 2>&1; then
      command -v "$candidate"
      return 0
    fi
  done
  return 1
}

PYTHON_BIN=$(find_supported_python || true)

# Ubuntu 22.04 ships Python 3.10. Do not rely on third-party PPAs or on
# architecture-specific .deb builds: compile the official PSF source release
# into an isolated /opt prefix, without changing /usr/bin/python3.
install_python311_from_source() {
  local version='3.11.18'
  local prefix="/opt/wvw-python/$version"
  local source_url="https://www.python.org/ftp/python/$version/Python-$version.tar.xz"
  local source_sha='9120e0a653868f6e3698d36cdd99e5a58903ec9469e448f21d98f7b16d8fa290'
  if [[ -x "$prefix/bin/python3.11" ]] && \
     "$prefix/bin/python3.11" -c 'import sys; raise SystemExit(0 if sys.version_info >= (3,11) else 1)' >/dev/null 2>&1; then
    PYTHON_BIN="$prefix/bin/python3.11"
    return 0
  fi

  say "Python 3.11 не найден в APT для этой системы. Собираю официальный CPython $version из исходников."
  DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
    build-essential curl xz-utils pkg-config \
    libssl-dev zlib1g-dev libbz2-dev libreadline-dev libsqlite3-dev \
    libffi-dev liblzma-dev libncursesw5-dev libgdbm-dev \
    libgdbm-compat-dev libnss3-dev libexpat1-dev uuid-dev

  # Build in a subshell so its EXIT trap only removes this temporary directory.
  compile_python311() (
    set -Eeuo pipefail
    local build_dir archive jobs mem_kb cpu_count
    build_dir=$(mktemp -d /tmp/wvw-python311-build.XXXXXX)
    trap 'rm -rf -- "$build_dir"' EXIT
    archive="$build_dir/Python-$version.tar.xz"

    curl --fail --location --retry 3 --connect-timeout 20 "$source_url" -o "$archive"
    printf '%s  %s\n' "$source_sha" "$archive" | sha256sum --check --status || \
      die 'SHA-256 архива Python не совпадает. Сборка отменена.'
    tar -xJf "$archive" -C "$build_dir"
    cd -- "$build_dir/Python-$version"
    ./configure --prefix="$prefix" --with-ensurepip=install --with-openssl=/usr

    cpu_count=$(nproc 2>/dev/null || printf '1')
    mem_kb=$(awk '/MemTotal:/ {print $2}' /proc/meminfo 2>/dev/null || printf '0')
    # Limit compiler parallelism on small CCTV/VMS servers to avoid OOM.
    if (( mem_kb > 0 && mem_kb < 2500000 )); then
      jobs=1
    elif (( mem_kb > 0 && mem_kb < 6000000 )); then
      jobs=2
    else
      jobs=$cpu_count
      (( jobs > 4 )) && jobs=4
      (( jobs < 1 )) && jobs=1
    fi
    say "Компиляция CPython: потоков $jobs; системный Python останется без изменений."
    make -j"$jobs"
    make altinstall
    "$prefix/bin/python3.11" -c 'import ssl, sqlite3, bz2, lzma, ctypes, sys; assert sys.version_info >= (3,11); print("[WVW] Собран CPython", sys.version.split()[0])'
  )
  compile_python311
  PYTHON_BIN="$prefix/bin/python3.11"
}

if [[ -z $PYTHON_BIN ]]; then
  if [[ $os_id == ubuntu && $os_version == 22.04 ]]; then
    install_python311_from_source
  else
    die "Нужен Python 3.11+. Сейчас ОС: ${PRETTY_NAME:-$os_id $os_version}. Установите Python 3.11+ или используйте Ubuntu 22.04, где установщик соберёт его автоматически."
  fi
fi
"$PYTHON_BIN" -c 'import sys; print("[WVW] Используется", sys.version.split()[0], "из", sys.executable); assert sys.version_info >= (3,11)'
py_minor=$("$PYTHON_BIN" -c 'import sys; print(f"{sys.version_info.major}.{sys.version_info.minor}")')
say "Проверяю поддержку виртуального окружения для Python $py_minor"
# The distro package is only needed for distro-managed Python. A CPython
# built with ensurepip already provides venv/ensurepip without system packages.
if ! "$PYTHON_BIN" -c 'import venv, ensurepip' >/dev/null 2>&1; then
  DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends "python${py_minor}-venv"
fi
test_venv=$(mktemp -d)
if ! "$PYTHON_BIN" -m venv "$test_venv/check"; then
  rm -rf -- "$test_venv"
  die "Не удалось создать venv для $PYTHON_BIN. Проверьте пакет python${py_minor}-venv."
fi
rm -rf -- "$test_venv"

say 'Шаг 2/7. Подготовка каталогов и виртуального окружения'
mkdir -p -- "$app_dir" "$data_dir"
cd -- "$app_dir"
if [[ -x .venv/bin/python ]] && ! .venv/bin/python -c 'import sys; raise SystemExit(0 if sys.version_info >= (3,11) else 1)' >/dev/null 2>&1; then
  say 'Обнаружено старое виртуальное окружение Python ниже 3.11; пересоздаю только .venv.'
  rm -rf -- .venv
fi
if [[ ! -x .venv/bin/python ]]; then
  "$PYTHON_BIN" -m venv .venv
fi

say 'Шаг 3/7. Установка Python-зависимостей WVW'
.venv/bin/python -m pip install --disable-pip-version-check --upgrade pip setuptools wheel
.venv/bin/python -m pip install --disable-pip-version-check -r "$source_root/requirements.txt"
.venv/bin/python -c 'import flask, cryptography, waitress; print("[WVW] Основные Python-зависимости установлены.")'

say 'Шаг 4/7. Остановка только службы wvw.service (если она уже существует)'
service_was_active=0
if command -v systemctl >/dev/null 2>&1 && systemctl is-active --quiet wvw.service; then
  service_was_active=1
  systemctl stop wvw.service
fi

say 'Шаг 5/7. Копирование приложения'
cd -- "$source_root"
"$PYTHON_BIN" -m wvw.installation stage --source "$source_root" --root "$app_dir"
cd -- "$app_dir"

say 'Шаг 6/7. Загрузка MediaMTX и первичная настройка'
.venv/bin/python -m wvw.installation media --root "$app_dir" --platform "$media_platform"
umask 077
.venv/bin/python -m wvw.installation configure --root "$app_dir" --data "$data_dir" --platform "$media_platform"
printf '#!/usr/bin/env bash\nset -e\ncd -- "%s"\nexec "%s/.venv/bin/python" -m wvw.service_runtime --config "%s/installation.json"\n' "$app_dir" "$app_dir" "$data_dir" > "$app_dir/start-wvw.sh"
chmod 755 "$app_dir/start-wvw.sh"

say 'Шаг 7/7. Регистрация службы systemd'
service_choice=''
if [[ -r /dev/tty ]]; then
  read -r -p 'Установить и запустить WVW как службу wvw.service? [Y/n] ' service_choice </dev/tty || true
fi
if [[ ! $service_choice =~ ^([nN]|[nN][oO]|нет)$ ]]; then
  command -v systemctl >/dev/null 2>&1 || die 'Для службы требуется systemd. Ручной запуск: start-wvw.sh'
  id -u wvw >/dev/null 2>&1 || useradd --system --home-dir "$data_dir" --shell /usr/sbin/nologin wvw
  chown -R wvw:wvw "$app_dir" "$data_dir"
  chmod 700 "$data_dir"
  cat > /etc/systemd/system/wvw.service <<EOF_UNIT
[Unit]
Description=WVW Video Workspace and dedicated MediaMTX
After=network-online.target
Wants=network-online.target
[Service]
Type=simple
User=wvw
Group=wvw
WorkingDirectory=$app_dir
ExecStart=$app_dir/.venv/bin/python -m wvw.service_runtime --config $data_dir/installation.json
Restart=on-failure
RestartSec=10
TimeoutStopSec=35
KillMode=control-group
UMask=0077
NoNewPrivileges=true
[Install]
WantedBy=multi-user.target
EOF_UNIT
  systemctl daemon-reload
  systemctl enable --now wvw.service
  systemctl --no-pager --full status wvw.service || true
else
  echo "Автозапуск пропущен. Ручной запуск: sudo $app_dir/start-wvw.sh"
  if (( service_was_active )); then
    echo 'Предыдущая служба была остановлена перед обновлением. Запустите её вручную после проверки.' >&2
  fi
fi

say 'Установка WVW 1.0.0 завершена.'
echo "Приложение: $app_dir"
echo "Данные:     $data_dir"
echo 'Системный /usr/bin/python3 не изменялся.'
echo 'Порт веб-интерфейса и сетевой доступ задаются в первичной настройке WVW.'
echo 'MediaMTX устанавливается в каталог приложения; системная служба mediamtx не меняется.'
