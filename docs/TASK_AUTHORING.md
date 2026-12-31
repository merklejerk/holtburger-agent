# Task Authoring & SDK Reference (`src/tasks/*.ts` & `local-tasks/*.ts`)

On-demand manual for writing or modifying task workers and calling `src/sdk/` primitives. Read this when authoring or editing `src/tasks/*.ts`, `local-tasks/*.ts`, or `src/sdk/`.

## Task Skeleton

Every task exports `default defineTask(...)` from `src/sdk/index.ts` (`../sdk/index.js` inside `src/tasks/`, `../src/sdk/index.js` inside gitignored `local-tasks/`):

```ts
import { defineTask, PausedInterruptedError } from "../sdk/index.js";

export default defineTask({
  name: "my-task",
  description: "Short one-line description shown by ./bot tasks",
  async run(ctx, args) {
    ctx.hud.setProgress(["- [ ] Step 1"]);
    while (!ctx.signal.aborted) {
      await ctx.checkpoint();
      try {
        const self = await ctx.client.getSelf(ctx.signal);
        // ... run real-time loop using ctx.client, reflex, combat/spell helpers ...
        break;
      } catch (err) {
        if (err instanceof PausedInterruptedError) {
          // Resumed after human takeover/pause; loop re-reads fresh world state.
          continue;
        }
        throw err;
      }
    }
    return { summary: "Done!" };
  },
});
```

## Core Conventions

- Always catch `PausedInterruptedError` in loops and `continue` so the task re-evaluates fresh state after resume rather than replaying stale actions.
- Call `await ctx.checkpoint()` or `await ctx.sleep(ms)` each loop tick so `/bot pause` and `/bot stop` take effect immediately.
- Use `src/sdk/spatial.ts` (`toUint32`, `formatHexId`, `parseUint32Id`, `formatEntityTag`, `formatOutdoorCoords`) for unsigned `u32` `landblockId` math, 4-byte hex (`0xXXXXXXXX`) stringification/parsing of landblocks, cell IDs, and entity GUIDs, and clickable in-game `[Label](0xXXXXXXXX)` entity links. Always stringify landblocks, cell IDs, and entity GUIDs as zero-padded 4-byte hex (`0xXXXXXXXX`) in HUD lines, chat, escalations, logs, and reports.
- Prefer `GET /v1/content/spells?known=true&hasComponents=true` combined with `extractSkillLevels` / `filterSpellsBySkill` (`src/sdk/spell-helpers.ts`) so magic tasks pick spells that are both reliably castable for current school skill and have all effective components (accounting for Foci & Prismatic Tapers).
- Check `npm run typecheck && npm run lint && npm test` after editing shared SDK/daemon code, and `npm run typecheck && npm run lint` after editing `local-tasks/*.ts` (`./bot run` also typechecks the target task before launching it).
- If Holtburger adds new Live API fields, refresh the generated types with `npm run sync:schema` (automatically uses `HOLTBURGER_URL` or the currently attached `.bot/daemon.json` URL).

## Core vs. Local Boundary

- **`src/sdk/` (committed):** Composable, tested, general-purpose gameplay primitive layer (`traverse`, `engageCombat`, `executeJumpChain`, `runSurvivalReflex`, etc.).
- **`src/tasks/*.ts` (committed):** Strictly general-purpose reusable CLI verbs (`travel`, `combat`, `buff`, `loot`, `follow`, `craft`). **Never** put quest-specific logic, hardcoded dungeon cell IDs, or single-quest scripts into `src/tasks/`.
- **`local-tasks/*.ts` (gitignored):** Bespoke orchestrators written **only** when genuinely warranted—tight real-time timing loops faster than Brain round-trips (e.g., short-timer multi-lever gauntlets), unattended repeatable farms/kill-tasks, or novel real-time behaviors unsupported by `src/tasks/` flags. Do not write a local script just to wrap standard town hops, overland runs, NPC turn-ins, or dungeon exploration that `travel`/`combat`/`loot`/`craft` already handle. Both `src/tasks/` and `local-tasks/` are sibling consumers of `src/sdk/` (import `../src/sdk/index.js` in `local-tasks/`—do not import sibling CLI tasks; if a local task needs a general verb that only exists in a CLI task, hoist it into `src/sdk/`). `./bot run <name>` resolves `src/tasks/<name>.ts` first and falls back to `local-tasks/<name>.ts`, and both `npm run typecheck` and `npm run lint` cover `local-tasks/*.ts`. Delete one-off scripts from `local-tasks/` once finished unless the user asks to keep a repeatable farm.

## Navigation, Traversal & Jumping

