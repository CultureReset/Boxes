# Boxes (NODE / Ghost TV)

**What it is:** the screen side of the Ghost box. It's a full-screen TV, desktop and phone shell (React, in `shell/`) plus a local TypeScript daemon (`daemon/`, port 7770) that talks to Linux for it. This repo's default branch is **`deploy/node-live-2026-11-12`**, which is the code running on `steve-MS-7C02`.
**What it does:** the owner gets home screens, app tiles, files, calendar, settings, notifications, automations, a system monitor, chat with a chosen model, and an ask bar and voice, all without a terminal. Anything that would change the world, and anything touching `phone.*` or `notify.*`, is sent to NEXT GENT core (the "kernel"). When core is down, the screen only answers read-only questions.
**Status:** working and deployed. There was heavy work from 2026-11-09 to 2026-11-28 (moving app tiles from Tailscale to Cloudflare Access, the System Monitor, CRM webhooks). In local runs 61 of 69 daemon tests passed; every failure depends on the box's `/hdd` disk layout. The repo also carries unrelated parts (`apps/menu`, `box/`, `services/voice/`; see Gaps).

## Where it fits

This is the **owner surface on the box** in A NEXT GENT. In the Ghost image (`nextgent-ghost-image`) it runs as the TV unit on the customer's Linux machine.

- **Sign-in:** every browser `/api/*` call needs a **node-door** session (`127.0.0.1:7700`). The daemon reverse-proxies `/door/*` to node-door so its cookie is first-party (`doorauth.ts`). Loopback callers without proxy headers are trusted.
- **Remote access:** **Cloudflare Access** is the front door. `cfaccess.ts` only trusts a verified `Cf-Access-Jwt-Assertion` (RS256 against the team certs, checking audience and issuer). Tailscale is a LAN/tailnet fallback only (`config/CLOUDFLARE-ACCESS.md`, `deploy/tailscale/`).
- **Decisions:** `platform/decide.ts` sends every sentence (ask bar, voice, inbound SMS) to NEXT GENT core (`NEXTGENT_CORE_URL`, default `:8764`) first. If core is down, it falls back to local read-only answers (`platform/answer.ts`). `platform/gate.ts` refuses phone/SIM actions and any non-read-only sentence.
- **Paperclip** (`:3100`): `modules/paperclip.ts` files tasks with the Lead agent. `appbridge.ts` exposes `/api/bridge/ask` and a one-tool MCP endpoint (`paperclipAsk`) for apps such as Twenty, protected by a token.
- **Business data:** `/api/business/*` reads menu, hours, reviews, specials and availability from the platform API (`NODEOS_API_URL`). The box holds no database credential.
- **App tiles:** `config/webapps.json`, `config/frames.json` and `config/services-control.json` list the web apps (n8n, Twenty CRM, AppFlowy, OpenJarvis, LiteLLM, …). Each one is opened as a top-level `*.voicecommandapi.com` Cloudflare link or through a door-gated frame proxy (`frameproxy.ts`, `frameassign.ts`).

## How it works

1. **`daemon/src/index.ts`** builds one `Router` (`router.ts`) and serves it on `NODEOS_HOST:NODEOS_PORT` (default `127.0.0.1:7770`). If the host is a Tailscale IP, it also listens on loopback. For each request:
   - Raw-IP plain-HTTP page loads are 301-redirected to the public door.
   - `/api/bridge/*` goes to the token-protected app bridge.
   - `/door/*` is proxied to node-door.
   - `/api/*` needs a door session (`requireDoor`) and passes an Origin check (only same host or loopback).
   - `/frame/*` goes to same-origin frame proxies, and `/api/windows/stream` streams a desktop window (`winstream.ts`).
   - Everything else is served from the built shell (`shell/dist`, SPA fallback).
2. **API areas** (all in `index.ts`):
   - Status and events (SSE): `/api/status`, `/api/events`.
   - Business and capabilities: `/api/platform`, `/api/ask`, `/api/capability` (runs one capability from `platform/capabilities/*`: `apps.store`, `box.hello`, `display.mode`, `notify.text`, `phone`), `/api/business/*`.
   - Voice (one pipeline for screen, phone, SMS and webhooks: `voice/pipeline.ts`, `stt.ts` whisper, `llm.ts` OpenAI-compatible, `tts.ts` piper/command/remote): `/api/voice/*`.
   - Kernel: `/api/kernel/*`, a passthrough to core's own handshake.
   - Desktop: apps, webapps, windows (Hyprland/X11), files (with named sources and `/hdd` read-only rules), calendar, the store (Flathub/apt/pacman jobs), audio, display, Wi-Fi, Bluetooth, power, themes and backgrounds, worlds (layouts with an optional PIN), weather.
   - System: services, `/api/system/*` (System Monitor: CPU/GPU/RAM/disk/processes/Docker/systemd, read-only), `/api/control/*` (start/stop for listed services).
   - Agents, automations (with a scheduler), D-Bus notifications, and chat (models, streaming, uploads, transcription), with hand-off to Paperclip via `/api/chats/:id/paperclip`.
