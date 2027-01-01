# Holtburger Live API & CLI Gotchas

On-demand reference for raw `./bot cmd '<ApiCommand JSON>'`, vendor trading, inventory operations, entity queries, and server commands. Consult this before issuing unfamiliar raw API payloads.

## Vendor Trading (`vendor-trade`)

- **Prefer `./bot run sell --vendor <guid> --items <guid1,guid2,...>`** against an open vendor — it automatically strips rejected item names, persists them per vendor in `world/vendor-rejections`, and retries the rest of the batch instead of failing atomically.
- **Schema:** `{"kind":"vendor-trade","vendor":<u32>,"buys":[{"item":<u32>,"amount":<n>}],"sells":[<u32>,...]}` (field is `vendor`, not `vendorGuid`; `buys` entries use `item`, not `guid`; `sells` is `u32[]`, not `[{"item": ...}]`).
- **`sells` sells whole stacks and rejects the whole batch on one unsupported item!** Never pass a multi-unit stack GUID (e.g., Trade Notes) directly to `sells`—first split the exact quantity via `{"kind":"inventory","item":<guid>,"target":{"kind":"split","amount":1,"container":null}}` and sell `outcome.createdItem.guid`.
- Check `GET /v1/vendor` `merchandiseItemTypes` (mages reject weapons; shopkeepers reject some clothing like `Goggles`) and omit any named offending item on retry.
- Opening a vendor via `use-entity` settles before `GET /v1/vendor` updates (~0.5–1s); verify `vendorGuid` matches before submitting `vendor-trade`.
- Pace `Master Enchanter` buff `vendor-trade` calls `>=1.2s` apart and verify landed buffs in `/v1/self/enchantments` — rapid calls silently fail with `"too busy"`; buy `Scrivener` scrolls one item per `vendor-trade` call.

## Inventory & Item Commands (`inventory`, `use-item`)

- **`use-item`:** takes `source` and `target` (not `item`): `{"kind":"use-item","source":<u32>,"target":<u32>}`.
- **Equipping:** `{"kind":"inventory","item":<guid>,"target":{"kind":"equip-preferred"}}` (not `"equip"`).
- **Dropping to ground:** `{"kind":"inventory","item":<guid>,"target":{"kind":"ground"}}` (not `"drop"`). Do not retry dropping attuned items.
- **Splitting stacks:** `{"kind":"inventory","item":<guid>,"target":{"kind":"split","amount":<n>,"container":null}}` — `outcome.item` stays the _remaining_ source stack and **`outcome.createdItem.guid`** is the newly split stack of size `amount`! Always inspect `outcome.sourceStackCount` vs. `outcome.createdItem.stackCount` before dropping or selling.
- **NPC turn-ins (`give`):** `{"kind":"inventory","item":<guid>,"target":{"kind":"give","guid":<npcGuid>}}` (not `"target"`). Do not retry giving attuned items. Wait `>= 3–5s` for NPC dialog/rewards to finish between sequential quest-item `give` turn-ins (avoids `"too busy to accept gifts right now"`).
- **Loose ground items (`pickup` vs. `use-entity`):** `use-entity` maps 1:1 to AC wire `Use` (`0x36`) and never picks items up—on readable books/scrolls/notes it opens the reader and leaves the item on the ground. For loose `facts.canPickUp` ground items, use `./bot run travel --entity <guid|name> --then pickup` (or `{"kind":"inventory","item":<guid>,"target":{"kind":"pickup","container":null}}`), reserving `--then use` for portals, doors, NPCs, levers, or intentionally reading an object in place.
- **`peace` mode requirement:** Switch to `peace` mode (stopping active `standby-defense`) before alchemy/fletching `use-item` combines (`YouMustBeInPeaceModeToTrade`), NPC `inventory` `give` turn-ins, manual chest pickups/closes, or `soul-emote`.
- **Closing containers:** `close-container` requires `guid` (`{"kind":"close-container","guid":<u32>}`).
- **Never truncate command JSON responses:** Always inspect `settledBy`, `completion.errorMessage`, `outcome.outcome`, and verify resulting inventory counts in `GET /v1/inventory`.

## Movement, Preview & Entity Queries

