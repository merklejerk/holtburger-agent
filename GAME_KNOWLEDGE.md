# Asheron's Call — Curated Game Knowledge

This document is a general-purpose field manual of Asheron's Call (End-of-Retail / ACE) mechanics that frequently trip up agents, cannot be fixed in Holtburger, and are difficult to address purely programmatically.

**Curation rules:**

- Keep entries **general-purpose** (reusable across quests, hunting, crafting, and travel). Do **not** add single-quest walkthroughs, spoilers, or one-off coordinates.
- When a pattern _can_ be fixed in `src/sdk/` or Holtburger, fix it there rather than documenting a workaround here.

---

## Combat & Magic

- **Unrestricted Movement While Casting & Shooting (Holtburger) & ACE Facing Gate:** Holtburger plays concurrent spell windup/release gestures on the upper-body track while translating. However, **ACE enforces a server-side `IsWithinAngle(target)` check (`5°–20°`) both before windup and right before release** for targeted spells—if you run forward away from a target, ACE pauses release and spins you back with `TurnToObject`. **Circle-strafing (`snap-facing` + lateral/diagonal `drive-pulse`)** keeps your nose locked within the 5°–20° release cone so spells fire smoothly in full motion while keeping fights contained in tight circles; use `<= 30°` curved `follow-path` arcs for missile kiting and room-scale repositions, and pull dense rooms around corners to break LoS.
- **Imperil vs. Elemental Vulnerability:** `Imperil Other` reduces Armor Level (AL), which boosts **physical** (`melee` / `missile`) damage only. War Magic spells bypass AL—open magic fights with the **matching Elemental Vulnerability** for your chosen spell element instead of wasting mana/time on Imperil.
- **Elemental Weaknesses & Hollow/Immunity Flags:** Programmatically resolved via `src/sdk/weaknesses.ts` against `assets/creature-weaknesses.json` (with silent `CreatureType` appraisal fallback for custom-server WCIDs) and surfaced in `./bot snapshot` / `./bot weakness`. Never load the raw JSON asset into LLM context; use the SDK/CLI instead.
- **Foci & Spell Components:** School Foci (`Foci of Verdancy` = Life, `Foci of Strife` = War, `Foci of Shadow` = Void, `Foci of Artifice` = Item, `Foci of Enchantment` = Creature) replace spell components for their school. Built-in `/lifestone` and `/marketplace` recalls require zero components, whereas Item Enchantment recalls (e.g., `Portal Recall`, town/island recalls) require `Foci of Artifice` (or Item comps) plus sufficient Item Enchantment skill.
- **Line of Sight Through Floors & Closed Doors:** Hostiles inside adjacent underground bunkers or behind closed dungeon doors can appear within 5–10m in 3D space while completely unreachable by ranged/magic attacks. Drop obstructed targets instead of casting into terrain or doors.

## Dungeons & Indoor Navigation

- **Sprint Past Mobs, Don't Full-Clear:** Full-clearing every room in AC dungeons is slow and unnecessary. Sprint past mobs, break aggro around corners, try pushing through doorway mobs once (they often shift after 1–2s), and only stop to clear hard doorway blockers or genuinely lethal threats.
- **Locked Doors (Levers, Keys, Lockpick Difficulty, & Timed Re-Locking):** A locked dungeon door may be controlled by a **lever/switch**, a **finite-use quest key**, or **Lockpicking**. Do not blindly auto-pick locked doors (`--doors open-only` is the default): first appraise the door (`request-appraisal`, `factsOnly: false`) and inspect `lockpicking.difficulty` and `lockpicking.successPercent` alongside your Lockpick skill (`/v1/self/sheet`) and carried lockpicks (`/v1/inventory`, often `category: "key"`). High-resistance quest doors (e.g., difficulty 700–800+) are effectively unpickable even with `Weaken Lock` for most characters and require the quest key or lever; only attempt lockpicking when `successPercent` is reasonable (e.g., `>= 10%` after buffs/debuffs). When unlocking a door (especially with a **finite-use quest key** or on timed/auto-relocking doors that re-lock in ~20–30s), **open and step through the doorway ASAP** into the next cell before pausing to map, plan, or inspect—once you are on the far side, an auto-relock cannot cost you a key charge.
- **Tricky AC Dungeon Geometry:** Classic AC dungeons contain curved 90° spiral stairwells, narrow bridges spanning pits, and ramps adjacent to open floor holes. When indoor A\* gets stuck repeatedly in a single cell on `h3d`, capture `GET /v1/screenshot` and inspect the 3D viewport visually rather than guessing from cell origins.
- **One-Way Pits:** Before jumping down a deep indoor drop (`> 3m`), verify the target cell's connected component in `GET /v1/world/cells` has a walkable exit or portal so you do not trap yourself in a one-way pit.
- **Indoor PVS-Scoped Entity Visibility:** The AC server scopes indoor entity spawns and state updates (including doors, levers, NPCs, and items) by **cell PVS (visibility)**, not raw 3D Euclidean distance. A door or lever 20m away behind non-PVS dungeon walls will not appear in `GET /v1/entities` and will not broadcast remote `isOpen` changes until you enter a cell with PVS to it.

## World Travel & Hubs

- **Town Network Layout:** The Town Network connects most mainland towns across four wings (Aluvian/North, Gharu'ndim/West, Sho/East, Annex/South). Some remote settlements are **not** directly in the Retail/ACE Town Network and must be reached via housing settlement portals, dungeon shortcuts, or overland runs.
- **Marketplace Spawn:** The Marketplace of Dereth spawn area is player trade stalls with no direct Town Network portal and no nearby NPC vendors. Use a town's `Portal to Town Network` or `/lifestone` to reach NPC vendors and town hubs.
- **Portal Drop Points:** Many outdoor and dungeon portal destinations spawn within 4–6m of a return portal. Sidestep away from non-target portals before moving so you do not accidentally bounce back through.
- **Shallow Water vs. Deep Water:** Shallow shoreline/lagoon water can be waded through when reaching cave mouths or beaches, whereas deep water blocks movement and acts as an impassable barrier around bays and islands.

## Vendors, NPCs & Inventory

- **Peace Mode for Interactions:** Switch to `peace` mode before NPC `inventory` `give` turn-ins or lockpicking (`use-item` with lockpick). Active combat stance or mid-cast busy state (`busy: spell-cast`) will reject inventory operations.
- **Shop Counters:** Vendors can be opened across shop counters from ~4–5m away; do not try to path directly onto the vendor's tile behind the counter.
- **Trade Notes:** Not every shopkeeper stocks Trade Notes—Archmages, Scriveners, and Provisioners reliably sell them. Remember `vendor-trade` `sells` sells **whole stacks**, so always `split` multi-unit Trade Note stacks first.
- **NPC Portal Summoning Delay:** When an NPC accepts a quest item or Trade Note to summon a temporary portal, their casting animation takes ~3–6 seconds before the portal entity appears in `GET /v1/entities`.