- Use `src/sdk/traverse.ts` (`traverse`, `TraversalPolicy`, `EscalationPayload`) + `src/sdk/nav.ts` (`navigateToPosition`, `navigateToEntity`, `enterPortal`) + `src/sdk/jump-nav.ts` (`planJumpChain`, `executeJumpChain`) or `./bot run travel` for streaming, policy-driven movement:
  - `./bot run travel --to <town> | --coords "33.2N, 56.5E" | --portal <name> | --entity <name|guid> | --cells <id1,id2,...> [--use-first <guid>] [--then use|open|pickup|loot|loot-own] [--allow-jump] [--combat rush|defensive|clear] [--doors open-only|open-and-pick|avoid] [--seek-portal <name> | --seek-entity <name> [--seek-exclude <guid1,guid2>] --on-spot divert|stop|kill|interact]`
  - `./bot run loot [--range 18] [--match <item>] [--rares | --valuable [--min-ratio 10] [--max-burden 0.9]] [--own] [--quiet]` (no `--corpse`/`--all`; omit `--valuable`/`--rares` to loot all items from nearby corpses, or use `travel --entity <corpse-guid> --then open` for a specific corpse)
  - `nav.ts` streams full drop-bounded segments (up to 128 waypoints), pre-plans receding-horizon outdoor legs and chained `--cells` in flight via `steer` `hot-swap` (`superseded`), watches `entities_lifecycle` + `worldOnly: true` for PVS targets and newly replicated closed doors, and surfaces `PathPreview.failureReason`.
  - `traverse.ts` handles policy-scoped blockers inline via `src/sdk/combat.ts` (`engageCombat`), falls back to verified multi-hop `walkable-surfaces` + `jump-to` climbing (`src/sdk/jump-nav.ts`) when `--allow-jump` is set on vertical/gap puzzles, and emits typed `EscalationPayload`s with a reflex-protected safe-hold indoors so the bot never drops naked into `standby`.
- `GET /v1/world/cells` marks walkable staircases (including horizontal `height: 0` apertures) as `traversal: "walk"` and rejects floorless upper-air ceiling cells; only fall back to downward `POST /v1/preview` (`kind: "raycast"`) if a pit genuinely reports `traversal: "none"`.
- Unified `path` handles resident 3D indoor/outdoor/cross-landblock collision (buildings, trees, fences, bridges, gates) and native-24m `cell.dat` macro terrain up to 8.2km automatically, **but never launch an overland run > 10 clicks (~2.4km) without first checking the wiki's Route/Portals section** for a closer Town Network hop, housing settlement portal, Facility Hub portal, or recall spell.

## Combat, Weaknesses & Loadout

- `src/sdk/combat.ts` (`engageCombat`, `tasks/combat.ts`) takes advantage of Holtburger's **unrestricted move-while-casting/shooting**: ranged & magic fights run concurrent non-blocking movement (`drive-pulse` circle-strafing for magic, curved `steer` arcs for missiles) alongside attacks (`--tactic auto|kite|pull|stand`) to stay out of melee range, dodge missiles, pull dense rooms around corners, and duck behind LoS cover when low HP.
- Combat resolves exact per-WCID weaknesses (with silent `CreatureType` appraisal fallback persisted per world) via `src/sdk/weaknesses.ts`:
  - War/Void magic picks the highest-power castable spell in the best non-immune tier, fires an opening nuke first and skips Vulnerability on `nonProjectileMagicImmune` targets or low-level/1–2 shot mobs (`<= 65%` HP after hit 1).
  - Tightens survival/cover posture on Hollow (`ignoreMagicArmor` / `ignoreMagicResist`) mobs.
  - Swaps between action-bar / whitelisted weapons/Slayers/shields/ammo (`src/sdk/loadout.ts`, `./bot loadout`) unless `--no-swap` is passed.
  - Automatically deploys weakness-matched action-bar / whitelisted summoning essences within `24m` (respecting shared cooldown group 213, active `summonOwner` pets, and `Encapsulated Spirit` auto-recharge before the final charge) unless `--no-summon` is passed.
- Never load `assets/creature-weaknesses.json` into LLM context—use `./bot weakness`, `./bot snapshot`, or `src/sdk/weaknesses.ts`.

## Spatial & Floor-Puzzle 3D Overlays (`h3d`)

When asked to overlay a safe path or calibrate floor/jump geometry without guesswork:

1. Check `GET /v1/world/cells` architectural bounds first (AC dungeon cells are `10m × 10m`; dividing walkable room extents by wiki grid rows/cols usually gives exact tile pitch immediately).
2. Decode lossless wiki map diagrams programmatically (Python/Node pixel sampling) and cross-check against the wikitext rather than eyeballing.
3. Capture clean screenshots + frame-atomic camera projection via `./bot screenshot <out.jpg> --camera-out <cam.json>` and resolve exact world coordinates of visible tile seams/ledges with zero temporary markers via `./bot unproject <cam.json> <u1,v1> ...` (falls back to `./bot hud ruler [--grid]` for 3D Vernier verification).
4. Render overlays via `./bot hud markers <file.json|-> --namespace <ns> --sticky` (auto-resolves indoor `cellId` per point and auto-subdivides long indoor polylines every `<= 5m` so `non-resident === 0`, chunks upserts under the `128`-marker cap, and automatically re-applies across same-landblock `portal-space` trap resets until cleared or you leave the dungeon)—use color-coded **polylines** as the backbone, white polylines for off-board walk-arounds, `spin: true` rings on step-off/re-entry/finish tiles, and `depthTest: true` so lines hug the floor cleanly.
