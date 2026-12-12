# GIDIX OpenClaw — Full Clone for Render

An OpenClaw-style AI gateway that runs on Render.com. It starts with **zero AI keys** in demo mode and gets a brain when you paste any provider key in the dashboard. It ships the OpenClaw skills library, Kali security tools, HexStrike MCP, five chat channels, and optional Postgres storage.

[![Deploy to Render](https://render.com/images/deploy-to-render-button.svg)](https://render.com/deploy?repo=https://github.com/YOUR_GITHUB_USER/gidix-openclaw)

> Replace `YOUR_GITHUB_USER` in the button link after you push this repo. The button deploys the blueprint in `render.yaml`.

---

## Deploy in 6 steps

1. **Push this repo to GitHub**, then click **Deploy to Render** above (or Render → New → Blueprint). No keys and no gateway token are needed.
2. **Wait for the Docker build.** It installs Node dependencies, the security tools, the OpenClaw skills and HexStrike. First build takes several minutes.
3. **Open** `https://your-app.onrender.com`. The dashboard opens directly. There is no token and no login.
4. **Add a key:** Settings → AI Providers → paste a key → **Test** → **Save**. OpenRouter is recommended: one key opens many models. Free key: [openrouter.ai/keys](https://openrouter.ai/keys).
5. **Connect a channel:** Channels → WhatsApp → **Connect WhatsApp** → scan the QR code. Telegram, Discord and Slack use bot tokens pasted in the same page and saved by the app.
6. **Chat or scan.** Send a message from any channel, or open Tools and run `nmap`, `nikto`, `whatweb`, `ffuf`, `sqlmap` and more against a target you own.

---

## Demo mode (no keys)

Without a key the gateway does **not** crash and does **not** exit:

- `GET /health` → `200 {"status":"demo","message":"Add AI key"}`
- `POST /api/chat` → `⚠️ No AI key set. Go to Settings > AI Providers to add Anthropic/OpenAI/Gemini/OpenRouter/Groq key to activate.`
- The dashboard, channels, sessions, cron, tools, skills and MCP settings all work.
- Startup log: `[DEMO MODE] No AI keys - Dashboard still works, add key in Config`

Provider priority when several keys exist: **OpenRouter → Groq → Anthropic → OpenAI → Gemini → Ollama**.

---

## What is included

| Area | Detail |
| --- | --- |
| Access | Open gateway. No `OPENCLAW_GATEWAY_TOKEN`, no cookie, no Bearer check. `/health` and all `/api` routes answer without a token. |
| Dashboard | Dark UI. Sidebar: Chat, Overview, Channels, Instances, Sessions, Usage, Cron Jobs, Agents, Skills, Tools, Settings. Mobile layout. Yellow demo banner. |
| Storage | If `DATABASE_URL` is set, config, sessions, bot tokens and installed skills go to Postgres (auto-migration on boot). Otherwise the data folder is used. The app boots with no database. |
| AI providers | OpenRouter, Anthropic, OpenAI, Google Gemini, Groq, Ollama. Keys stay in the backend and are masked in the UI. Test button per provider. |
| Models | Per-session switch with `/model gpt-4o`, `/model claude-sonnet-4-5`, `/model gemini`, `/model openrouter/auto`, `/model reset`. |
| Native tools | `shell`, `read_file`, `write_file`, `list_files`, `http_fetch`, `memory_set`, `memory_get`, `browser_open` (Playwright). |
| Kali tools | `nmap`, `nikto`, `gobuster`, `ffuf`, `whatweb`, `dirb`, `wfuzz`, `sqlmap`, `dnsenum`, `dig`, `whois`, `host`, plus `hydra`, `john`, `hashcat`, `netcat`, `socat`, `tcpdump` for shell use. Green/red dot per tool. Run button opens a target modal and prints to a terminal view. |
| HexStrike MCP | 100+ security tools over MCP stdio. Settings → MCP Servers has the on/off switch, Connected/Disconnected status, a **Connect HexStrike** button and the loaded tool list. |
| Custom MCP servers | Add any MCP server from Settings → MCP Servers with command, JSON args and JSON env. Remove when you no longer need it. |
| Channels | WhatsApp (Baileys QR), Telegram (bot token), Discord (bot token), Slack (events + slash command), WebChat, raw WebSocket. Bots are added and removed in the app, not in Render env. |
| Sessions | One shared session `agent:main:main` for every channel, plus extra dashboard sessions. Messages, tool trace, tokens and cost are stored. |
| Cron | 5-field cron in UTC, run now, pause/resume, result history. |
| Skills | 53 skills copied from the upstream OpenClaw repo at build time. Install any skill from a GitHub URL, enable/disable and uninstall from the Skills page. |
| Instances | Gateway process, HexStrike, database, channel workers, provider, host memory and data folder. |

---

## Provider settings

Settings → AI Providers has one input per provider. All are optional. Fields are password inputs and are masked after save.

| Provider | Env var | Default model |
| --- | --- | --- |
| OpenRouter | `OPENROUTER_API_KEY` | `openrouter/auto` |
| Groq | `GROQ_API_KEY` | `llama-3.3-70b-versatile` |
| Anthropic | `ANTHROPIC_API_KEY` | `claude-sonnet-4-5` |
| OpenAI | `OPENAI_API_KEY` | `gpt-4o` |
| Google Gemini | `GEMINI_API_KEY` | `gemini-2.0-flash` |
| Ollama | `OLLAMA_BASE_URL` | `llama3` |

- **Test** sends a tiny real request and shows ✓ or the provider error.
- **Default provider** selects the provider for new chats.
- **Ollama** needs a public URL on Render. `127.0.0.1:11434` is not reachable from Render.

---

## Security tools and MCP

The image installs the Kali tools that Debian packages. Each package is installed on its own, so a missing package does not stop the build. `burpsuite` is **not** in the Debian repos; add it yourself if you need it.

Settings → MCP Servers:

- **HexStrike MCP** card: on/off switch, Connected/Disconnected badge, **Connect HexStrike** button, loaded tool list.
- **Kali tools detected**: green dot when the binary exists in the image.
- **Custom MCP server** form: name, command, args JSON, env JSON.

Your saved config lives in `mcp.json` in the data folder (or in Postgres):

```json
{
  "mcpServers": {
    "hexstrike": {
      "command": "python3",
      "args": ["/opt/hexstrike/hexstrike_mcp.py", "--server", "http://127.0.0.1:8888"],
      "enabled": true
    }
  }
}
```

Two corrections to the common HexStrike setup:

- `hexstrike-ai` is **not** on PyPI, so the Dockerfile clones `github.com/0x4m4/hexstrike-ai` and installs its requirements.
- The HexStrike server listens on port **8888**, not 8000. The URL is configurable in `server/mcp.js` and with `HEXSTRIKE_SERVER_URL`.

Tools page: every Kali tool and every loaded MCP tool has a **Run** button. Enter the target, press Run, and the output appears in a terminal-style panel. Targets are checked (host, IP, CIDR or http/https URL); shell characters are rejected. There is **no domain allowlist**.

> Run these tools only on systems you own or have written permission to test.

---

## Postgres (optional)

Add a Render Postgres and set `DATABASE_URL` to its internal URL. On boot the gateway runs this migration:

- `openclaw_config` (key, value)
- `openclaw_sessions` (id, data)
- `whatsapp_auth`
- `bot_tokens`
- `installed_skills`

If `DATABASE_URL` is missing, unreachable or expired (Render free Postgres expires after 90 days), the gateway logs a warning and uses the data folder. It never crashes.

---

## Channels

| Channel | What you need |
| --- | --- |
| WhatsApp | Click Connect, then scan the QR code. The login is stored in the data folder (`whatsapp-auth`). Log out removes it. |
| Telegram | Bot token from [@BotFather](https://t.me/BotFather). Long polling starts after save. **Remove bot** clears the token. |
| Discord | Bot token from the Developer Portal. Enable **Message Content Intent**. In servers, mention the bot. |
| Slack | Bot token (`chat:write`, `app_mentions:read`), signing secret, Events URL `https://YOUR-APP.onrender.com/api/channels/slack/events`, slash command URL `.../api/channels/slack/command`. |
| WebChat | Built into the Chat page. |
| WebSocket | `wss://YOUR-APP.onrender.com/gateway` (no token). Send `{"type":"chat","text":"hi"}`. |

Every channel answers with the same `agent:main:main` session, so context carries across apps.

> Channels stay online only while the Render service is awake. On the free plan it sleeps after ~15 minutes without traffic. The gateway pings its own `/health` every 14 minutes to delay sleep.

---

## Render free tier: the real limits

The blueprint uses `plan: free` and **no disk**, because Render persistent disks need a paid instance type.

- **Sleep:** a free web service sleeps after ~15 minutes without HTTP traffic. WhatsApp/Discord/Telegram stop while asleep and cron does not fire. The next request wakes it (cold start ~1 minute).
- **No persistence:** `/data` is container storage. Settings and chats survive normal restarts but are lost on a redeploy. Use Render Postgres (`DATABASE_URL`) or the Starter plan with a disk.
- **Memory:** 512 MB. HexStrike plus Chromium can be too heavy. Set the Docker build args `INSTALL_BROWSER=0` and/or `INSTALL_HEXSTRIKE=0` to make the image smaller.
- **Build:** security tools, Chromium and Python packages make the first build slow. Set `INSTALL_BROWSER=0` to skip Chromium.

---

## Run locally

```bash
npm install
OPENCLAW_DATA_DIR=./data PORT=8080 npm start
```

Open http://localhost:8080. No token is needed.

Docker:

```bash
docker build -t gidix-openclaw .
docker run -p 8080:8080 -v "$PWD/data:/data" gidix-openclaw
```

## Environment variables

| Variable | Default | Meaning |
| --- | --- | --- |
| `PORT` | `8080` | HTTP port. Render sets `10000`. |
| `OPENCLAW_DATA_DIR` | `/data` | Config, sessions, usage, cron, memory, MCP config, skills, WhatsApp login. |
| `OPENCLAW_WORKSPACE_DIR` | `<data>/workspace` | Shell tool working directory. |
| `OPENCLAW_SKILLS_DIR` | `/app/skills` | Bundled skills folder. Installed skills go to `<data>/skills`. |
| `DATABASE_URL` | empty | Optional Postgres. Empty means the data folder. |
| `DEFAULT_PROVIDER` | `openrouter` | Initial provider. |
| `PUBLIC_URL` / `RENDER_EXTERNAL_URL` | request host | Public URL shown in Overview. Render sets `RENDER_EXTERNAL_URL`. |
| `HEXSTRIKE_ENABLED` | `1` | Set `0` to turn HexStrike off at boot. |
| `HEXSTRIKE_DIR` | `/opt/hexstrike` | HexStrike install folder. |
| `HEXSTRIKE_SERVER_URL` | `http://127.0.0.1:8888` | HexStrike server URL. |
| `HEXSTRIKE_AUTOSTART` | `1` | Start `hexstrike_server.py` with the gateway. |
| `AGENT_MAX_STEPS` | `10` | Tool-call loop limit. |

---

## API

No route needs a token. `/health` is public.

| Method | Path | Purpose |
| --- | --- | --- |
| GET | `/health` | Liveness. `status: ok` or `demo`. |
| GET | `/api/session` | Session info, demo mode, database status. |
| GET | `/api/overview` | Gateway, snapshot, cost, counts, MCP and database status. |
| GET/PUT | `/api/config` | Providers (masked), channels, tools. |
| POST | `/api/config/test` | `{provider, apiKey?}` real test request. |
| POST | `/api/chat` | `{text, sessionId?}` → reply, trace, usage. |
| GET | `/api/sessions`, `/api/sessions/:id` | List and read. |
| GET | `/api/usage` | Tokens and estimated cost. |
| GET/POST/PATCH/DELETE | `/api/cron` | Cron jobs. |
| GET | `/api/tools` | Native, MCP and Kali tools, MCP status, call log. |
| POST | `/api/tools/run` | `{kind:"kali"|"mcp", id, target?, args?, server?}` → command output. |
| GET | `/api/mcp` | MCP servers, loaded tools, Kali detection, database status. |
| POST | `/api/mcp/:id/connect`, `/api/mcp/:id/toggle` | Connect or enable/disable a server. |
| POST | `/api/mcp/servers`, DELETE `/api/mcp/servers/:id` | Add or remove a custom server. |
| GET | `/api/skills` | Skill list with enabled/installed state. |
| POST | `/api/skills/install`, PATCH/DELETE `/api/skills/:id` | Install from GitHub URL or name, enable/disable, uninstall. |
| GET | `/api/channels` | Channel status and WhatsApp QR. |

---

## Notes on the upstream project

This repo is an independent gateway and dashboard that follows the OpenClaw model (gateway + channels + tools + agent). It is not the upstream monorepo.

- Upstream OpenClaw is MIT licensed: [github.com/openclaw/openclaw](https://github.com/openclaw/openclaw). Its Docker entrypoint is `node /app/openclaw.mjs gateway`, **not** `dist/gateway/index.js`, and its pnpm workspace needs Bun, native addons and ~2 GB heap to build. That build is not a good fit for Render's free tier.
- The image copies the upstream `skills/` folder (sparse checkout) so the Skills page is real.
- HexStrike AI is MIT licensed: [github.com/0x4m4/hexstrike-ai](https://github.com/0x4m4/hexstrike-ai). It is not on PyPI, so it is cloned from source. Its server listens on port **8888**.
- `custom-config/openclaw.json` is a reference config for an upstream Gateway, including the `hexstrike` MCP entry.

## Security

- There is **no authentication** on the dashboard, API or WebSocket. Anyone with the URL can use the tools. Put the app behind Render's access control, a proxy with a password, or keep it private.
- The shell tool runs commands as the container user with access to `/data`.
- The bot tokens and AI keys are stored in Postgres or the data folder, never sent to the browser.
- Use the Kali and HexStrike tools only on systems you own or are authorized to test.
- Keep keys out of Git. Add them in Settings or Render environment variables.

## Troubleshooting

| Symptom | Fix |
| --- | --- |
| Still demo after saving a key | Run **Test** on that provider and read the error; check the key and model name. |
| WhatsApp QR does not appear | Wait ~20 s, then reload Channels. Check logs for `[whatsapp]`. |
| Discord ignores server messages | Enable Message Content Intent and mention the bot. |
| Slack says invalid signature | Signing secret must match the app; the request timestamp must be fresh. |
| HexStrike shows Disconnected | Open Settings → MCP Servers and click **Connect HexStrike**. Check `/data/hexstrike-server.log`. The image needs `INSTALL_HEXSTRIKE=1` and the Python requirements must install. |
| Kali tool shows a red dot | That package is not in the Debian repo for the image, or the build skipped it. Check the build log for `WARN:`. |
| Settings lost after redeploy | Free tier has no disk. Add `DATABASE_URL` or use Starter + disk. |
| Postgres expired | Render free Postgres expires after 90 days. Make a new one and update `DATABASE_URL`. The app falls back to the data folder. |

## License

MIT. See [LICENSE](LICENSE). Upstream OpenClaw and HexStrike AI are MIT licensed and keep their own copyright.
