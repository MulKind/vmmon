#!/bin/sh
# VMMon Agent idempotent POSIX sh installer
set -eu

INSTALL_DIR="/opt/vmmon-agent"
CONFIG_DIR="/etc/vmmon-agent"
CONFIG_FILE="${CONFIG_DIR}/config.json"
SERVICE_FILE="/etc/systemd/system/vmmon-agent.service"

SCRIPT_DIR="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"

if [ "$(id -u)" -ne 0 ]; then
    echo "Error: install.sh must be run as root (use sudo)." >&2
    exit 1
fi

# 1. Ensure python3 is installed across mainstream Linux distributions
if ! command -v python3 >/dev/null 2>&1; then
    echo "python3 not found, attempting to install via system package manager..." >&2
    if command -v apt-get >/dev/null 2>&1; then
        export DEBIAN_FRONTEND=noninteractive
        apt-get update -y >&2 && apt-get install -y python3 >&2
    elif command -v dnf >/dev/null 2>&1; then
        dnf install -y python3 >&2
    elif command -v yum >/dev/null 2>&1; then
        yum install -y python3 >&2
    elif command -v apk >/dev/null 2>&1; then
        apk add --no-cache python3 >&2
    elif command -v zypper >/dev/null 2>&1; then
        zypper --non-interactive install python3 >&2
    elif command -v pacman >/dev/null 2>&1; then
        pacman -Sy --noconfirm python >&2
    fi
fi

if ! command -v python3 >/dev/null 2>&1; then
    echo "Error: python3 is required but could not be found or installed." >&2
    exit 1
fi

PYTHON_BIN="$(command -v python3)"

# 2. Locate source vmmon_agent.py
AGENT_SRC=""
if [ "${1:-}" != "" ]; then
    if [ -d "$1" ] && [ -f "$1/vmmon_agent.py" ]; then
        AGENT_SRC="$1/vmmon_agent.py"
    elif [ -f "$1" ]; then
        AGENT_SRC="$1"
    else
        echo "Error: specified path '$1' does not contain vmmon_agent.py" >&2
        exit 1
    fi
elif [ -f "${SCRIPT_DIR}/vmmon_agent.py" ]; then
    AGENT_SRC="${SCRIPT_DIR}/vmmon_agent.py"
else
    echo "Error: vmmon_agent.py not found in ${SCRIPT_DIR}" >&2
    exit 1
fi

# 3. Install agent binary to /opt/vmmon-agent/
mkdir -p "${INSTALL_DIR}"
if [ "$(cd -- "$(dirname -- "${AGENT_SRC}")" && pwd)/$(basename -- "${AGENT_SRC}")" != "${INSTALL_DIR}/vmmon_agent.py" ]; then
    cp -f "${AGENT_SRC}" "${INSTALL_DIR}/vmmon_agent.py"
fi
chmod 0755 "${INSTALL_DIR}/vmmon_agent.py"

# 4. Create or validate config (/etc/vmmon-agent/config.json, mode 0600)
# Optional 2nd arg (or VMMON_PORT) sets the initial port on first install; existing config keeps its port.
AGENT_PORT="${2:-${VMMON_PORT:-}}"
mkdir -p "${CONFIG_DIR}"
chmod 0700 "${CONFIG_DIR}"
if [ -n "${AGENT_PORT}" ]; then
    case "${AGENT_PORT}" in
        *[!0-9]*|"")
            echo "Error: invalid agent port '${AGENT_PORT}' (must be 1..65535)." >&2
            exit 1
            ;;
    esac
    if [ "${AGENT_PORT}" -lt 1 ] || [ "${AGENT_PORT}" -gt 65535 ]; then
        echo "Error: invalid agent port '${AGENT_PORT}' (must be 1..65535)." >&2
        exit 1
    fi
    TOKEN="$("${PYTHON_BIN}" "${INSTALL_DIR}/vmmon_agent.py" --config "${CONFIG_FILE}" --port "${AGENT_PORT}" --print-token)"
else
    TOKEN="$("${PYTHON_BIN}" "${INSTALL_DIR}/vmmon_agent.py" --config "${CONFIG_FILE}" --print-token)"
fi
chmod 0600 "${CONFIG_FILE}"

# 5. Install systemd unit (use detected PYTHON_BIN instead of hardcoding /usr/bin/python3)
if [ -f "${SCRIPT_DIR}/vmmon-agent.service" ]; then
    sed "s|^ExecStart=/usr/bin/python3 |ExecStart=${PYTHON_BIN} |" "${SCRIPT_DIR}/vmmon-agent.service" > "${SERVICE_FILE}"
else
    cat > "${SERVICE_FILE}" <<EOF
[Unit]
Description=VMMon Server Monitoring and Service Discovery Agent
Documentation=https://github.com/MulKind/vmmon
After=network.target docker.service
Wants=network.target

[Service]
Type=simple
User=root
Group=root
WorkingDirectory=/opt/vmmon-agent
ExecStart=${PYTHON_BIN} /opt/vmmon-agent/vmmon_agent.py --config /etc/vmmon-agent/config.json
Restart=always
RestartSec=3
StandardOutput=journal
StandardError=journal
SyslogIdentifier=vmmon-agent
Environment="PYTHONUNBUFFERED=1"

NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=full
ProtectHome=read-only
ProtectControlGroups=true
ProtectKernelTunables=true
ProtectKernelModules=true
RestrictRealtime=true
RestrictSUIDSGID=true
LockPersonality=true
MemoryMax=150M
CPUQuota=25%
OOMScoreAdjust=-200

[Install]
WantedBy=multi-user.target
EOF
fi
chmod 0644 "${SERVICE_FILE}"

# 6. Reload systemd and enable/restart service (detect non-systemd hosts like Alpine/containers cleanly)
if ! command -v systemctl >/dev/null 2>&1 || [ ! -d /run/systemd/system ]; then
    echo "Error: systemd is not active on this host (installed binary & config at ${INSTALL_DIR} and ${CONFIG_FILE})." >&2
    echo "Start manually or via your init system: ${PYTHON_BIN} ${INSTALL_DIR}/vmmon_agent.py --config ${CONFIG_FILE}" >&2
    exit 1
fi
systemctl daemon-reload
systemctl enable --now vmmon-agent >/dev/null 2>&1 || systemctl enable vmmon-agent >/dev/null 2>&1
systemctl restart vmmon-agent

# 7. Wait up to 10s for /api/v1/health
HEALTH_OK=0
i=0
while [ "$i" -lt 20 ]; do
    if "${PYTHON_BIN}" - "${CONFIG_FILE}" <<'PYEOF' >/dev/null 2>&1
import json, sys, urllib.request
cfg_path = sys.argv[1]
with open(cfg_path, "r", encoding="utf-8") as f:
    cfg = json.load(f)
host = cfg.get("listen") or "127.0.0.1"
if host in ("0.0.0.0", "::"):
    host = "127.0.0.1"
port = int(cfg.get("port") or 9527)
url = "http://{}:{}/api/v1/health".format(host, port)
resp = urllib.request.urlopen(url, timeout=1.5)
data = json.loads(resp.read().decode("utf-8"))
sys.exit(0 if data.get("ok") is True else 1)
PYEOF
    then
        HEALTH_OK=1
        break
    fi
    sleep 0.5 2>/dev/null || sleep 1
    i=$((i + 1))
done

if [ "${HEALTH_OK}" -ne 1 ]; then
    echo "Error: vmmon-agent failed health check within 10s" >&2
    systemctl status vmmon-agent --no-pager >&2 || true
    exit 1
fi

printf 'VMMON_TOKEN=%s\n' "${TOKEN}"
