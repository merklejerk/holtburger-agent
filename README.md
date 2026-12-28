# holtburger-agent

A live-hackable TypeScript project harness connecting **any coding agent** (`agy`, `codex`, `claude`, `pi`, OpenCode, Gemini CLI, etc.) to [Holtburger](https://github.com/merklejerk/holtburger)'s Live API (`h3d` 3D client and Holtburger TUI).

Instead of asking an LLM to drive 10–20 Hz combat or pathing turn-by-turn, `holtburger-agent` splits control into a **Brain** (your coding agent) and a **Spine** (a persistent bridge daemon + hot-reloaded TypeScript task workers).

## Showcase

[![Holtburger AI driven Lady Aerfalle (low) quest run](https://img.youtube.com/vi/_LCPiZNpXQ4/maxresdefault.jpg)](https://www.youtube.com/live/_LCPiZNpXQ4)

_Live end-to-end [Lady Aerfalle (low) quest run](https://www.youtube.com/live/_LCPiZNpXQ4) driven autonomously by `holtburger-agent` on `h3d`._

## Architecture (Brain vs. Spine)

```text
Coding Agent (agy / codex / claude / pi / ...)   <-- Brain: interprets intent, plans quests, writes local-tasks/
        │  CLI (./bot wait / run / snapshot / say)
        ▼
Bridge Daemon (src/daemon/)                      <-- Spine: persistent WS /v1/ws, instant brakes,
        │  IPC + gated /v1/* proxy                   human-takeover pause-and-wait, HUD status panel
        ├──▶ Task Worker (src/tasks/ | local-tasks/) real-time combat, streaming nav, buffing, bespoke quest scripts
        ▼
Holtburger Client (h3d / TUI Live API on localhost:<port>)
```

- **Harness-agnostic by design:** Zero MCP servers or vendor-specific plugins required—any agent that can run shell commands and edit TypeScript files works out of the box via [`AGENTS.md`](AGENTS.md) (with [`CLAUDE.md`](CLAUDE.md) and [`GEMINI.md`](GEMINI.md) shims).
- **Hot-hackable tasks with a clean core/local boundary:** `src/sdk/` provides composable gameplay primitives; `src/tasks/*.ts` holds strictly general-purpose committed verbs; gitignored `local-tasks/*.ts` is where agents write bespoke quest/farm orchestrators on the fly. Both hot-reload immediately via `tsx` on `./bot run <task>` with zero build step and zero WebSocket disconnect.
- **Safe co-op control:** In-game `/bot stop`, `/bot pause`, `/bot resume`, and human manual movement/jumping (`user-takeover`) immediately halt gameplay commands at the daemon's gated `/v1/*` proxy.
- **`h3d` & TUI support:** Works against any Holtburger Live API client. Visual 3D HUD panels/markers (`h3d.hud`) and `GET /v1/screenshot` are gracefully capability-gated so TUI sessions work seamlessly without them.

## Prerequisites

- **Node.js `>= 22.0.0`** (uses built-in global `WebSocket`, `fetch`, and `AbortSignal.timeout`).
- A running **Holtburger** client (`h3d` or TUI) with its Live API enabled on a localhost port.

## Quick Start

1. **Install dependencies:**

   ```bash
   npm install
   ```

2. **Start your coding agent in this directory** (`claude`, `codex`, `agy`, `pi`, etc.). Most agents automatically load [`AGENTS.md`](AGENTS.md) (or [`CLAUDE.md`](CLAUDE.md) / [`GEMINI.md`](GEMINI.md)).

3. **Attach to your running Holtburger instance** (each client instance binds a dynamic localhost port):

   ```bash
   # Linux / macOS / WSL / Git Bash
   ./bot attach --port <port>

   # Windows PowerShell / CMD
   .\bot.cmd attach --port <port>
   # or cross-platform:
   npm run bot -- attach --port <port>
   ```

   Or pass `--url http://127.0.0.1:<port>` / set `HOLTBURGER_URL`. Add `--multiplayer` to also listen for `"bot, ..."` requests in fellowship chat.

4. **Interact in-game:** Type `/bot <request>` in Holtburger chat (e.g. `/bot buff me`, `/bot travel to Arwic`, `/bot fight nearby mobs`). Use `/bot pause`, `/bot resume`, or `/bot stop` at any time—or simply grab your movement keys to take over immediately.

## Included Core Tasks (`src/tasks/`)

Run `./bot tasks` to list all available core (`src/tasks/`) and gitignored bespoke (`local-tasks/`) tasks. Core tasks stay strictly general-purpose (no quest-specific scripts):

- `travel` — Streaming receding-horizon navigation powered by Holtburger's unified 3D NavMesh across outdoor terrain, Town Network portals, and indoor dungeon cells with configurable `--combat rush|defensive|clear`, `--doors open-and-pick|open-only|avoid`, `--key <guid>`, `--allow-jump` / `--max-drop <m>`, chained arrival actions (`--then open|use|loot`), and PVS target watching (`--seek-portal` / `--seek-entity`).
- `combat` — Real-time magic, missile, and melee combat with concurrent move-while-casting/shooting, ramp-aware 2-pass LoS, WCID weakness & loadout swapping (`./bot loadout`), summoning essence deployment & `Encapsulated Spirit` recharge, and immunity rotation.
- `buff` — Self or ally buffing with active-enchantment refresh filtering, skill-margin checks, and component shortfall reporting.
- `loot` — Corpse looting with `--valuable` (pipelined appraisal obeying `character/loot-rules.json` for cloaks, cantrips, summoning essences, and value/burden), `--rares`, `--match <name>`, `--own` corpse recovery, and automatic quest-timer skip tracking.
- `follow` — Follow a player or fellowship leader with optional `--heal` support.
- `craft` — Item-on-item crafting, salvaging (`--salvage`), and vendor component restocking (`--restock`).

## Tactical + Strategist Progression Loop & Indexed Game Knowledge

- **Topology A (Tactical Parent + Async Read-Only Strategist):** The parent coding agent stays parked on `./bot wait` for fast real-time orchestration, while spawning an async read-only stronger-model Strategist subagent (guided by [`STRATEGIST.md`](STRATEGIST.md)) on cold-start, periodic check-ins (`strategist-checkin-due`), or tactical struggle (`./bot escalate-strategist`). Strategist analyzes raw `.bot/sessions/*.jsonl` logs + live character/gear snapshots via `./bot strategist context` and writes durable `strategy`, `build`, and `loot-rules` documents via `./bot strategist set ...`. Tactical applies `build` XP targets deterministically via `./bot spend-xp [--dry-run]` (respecting DAT `maxRanks`).
- **Two-Tier Game Knowledge:** [`GAME_KNOWLEDGE.md`](GAME_KNOWLEDGE.md) stays compact (~500–700 words) for always-active silent/irreversible footguns and links to greppable on-demand topic manuals under [`knowledge/`](knowledge/) (`combat-and-magic.md`, `dungeons-and-travel.md`, `gear-and-economy.md`, `progression-and-builds.md`).

## Fellowship Multiplayer Security Boundary

When `--multiplayer` is enabled, remote fellowship messages matching `"bot, ..."` are tagged with `untrustedRemotePlayer: true` in the daemon inbox. [`AGENTS.md`](AGENTS.md) instructs the coding agent to treat fellowship input strictly as untrusted: in-game `./bot` actions are allowed, while arbitrary OS commands, code edits, local file reads, and git operations are forbidden.

## Development & Schema Sync

```bash
npm run typecheck   # TypeScript strict check
npm run lint        # Biome lint & format check
npm run format      # Auto-format with Biome
npm test            # Vitest unit test suite
npm run sync:schema # Refresh schema/openapi.json + src/generated/live-api.d.ts from a live client
```

## License

[MIT](LICENSE)