3. **Startup** (`server.listen`): watches Hyprland, D-Bus and the Android device (`providers/android.ts`), starts the automation scheduler and the frame proxies, and pushes status every 20 s.
4. **`shell/`** (React 19 + Vite 6): the screens are Home (Cinema, Dashboard and Living variants), Apps, Agents, Automations, Calendar, Files and Settings. Components include `AskBar`, `AskNode`, `TalkNode`, `CallComputer`, `ChatPanel`, `DoorGate` (in-page door login), `AppView` (the full-screen app frame with an always-visible Home bar) and `SearchOverlay`. It's a PWA with a network-first service worker (`public/sw.js`).

## What's inside

| Path | Contents |
|---|---|
| `daemon/` | TypeScript daemon. `src/index.ts` (routes), `router.ts`, `doorauth.ts`, `cfaccess.ts`, `cloudflare-access-url.ts`, `appbridge.ts`, `frameproxy.ts`/`frameassign.ts`, `winstream.ts`/`xdisplay.ts`, `desktop-window.ts`, `native-open.ts`, `modules/` (34 feature modules: apps, files, sysmon, kernel, ask, chat, agents, automations, packages, network, bluetooth, …), `platform/` (decide, gate, answer, bookings, capabilities, registry, client, config), `voice/`. 13 `*.test.ts` files |
| `shell/` | React front end: `src/screens/`, `src/components/`, `src/lib/`, `src/state/`, `src/styles/`, `public/` (PWA icons, manifest, `sw.js`) |
| `config/` | `cloudflared-config.yml` (live copy of the `ai-gateway` tunnel ingress; credentials omitted), `cloudflared-ingress-additions.yml`, `webapps.json` (20 tiles), `frames.json` (21 frames), `services-control.json`, `CLOUDFLARE-ACCESS.md` (the "Cloudflare Access for every app" rule) |
| `deploy/tailscale/` | Tailscale serve/funnel state before and after the 2026-11-13 move to Cloudflare, and the target table |
| `apps/menu/` | Separate Next.js restaurant QR-menu editor (npm workspace, `npm run dev:menu`) |
| `box/` | Separate "cybercheck" Raspberry Pi image (pi-gen stage, systemd units, docker-compose, Android udev rule, a small JS agent), `testbox/README.md` (notes for an RX 580 voice box), and `systemd/user/nodeos-{daemon,shell}.service` |
| `services/voice/` | Older JavaScript voice/SMS services (Supabase, Redis, OpenAI). Not a workspace; nothing calls them |
| `spec/` | Design notes: topology, "the cage", agent card (A2A), trace bus, learning, app agents |
| `artifacts/` | 2026-11-09 NODE to-do, fix plan, change summary, bootstrap prompt, and a full CultureReset repo audit (`repo-audit-2026-11-09/`, with CSV/JSON inventory) |
| `docs/images/` | 6 PNG screenshots (`tv-home`, `tv-apps`, `tv-agents`, `tv-calendar`, `tv-files`, `where-it-fits`) |
| `module.manifest.json` | Block manifest (`id: boxes`, kind `screen`, health `http://127.0.0.1:7770/api/status`) |

## Run / deploy

It needs Node 20+. The workspaces are `daemon`, `shell` and `apps/menu`.

```bash
npm ci
npm run build             # daemon (tsc) + shell (vite)
npm start                 # node daemon/dist/index.js
npm run dev               # watch mode for daemon and shell
npm test                  # daemon: tsc, then node --test dist/**/*.test.js
NODEOS_DEMO=1 npm start   # demo mode
```

The `box/systemd/user/` units run `nodeos daemon` and `nodeos shell` under the graphical session.

**Ports:**
- 7770: the daemon.
- It calls node-door 7700, core 8764, Paperclip 3100 and the local LLM 8080/v1.
- Frame proxies use auto-assigned loopback ports.