- **`path`:** lives on `POST /v1/preview` (not `/v1/command`).
- **`steer`:** takes `goal.destination` (not `action`/`target`). Prefer `./bot run travel` or `POST /v1/preview` over blind-guessing raw `steer` coordinates around walls or rooftops.
- **`snap-facing`:** takes `target: <u32>` or `targetPosition`.
- **`use-entity`:** accepts only `guid`/`unrestricted` (not `force`). **Never send raw `use-entity` on an indoor NPC, vendor, or lever while outdoors or in another room** (AC's client walk-to-use walks blindly into walls/awnings)—always navigate inside with `./bot run travel --entity ...` first.
- **`recall`:** `{"kind":"recall","destination":"lifestone"}` (or `"marketplace"`, `"house"`, etc. — **never `./bot server-cmd /lifestone`**, recalls are client opcodes, not server `@`-commands; out-of-combat travel only — ~15s root!).
- **`GET /v1/entities`:** Pass `worldOnly=true` on world scans (excludes contained items, wielded gear, physics-attached child gear, and in-flight missiles before `limit` truncation). In dense hubs (e.g., Town Network), also pass `category=portal` (singular) and `limit=200`.

## Client Profiles (`h3d` vs. TUI `noclip` Mechanics)

Always inspect `snapshot.clientProfile` (derived once from `GET /v1/info` `movementPolicy` + `capabilities` in `src/sdk/client-profile.ts`; never sniff client names directly):

- **`h3d` (`movement: "physical"`, `hud: true`, `canJump: true`):** Full 3D swept collision, closed-door blocking, edge protection (`>= 1.2m` drops require `jump-to`), `preview path` + `FollowPath`, `h3d.hud` panels/markers/bars, and `GET /v1/screenshot`.
- **TUI (`movement: "noclip"`, `hud: false`, `canJump: false`):**
  - **What TUI bypasses:** Closed, key-locked, pick-locked, and lever-locked doors; dynamic entity bodies/crowds; steep slopes; edge drops; jump puzzles; and walls between valid rooms. `nav.ts` uses direct `steer move-to` on TUI (zero `preview path` calls, so gravity-free movement never hits `StartOffMesh`), slicing >300m outdoor runs via `preview outdoor-coords` and sidestepping visible stray portals automatically.
  - **How TUI movement works under the hood:** Linear 3D interpolation ignores geometry/doors/entities, **committing positions to the server only when inside a valid EnvCell or outdoor landblock**. While traversing solid rock/void between rooms, your authoritative pose stays frozen on the departure side until re-entry (core extends `stuck_timeout` to `15s` in voids). Always target a real valid point (an entity's `position` or a room's `floorPoint` from `/v1/world/cells`).
  - **What ACE server STILL enforces on TUI:**
    - **Locked chests/containers:** Still require keys or lockpicking from a valid floor pose beside the chest (`--then loot [--key <guid>]`).
    - **Combat LoS:** Walls and closed doors STILL block arrows and spells on the server — keep `includeDynamicDoors: true` on combat raycasts, and walk _through_ the closed door to establish real LoS!
    - **Entity interaction & stray portals:** You must be in a valid committed cell within use range to `use-entity`/loot/give, and avoid walking through unrelated walk-in portals.
  - **Unavailable / gated on TUI (`hud: false`, `canJump: false`):** `./bot screenshot`, `./bot hud ...`, and `./bot loadout import-bars` require `h3d.hud` and are unavailable on TUI (use `./bot loadout add-equipped` / `add <guid>` instead). The harness also sets `canJump: false` so `travel` uses direct noclip instead of jump-chain planning.

## Server / Admin Commands

Send ACE server chat commands via `./bot server-cmd "<command>"`, `ctx.client.serverCommand("<command>")`, or `{"kind":"chat","action":{"kind":"server-command","command":"..."}}` (accepts `/cmd`, `@cmd`, or bare `cmd` and normalizes to `@cmd`, keeping `say` literal local speech). Only use admin commands (`teledungeon 01D7`, `teleloc 0x019A0239 30.0 -54.7 -30.0`, `erasequest <stamp>`) when the user explicitly permits them (e.g., diagnostic repros or post-run debugging—never to bypass normal gameplay).
