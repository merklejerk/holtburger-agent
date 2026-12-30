# Asheron's Call — Quick Footgun Index (`GAME_KNOWLEDGE.md`)

Always-loaded survival cheat-sheet of **silent, irreversible, or instant-death** Vanilla EoR mechanics plus a progressive-disclosure index into `knowledge/*.md`.

## Curation Rules

- **3-gate bar (applies to this file and all `knowledge/*.md`):** (1) Verified Vanilla EoR fact (live or `asheron.fandom.com/api.php`, never memory); (2) not fixable purely in `src/sdk/` or Holtburger; (3) recurring, non-obvious general-play impact (no single-quest spoilers or giant lookup tables—store wiki page pointers instead).
- **Tiered layout:** Keep _this_ file compact (~500–700 words) for **always-true traps** that bite before you would think to look them up. Put deeper mechanics into the topic files under `knowledge/` so Tactical stays lean and Strategist/Tactical can load or grep them on demand. Call out knowledge edits explicitly for `git diff` review.

---

## Always-Active Footguns (Never Forget)

- **`0` Stamina = `0` Defense:** Attacking, evading, healing, and jumping burn Stamina. At `0` Stamina, **Melee and Missile Defense drop to `0`**, attacks fail, and weapon skill takes `-50%`.
- **Peace Mode = Lowest Defense:** Stay in combat stance around hostiles; only drop to `peace` briefly for NPC `give` turn-ins, corpse looting, or lockpicking.
- **Final Summon Charge Destroys Essence:** Using a summoning essence at `Structure === 1` **permanently destroys it**—recharge with an `Encapsulated Spirit` first.
- **Equipped-Item Appraisal Includes Active Buffs:** Appraising equipped weapons/armor returns **buffed** stats (active item spells + wielder auras). Never compare raw equipped numbers against unbuffed backpack loot without normalizing out castable buffs—see `knowledge/gear-and-economy.md`.
- **`vendor-trade` `sells` Sells Whole Stacks:** Always split multi-unit stacks (e.g., Trade Notes) first via `inventory` `split` and sell `outcome.createdItem.guid`.
- **Open World Container Blocks Spells & Recalls:** Close `openWorldContainer` before casting or recalling (`"You're too busy!"`).
- **Never `/lifestone` or `/marketplace` Under Fire (and Reusable Portal Gems Are Not Instant):** `/lifestone` and `/marketplace` run a ~15s+ rooting channel that breaks on damage/movement. Reusable portal gems (e.g., `Facility Hub Portal Gem`) still have a ~3s cast where a mob train can kill you; only single-use consumable portal gems sold by NPCs fire near-instantly.
- **Buffs Are Make-or-Break:** Full buffs (`Impenetrability`, `Banes`, `Melee Defense`, `Blood Drinker`, attributes) represent ~30–50+ effective levels of survivability. Unbuffed solo characters cannot blindly run nominal-level dungeons designed around buffed players.
- **Edge Guard Requires `jump-to`:** Walking/running cannot cross drops `>= 1.2m` (`normal.z < 0.664`); never retry forward run/drive pulses on `edge-drop`.
- **Vitae Death Spiral & Sunk-Cost Corpse Runs:** Death stacks Vitae up to **-40% to all attributes & skills**, silently breaking wield/cast checks. Work off heavy Vitae (`>= 10%`) on safe content before re-entering lethal dungeons—never throw body after body at a mob-packed corpse.
- **Zero-Mana Gear & Mana Stone Trap:** Enchanted armor/cantrips stop working silently at `0` mana. **Never** use a rechargeable `Mana Stone` directly on a kept item (`stone → item` **destroys** it to drain mana); use **`stone → self`** to recharge equipped gear (only single-use `Mana Charges` target a kept item).
- **`Attuned` Disposal:** `Attuned` items cannot be dropped or traded; dispose of unsellable ones via a `Town Crier` or `Mana Stone` drain.

---

## Topic Manuals (`knowledge/` & `STRATEGIST.md`)

Read or grep the relevant manual on demand:

| File                                                                         | When to Read                                                                                                                                |
| ---------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| [`knowledge/combat-and-magic.md`](knowledge/combat-and-magic.md)             | Fighting new archetypes, tuning magic/missile/summon tactics, managing dispels/Vitae, or arrow burden/fletching.                            |
| [`knowledge/dungeons-and-travel.md`](knowledge/dungeons-and-travel.md)       | Entering locked/lever/trap dungeons, planning Town Network / Facility Hub / Lifestone routes, or dealing with vendors/buff bots.            |
| [`knowledge/gear-and-economy.md`](knowledge/gear-and-economy.md)             | Comparing looted weapons/armor/cantrips/cloaks against buffed equipped gear, Tinkering/Salvaging, Mana Stones, Death Items, or Trade Notes. |
| [`knowledge/progression-and-builds.md`](knowledge/progression-and-builds.md) | Drafting or updating a build roadmap, spending skill credits/XP (`maxRanks`), respecs, or choosing level-band quests/zones (1–275).         |
| [`STRATEGIST.md`](STRATEGIST.md)                                             | **Strategist subagent only** — read-only meta audit rubric and exact JSON schemas for `strategy`, `build`, and `loot-rules`.                |