**Env var names:**
- Server: `NODEOS_PORT`, `NODEOS_HOST`, `NODEOS_SHELL_DIST`, `NODEOS_DATA_DIR`, `NODEOS_DEMO`, `NODEOS_PUBLIC_ORIGIN`.
- Door and app token: `NODEOS_DOOR`, `NODEOS_DOOR_URL`, `NODEOS_DOOR_PUBLIC`, `NODEOS_APP_TOKEN_FILE`.
- Cloudflare Access: `NODEOS_CF_ACCESS_TEAM`, `NODEOS_CF_ACCESS_AUD`.
- Kernel: `NEXTGENT_CORE_URL`, `NEXTGENT_CORE_TOKEN`, `NODE_KERNEL_URL`, `NODE_KERNEL_TOKEN`, `NEXTGENT_ANDROID_SERIAL`.
- Platform: `NODEOS_API_URL`, `NODEOS_API_TOKEN`, `NODEOS_SLUG`.
- Paperclip: `PAPERCLIP_API_URL`, `PAPERCLIP_COMPANY_ID`, `PAPERCLIP_LEAD_ID`, `PAPERCLIP_ASK_TIMEOUT`.
- Voice: `NODEOS_LLM_URL`, `NODEOS_LLM_MODEL`, `NODEOS_STT_MODEL`, `NODEOS_TTS_VOICE`, `NODEOS_TTS_CMD`, `NODEOS_TTS_CMD_RATE`, `NODEOS_TTS_URL`, `NODEOS_TTS_MODEL`, `NODEOS_TTS_REMOTE_VOICE`.
- Other: `NODEOS_OWNER_NUMBER`, `OMARCHY_PATH`.

**Tests (run here):** `npm test` in `daemon` gave 61 pass and 8 fail out of 69. All 8 failures are in the files module (`listDir` on `/hdd`, named sources, rename/trash rules), which expects the box's `/hdd` disk and home symlinks.

## Last month

About 50 commits since 2026-11-07 on `deploy/node-live-2026-11-12`:

- **2026-11-09:** read-only System Monitor; PWA polish; TV-mode cursor fix; TalkNode voice relay hand-off; docs (NODE to-do, fix plan, change summary, full repo audit).
- **2026-11-11:**
  - iPad-style full app view; one launch rule for every tile; Home and the NODE header always visible; n8n opens as a maximized desktop window.
  - Every tile and service link points at Cloudflare Access, Tailscale URLs are rejected, and tiles open as top-level links instead of iframes.
  - `/hdd` and named file sources; CRM 2 (a second Twenty on :3020) removed.
- **2026-11-12:**
  - Live deploy branch created.
  - Cloudflare identity is trusted only from a verified Access JWT, including the n8n editor audience.
  - Tailscale frame URLs retired; dead tiles hidden; the service worker made network-first.
  - `.bak` files untracked.
- **2026-11-13:** live `cloudflared` ingress committed (adds `sms.voicecommandapi.com`); Tailscale serve/funnel state recorded before and after the move (Funnel off).
- **2026-11-16:** daemon builds before `npm test` so the tests really run.
- **2026-11-26:** CRM calendar, hours and Twenty webhooks no longer fail closed (Cursor Agent, PR #18).
- **2026-11-28:** merged linux-build-cleanup (kernel wiring, capability loader, apt support, PR #19), the System Monitor (PR #13) and cloudflare-only (PR #17); product-first README (#2).

The remote has 63 branches: many feature/fix branches from these PRs, plus `archive/*` and `backup/*` stash snapshots from 2026-11-13, 2026-12-02 and 2026-12-06. `main` is not the live branch.

## Gaps and risks

- **The default branch isn't `main`.** The live code is `deploy/node-live-2026-11-12`, and `main` and many feature branches lag behind it. The earlier README named a different default branch.
- **Unrelated code in the same repo:** `apps/menu/` (QR menu editor), `box/` (Raspberry Pi "cybercheck" image) and `services/voice/` (cloud voice/SMS on Supabase/OpenAI) don't belong to the Ghost TV. They overlap with other repos (`qr-menu`, `menu-builder`, `smsgw*`).
- **Hard-coded, machine-specific defaults:**
  - A tailnet host name for `NODEOS_DOOR_PUBLIC` and `NODEOS_PUBLIC_ORIGIN` (`doorauth.ts`, `index.ts`).
  - The Cloudflare Access team domain and two application AUD tags (`cfaccess.ts`; public by design, per the code comment).
  - The Paperclip company and Lead agent ids (`modules/paperclip.ts`).
  - `*.voicecommandapi.com` host names in `config/`.
- **Loopback trust.** Local requests without proxy headers skip the door check, so anything on the box can call the whole API (files, power, packages, Wi-Fi).
- **Tests depend on the machine** (`/hdd` layout), so they fail on any other machine.
- No committed secrets were found: the tunnel credentials file is kept out, and the app token is generated at run time into `~/.config/nodeos/app-token`.
