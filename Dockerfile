# GIDIX OpenClaw - OpenClaw-style gateway for Render
# Node 24.22.1 satisfies the current OpenClaw engine range (>=24.16.0 <25).
FROM node:24.22.1-slim

ARG INSTALL_HEXSTRIKE=1
ARG INSTALL_BROWSER=1
ARG OPENCLAW_SKILLS_REF=main

ENV NODE_ENV=production \
    PLAYWRIGHT_BROWSERS_PATH=/ms-playwright \
    OPENCLAW_DATA_DIR=/data \
    OPENCLAW_SKILLS_DIR=/app/skills \
    HEXSTRIKE_DIR=/opt/hexstrike \
    HEXSTRIKE_SERVER_URL=http://127.0.0.1:8888 \
    PORT=8080 \
    PIP_DISABLE_PIP_VERSION_CHECK=1

# Base tools, then the Kali security tools that Debian packages.
# Each tool is installed on its own: one missing package does not stop the build.
RUN set -eux; \
    apt-get update; \
    apt-get install -y --no-install-recommends \
      ca-certificates curl wget git tini gosu python3 python3-pip \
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
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund

# Gateway server and dashboard.
COPY server ./server
COPY public ./public
COPY custom-config ./custom-config

# Upstream OpenClaw skills (MIT). The agent lists these and can read them.
RUN git clone --depth 1 --filter=blob:none --sparse --branch "${OPENCLAW_SKILLS_REF}" \
      https://github.com/openclaw/openclaw.git /tmp/openclaw \
 && cd /tmp/openclaw && git sparse-checkout set skills \
 && mkdir -p /app/skills && cp -R /tmp/openclaw/skills/. /app/skills/ \
 && rm -rf /tmp/openclaw

# HexStrike AI MCP (MIT). It is not on PyPI, so it is cloned from source.
RUN if [ "$INSTALL_HEXSTRIKE" = "1" ]; then \
      git clone --depth 1 https://github.com/0x4m4/hexstrike-ai.git /opt/hexstrike \
      && (python3 -m pip install --no-cache-dir --break-system-packages \
            -r /opt/hexstrike/requirements.txt \
          || echo "hexstrike python dependencies failed; security tools disabled" > /opt/hexstrike/DEPS_FAILED); \
    else \
      mkdir -p /opt/hexstrike; \
    fi

# Chromium for the browser tool. Large, so it can be turned off at build time.
RUN if [ "$INSTALL_BROWSER" = "1" ]; then \
      npx playwright install --with-deps chromium; \
    fi

# Entrypoint fixes disk ownership, then drops root.
COPY docker-entrypoint.sh /usr/local/bin/docker-entrypoint.sh
RUN chmod +x /usr/local/bin/docker-entrypoint.sh \
 && mkdir -p /data /data/workspace /data/screenshots /data/skills \
 && chown -R node:node /app /data

VOLUME ["/data"]
EXPOSE 8080 10000

HEALTHCHECK --interval=30s --timeout=5s --start-period=25s --retries=3 \
  CMD curl -fsS http://127.0.0.1:${PORT:-8080}/health || exit 1

ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/docker-entrypoint.sh"]
CMD ["node", "server/index.js"]
