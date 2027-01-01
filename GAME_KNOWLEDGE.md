# Asheron's Call — Quick Footgun Index (`GAME_KNOWLEDGE.md`)

Always-loaded survival cheat-sheet of **silent, irreversible, or instant-death** Vanilla EoR mechanics (things an agent won't know to look up beforehand), plus a situation-indexed directory into `knowledge/*.md`.

## Curation Rules

- **3-gate bar (`GAME_KNOWLEDGE.md` and `knowledge/*.md`):** (1) Verified Vanilla EoR fact (live or `asheron.fandom.com/api.php`, never memory); (2) not fixable purely in `src/sdk/` or Holtburger; (3) recurring, non-obvious general-play impact (store wiki pointers, not giant tables).
- **Tiered budget:** Keep this file `<= 6 KB` (enforced by `test/docs-budget.test.ts`) for always-true traps; put deeper mechanics into `knowledge/*.md`. Flag edits for `git diff` review.

---

## Always-Active Footguns (True Surprises)

- **`0` Stamina = `0` Defense:** Attacking, evading, healing, and jumping burn Stamina. At `0` Stamina, **Melee and Missile Defense drop to `0`**, attacks fail, and weapon skill takes `-50%`.
- **Peace Mode = Lowest Defense:** Stay in combat stance around hostiles; only drop to `peace` briefly for NPC `give` turn-ins, crafting `use-item`, corpse looting, or lockpicking.
- **Final Summon Charge Destroys Essence:** Using a summoning essence at `Structure === 1` **permanently destroys it**—recharge with an `Encapsulated Spirit` first.
- **Equipped-Item Appraisal Includes Active Buffs:** Appraising equipped gear returns **buffed** stats. Never compare raw equipped numbers against unbuffed backpack loot without normalizing out castable buffs.
- **Buff Bots Have a Hard Self-Only Ceiling:** Buff bots cast **Creature**, **Life** (all 7 protections), and **wielded weapon buffs** (`Blood Drinker`, `Heart Seeker`, `Swift Killer`, `Defender`)—they **CANNOT** cast **armor `Impenetrability` / `Banes`** (huge vs. melee!) or **`Portal Ties` / `Recalls`**, which require self-trained `Item Enchantment`. Item appraisal omits `remainingSeconds` on active armor buffs, so force-refresh them on buffbot visits (`buff --force`). Also verify all 7 Life protections (`sheet.resistances == 0.35`) before leaving—buff bots cast protections last and skip them if you walk away early.
- **Ammo Weight Trap (`5 BU`/Arrow):** Wrapped arrow combines on ACE yield `1,000` arrows (`5,000 BU`/stack). Carrying multiple 1,000-arrow stacks instantly overburdens (`>= 100%` cripples speed & defense); carry ~250–350 per active element + light `0–15 BU` fletching/alchemy refills.
- **`vendor-trade` `sells` Sells Whole Stacks:** Always split multi-unit stacks (e.g., Trade Notes) first via `inventory` `split` and sell `outcome.createdItem.guid`.
- **Open World Container Blocks Spells & Recalls:** Close `openWorldContainer` before casting or recalling (`"You're too busy!"`).
- **Never Recall Under Fire & Portal Gem Trap:** `/lifestone` and `/marketplace` run a ~15s+ rooting channel that breaks on damage/movement; **Item Enchantment recall spells** (`Primary`/`Secondary`/`Portal`/`Lifestone Recall`) cast faster than even reusable portal gems (e.g. `Facility Hub Portal Gem`). Single-use Archmage town `Portal Gem`s **spawn a `Gateway` portal beside you** instead of teleporting directly—you must `use-entity` the spawned `Gateway`.
- **Edge Guard Requires `jump-to`:** Walking cannot cross drops `>= 1.2m` (`normal.z < 0.664`); never retry run/drive pulses on `edge-drop`.
- **Vitae Death Spiral:** Death stacks up to **-40% to all attributes & skills**, silently breaking wield/Arcane Lore checks. Clear Vitae (`>= 10%`) safely before lethal dungeons.
- **Mana Stone Trap:** Enchanted gear stops working at `0` mana. **Never** use a rechargeable `Mana Stone` on a kept item (`stone → item` **destroys** it to drain mana); use **`stone → self`** to recharge equipped gear.
- **`Attuned` Disposal:** `Attuned` items cannot be dropped or traded; dispose of unsellable ones via a `Town Crier` or `Mana Stone` drain.

---

## Situation → Manual Lookup Index

Read or grep the matching manual when the situation arises:

| Situation / Question                                                                           | Where to Look                                                                    |
| ---------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------- |
| Fighting new archetypes, elemental weaknesses, Hollows, summons, arrow crafting/fletching      | [`knowledge/combat-and-magic.md`](knowledge/combat-and-magic.md)                 |
| Locked/lever/trap dungeons, Town Network / Facility Hub / Lifestone routes, buff bots, vendors | [`knowledge/dungeons-and-travel.md`](knowledge/dungeons-and-travel.md)           |
| Comparing looted armor/weapons/cantrips/cloaks, Tinkering/Salvaging, Mana Stones, Death Items  | [`knowledge/gear-and-economy.md`](knowledge/gear-and-economy.md)                 |
| Build roadmap, `maxRanks`, credit allocation, `Item Enchantment`/respec ROI, level-band quests | [`knowledge/progression-and-builds.md`](knowledge/progression-and-builds.md)     |
| Raw `./bot cmd` schemas (`vendor-trade`, `inventory`, `use-item`, `steer`, `server-cmd`)       | [`docs/LIVE_API_GOTCHAS.md`](docs/LIVE_API_GOTCHAS.md)                           |
| Writing or editing `src/tasks/*.ts`, `local-tasks/*.ts`, or `h3d` 3D floor overlays            | [`docs/TASK_AUTHORING.md`](docs/TASK_AUTHORING.md)                               |
| Subagent operating charters                                                                    | [`STRATEGIST.md`](STRATEGIST.md) · [`SRE.md`](SRE.md) · [`CRITIC.md`](CRITIC.md) |
