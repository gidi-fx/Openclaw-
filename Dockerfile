# GIDIX OpenClaw - OpenClaw-style gateway for Render (Docker + Kali tools + HexStrike MCP)
FROM node:22-slim

USER root

ARG INSTALL_HEXSTRIKE=1
ARG INSTALL_BROWSER=1
ARG OPENCLAW_SKILLS_REF=main

ENV NODE_ENV=production \
    PLAYWRIGHT_BROWSERS_PATH=/ms-playwright \
    OPENCLAW_DATA_DIR=/data \
    OPENCLAW_SKILLS_DIR=/app/skills \
    HEXSTRIKE_DIR=/opt/hexstrike \
    HEXSTRIKE_SERVER_URL=http://127.0.0.1:8888 \
    PORT=3000 \
    PIP_DISABLE_PIP_VERSION_CHECK=1

# Base tools, then the Kali security tools that Debian packages.
# Each tool is installed on its own: one missing package does not stop the build.
RUN set -eux; \
    apt-get update; \
    apt-get install -y --no-install-recommends \
      ca-certificates curl wget git python3 python3-pip python3-dev \
      build-essential libffi-dev libssl-dev \
      net-tools dnsutils whois socat tcpdump netcat-traditional; \
    for pkg in nmap nikto gobuster whatweb dnsenum dnsrecon dirb ffuf wfuzz sqlmap \
      hydra medusa john hashcat smbclient enum4linux nbtscan sslscan wafw00f \
      traceroute iputils-ping exploitdb seclists python3-impacket masscan \
      samba-common-bin snmp ldap-utils wapiti testssl.sh; do \
      apt-get install -y --no-install-recommends "$pkg" \
        || echo "WARN: $pkg is not packaged for this Debian release"; \
    done; \
    rm -rf /var/lib/apt/lists/*

WORKDIR /app

# App dependencies first, so a code change does not reinstall them.
COPY package*.json ./
RUN npm install --omit=dev --no-audit --no-fund

# Gateway server and dashboard.
COPY . .

# Upstream OpenClaw skills (MIT). The agent lists these and can read them.
RUN git clone --depth 1 --filter=blob:none --sparse --branch "${OPENCLAW_SKILLS_REF}" \
      https://github.com/openclaw/openclaw.git /tmp/openclaw \
 && cd /tmp/openclaw && git sparse-checkout set skills \
 && mkdir -p /app/skills && cp -R /tmp/openclaw/skills/. /app/skills/ \
 && rm -rf /tmp/openclaw

# HexStrike AI MCP (MIT). Installed at build time; falls back to slim core deps (skipping heavy optional libs like angr/ailment) if full requirements.txt fails.
RUN if [ "$INSTALL_HEXSTRIKE" = "1" ]; then \
      git clone --depth 1 https://github.com/0x4m4/hexstrike-ai.git /opt/hexstrike \
      && rm -f /opt/hexstrike/DEPS_FAILED \
      && ( \
        python3 -m pip install --no-cache-dir --prefer-binary --default-timeout=120 --retries 5 --break-system-packages \
          -r /opt/hexstrike/requirements.txt \
        || ( \
          echo "Full requirements.txt failed; installing filtered requirements + core MCP deps..." \
          && grep -viE '^(angr|ailment|cle|archinfo|pyvex|claripy|z3-solver|mitmproxy|pwntools|selenium|webdriver-manager|pyghidra|capstone|keystone-engine|unicorn|ropper|r2pipe)([<>=!~ ]|$)' /opt/hexstrike/requirements.txt > /tmp/hexstrike-slim-reqs.txt || true \
          && python3 -m pip install --no-cache-dir --prefer-binary --default-timeout=120 --retries 5 --break-system-packages \
            -r /tmp/hexstrike-slim-reqs.txt || true \
          && python3 -m pip install --no-cache-dir --prefer-binary --default-timeout=120 --retries 5 --break-system-packages \
            "mcp>=1.0.0" "fastmcp>=0.4.0" "flask>=3.0.0" "requests>=2.31.0" "beautifulsoup4>=4.12.0" \
            "psutil>=5.9.0" "fastapi>=0.110.0" "uvicorn>=0.27.0" "pydantic>=2.0.0" "aiohttp>=3.9.0" \
            "colorama>=0.4.6" "pyyaml>=6.0" "lxml>=5.0.0" \
          && rm -f /tmp/hexstrike-slim-reqs.txt \
        ) \
      ) \
      && if ! python3 -c "import mcp, fastmcp, flask, requests, bs4, psutil" >/tmp/hexstrike-import-err.log 2>&1; then \
           cp /tmp/hexstrike-import-err.log /opt/hexstrike/DEPS_FAILED; \
         fi \
      && rm -f /tmp/hexstrike-import-err.log; \
    else \
      mkdir -p /opt/hexstrike; \
    fi

# Chromium for the browser tool. Large, so it can be turned off at build time.
RUN if [ "$INSTALL_BROWSER" = "1" ]; then \
      npx playwright install --with-deps chromium; \
    fi

RUN mkdir -p /data /data/workspace /data/screenshots /data/skills

VOLUME ["/data"]

EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=25s --retries=3 \
  CMD curl -fsS http://127.0.0.1:${PORT:-3000}/health || exit 1

CMD ["node", "server/index.js"]
