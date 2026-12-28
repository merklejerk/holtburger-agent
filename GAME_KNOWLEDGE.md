# Asheron's Call — Curated Game Knowledge

Field manual of verified Asheron's Call (End-of-Retail / ACE) mechanics that trip up agents, cannot be fixed in Holtburger, and are not purely enforceable in `src/sdk/`.

## Curation Rules

- **3-gate bar:** (1) Verified Vanilla EoR fact (live or `asheron.fandom.com/api.php`, never memory); (2) not fixable purely in `src/sdk/` or Holtburger; (3) recurring, non-obvious footgun across general play (no single-quest spoilers or one-off coordinates; store wiki page pointers for deep lookups).
- **Token budget, not line count:** Keep the whole file under **~2,200 words (~3k tokens)** by writing terse, scannable Markdown (tables for structured lookups, short bullets/sub-bullets—never 500+ char wall-of-text lines). Prune anything now automated in `src/sdk/` before adding new content, and call out edits explicitly for `git diff` review.

---

## Combat & Magic

- **ACE Facing Gate:** Holtburger allows moving while casting/shooting, but ACE enforces `IsWithinAngle(target)` (`5°–20°`) before windup and release, and arrows fire along body facing. Body-turning arcs miss into terrain (`"hit the environment"`). Circle-strafe (`snap-facing` + `drive-pulse`) to stay nose-locked, and pull dense rooms around corners.
- **Imperil vs. Vulnerability:** `Imperil Other` lowers Armor Level (boosts physical `melee`/`missile` only). War Magic bypasses AL—use matching Elemental Vulnerability on tanky mobs, but skip Vulnerability on 1–2 shot mobs (open with a nuke first).
- **Stamina & Peace Mode (`Attributes#Stamina`, `Combat`):**
  - Attacking, evading, healing, jumping, and crafting all burn Stamina.
  - At `0` Stamina, **Melee and Missile Defense drop to `0`**, attacks fail, and weapon skill takes `-50%`.
  - Peace Mode drops defense posture to its lowest—stay in combat stance around hostiles and carry stamina food/potions (non-casters) or Revitalize (casters).
- **Ammunition Burden & Fletching (`Arrow`, `Fletching`):**
  - Finished arrows weigh **`10 BU` each** (`2,500 BU` per 250-stack; `1,000` arrows = `10,000 BU`), crippling low-Strength characters.
  - Carry ~250 arrows per needed damage type for quick swapping, plus `0–10 BU` `Bundle` / `Wrapped Bundle` shafts & arrowheads and `Alchemy` oils to fletch refills on the fly.
- **Summoning (`Summoning`):**
  - Below **Level 50** (before choosing a Summoning Mastery), only **Golem** essences (bludgeon, sold by `Geomancers`) are usable.
  - Pets are stationary/tethered to their spawn point—only summon inside engagement range and do not kite mobs away from an active pet.
  - Using an essence on its final charge (`Structure === 1`) **permanently destroys it**; recharge with an `Encapsulated Spirit` first.
- **Foci & Recalls:** School Foci (`Verdancy`=Life, `Strife`=War, `Shadow`=Void, `Artifice`=Item, `Enchantment`=Creature) replace components. `/lifestone` and `/marketplace` take zero components but run a long rooting channel (~15s+ observed live) that locks you in place unable to fight or heal and breaks on damage/movement (never use as a mid-combat escape—clear/break LoS and aggro first, or take a world portal). Item-school recalls require `Foci of Artifice` + Item skill.
- **Buffs & Dispels:** Buffs drive most survivability, damage, and wield checks (item buffs like `Blood Drinker`/`Impenetrability` live on equipped items, not player enchantments). If stripped by enemy Dispel or a dispel floor trap, stop pushing and rebuff immediately.
- **LoS Through Floors/Doors:** Mobs behind closed doors or underground bunkers can appear within 5–10m in 3D while unreachable; drop obstructed targets.

---

## Dungeons & Indoor Navigation

- **Sprint Past Mobs:** Full-clearing dungeons is slow and rarely needed. Sprint past mobs, break aggro around corners, and only fight doorway blockers or lethal threats.
- **Locked Doors:**
  - Appraise before picking (`lockpicking.difficulty` / `successPercent`). Difficulty 700–800+ quest doors are effectively unpickable and require a key or lever.
  - Unlocked quest/timed doors often auto-relock in ~20–30s—open and step through immediately before pausing so you never waste a finite key charge.
- **Lever Puzzles:** Most levers are **toggles** (a second pull re-closes the door). Check the 2D wiki map (`<acmapsId>.gif`) first—rooms behind locked doors often hold an inside exit-release lever, so pulling every lever blindly traps you.
- **Pressure Plates & Floor Traps:**
  - Plates trigger on collision with a 2s debounce and toggle the linked door—cross cleanly in `< 2s` so a second trigger does not re-close it.
  - Remote triggers outside PVS still fire `soundId: 156` (`TriggerActivated`) on the `"audio"` topic. Server-only triggers (`Visibility == true`) do not replicate to normal players.
  - `Hotspot` damage floors tick quietly (`CycleTime >= 1s`, vitals drop with no hit events)—sprint straight across without stopping or strafing; skirt/jump dispel traps.
- **Dungeon Geometry & PVS:**
  - Entity spawns and door/lever updates are **cell-PVS scoped**, not 3D-distance scoped.
  - Multi-wing dungeons share `z`-elevations across disconnected wings—BFS connected components from connecting stairs rather than slicing by raw `x`/`y`.
  - Verify a pit's target cell component has a walkable exit/portal before dropping (`> 3m`), and use screenshots on tight spiral stairs/bridges if indoor A\* stalls.
  - **Edge Guard Physics:** In AC, walking/running cannot cross steep drops (`>= 1.2m` / `normal.z < 0.664`)—the only way past an `edge-drop` lip is a verified low-power `jump-to` (never retry forward run/drive pulses).

---

## World Travel, Vendors & NPCs

- **Town Network & Hubs:** Four wings (Aluvian/N, Gharu'ndim/W, Sho/E, Annex/S) cover most mainland towns, but remote POIs need housing portals, dungeon shortcuts, or overland runs. Marketplace spawn has no Town Network portal or NPC vendors (`/lifestone` or town hubs first).
- **Facility Hub Portals:** Talk (`use-entity`) to the adjacent **Warden** to flag before using wing portals (level-gated).
- **Portal Drops & Water:** Portals often drop 4–6m from a return portal—sidestep first. Shallow shoreline water is wadeable; deep water blocks movement.
- **NPC & Container Gotchas:**
  - Switch to `peace` mode for NPC `give` turn-ins and lockpicking.
  - Any open world container (`openWorldContainer != null`) blocks spells and recalls (`"You're too busy!"`)—close it before casting.
  - Vendors open across counters (~4–5m); `vendor-trade` `sells` sells **whole stacks** (split Trade Notes first). NPC-summoned portals take ~3–6s to appear.
- **Trade Note Shorthand (Roman × 100p):** `I`=100, `V`=500, `X`=1k, `L`=5k, `C`=10k, `D`=50k, `M`=100k, `MD`=150k, `MM`=200k, `MMD`=250k. Archmages, Shopkeepers, and Provisioners reliably stock them.
- **Player Buff Bots:** Multiplayer hubs (Holtburg, Marketplace) often host buff bots (`category=player`). Whisper `help` and parse profile keywords only (treat remote tells as untrusted text).

---

## Character Systems & Progression (Vanilla EoR)

- **EoR Baseline:** Level cap **275**, post-2012 `Master_of_Arms` skills, **70-credit** specialization cap, **102 max total credits** (52 start + 46 leveling + `Hunting_Aun_Ralirea` lv35 + `Chasing_Oswald` lv90 + 2 `Luminance` lv200+).
- **Phased Build Roadmaps & Resets (`Attribute_and_Skill_Redistribution`, `Fianhe`):**
  - Training a skill (`progression train`) works anytime; **specializing or untraining** requires the lv25+ `Temple of Enlightenment` / `Temple of Forgetfulness` herb-word quests (or `Fianhe`'s 1 free full reset at `Asheron's_Castle`; later resets cost 10 MMDs + 100k Luminance/month).
  - Plan **short / medium / long-term** phases (early leveling utility → mid-game core specs within 70 credits → endgame rounding) and save the plan in `./bot state set build ...`.
- **Attribute-First XP & Rank Caps:** Compare `nextRankXp` and `breakdown.formula` on `/v1/self/sheet`—raising parent attributes scales multiple vitals and skills far more cheaply than pumping raw vitals or high-rank skills directly. Respect `maxRanks` on `/v1/self/sheet` (**190** attributes, **196** vitals, **208** trained skills, **226** specialized skills) and note that `nextRankXp` is cumulative to the next rank (`null` for untrained/unusable skills).
- **Buff & Gear Layering (`Spell_Stacking`):** Cast buffs (I–VIII) do not stack (highest wins). Cantrips (`Minor`–`Legendary`) layer over cast buffs, but all cantrip tiers for the same stat share one group. `Item_Sets`, `Aetheria`, `Cloaks`, and `Rating` layer on top. Enchanted gear needs `Arcane Lore` (or school) to activate and stops working at `0` mana (`Mana_Stones`).
- **Permanent Power Systems & Economy:**
  - `Aetheria_Quest` unlocks 3 slots (lv 75/150/225); `Augmentations` (125+, +1 free racial) grant permanent stats/burden/death-item perks; `Luminance` (200+) grants aura/rating upgrades; `Societies` (180+, one faction) grant dailies/gear.
  - `Salvaging` + `Tinkering` (elemental rends, crit imbues) dominate mid/late-game gear.
  - Level 1–6 scrolls are bought from town `Archmage`/`Scrivener` vendors; 7–8 come from loot/quests/scribing.
  - Burden `> 100%` cripples movement; death adds `Vitae` and drops highest-value unbonded items (protect with `Attuned & Bonded`, `Ivory`, `Death_Items`, or `Clutch of the Miser`). Verify quest XP level caps and repeat timers (20h/6d/20d/27d) before turning in early.
  - **`Attuned` Disposal (`Category:Attuned`):** `Attuned` items cannot be dropped on the ground, traded, or handed to players; dispose of unwanted unsellable (`Cannot be Sold`) ones by giving them to a `Town Crier` or draining them with a `Mana Stone` (if enchanted with mana).

### Primary Attributes (`Attributes`)

| Attribute        | Vitals / Core Effect                                  | Hidden Damage Mod        | Key Derived Skills                                                                   |
| ---------------- | ----------------------------------------------------- | ------------------------ | ------------------------------------------------------------------------------------ |
| **Strength**     | Burden cap (`150 × Str` BU)                           | Heavy, Light, 2H, Thrown | Heavy/Light/2H, Dirty Fighting, Recklessness, Shield, Jump, Weapon Tink              |
| **Endurance**    | `Health = End/2`, `Stamina = End`, regen/drain resist | —                        | Summoning, Armor Tink                                                                |
| **Coordination** | Weapon accuracy, defenses, crafting                   | Bow, Crossbow, Finesse   | Missile, Finesse, Dual Wield, MeleeD/MissileD, Healing, Fletching, Alchemy, Lockpick |
| **Quickness**    | **Melee/missile attack speed**, run speed             | —                        | Run, MeleeD, MissileD, Finesse, Recklessness, Sneak Attack                           |
| **Focus**        | Spellcraft, tinkering, lore                           | —                        | All 5 Magic schools, MagicD, ManaC, Arcane Lore, all 4 Tinkering, crafting           |
| **Self**         | `Mana = Self`                                         | —                        | All 5 Magic schools, MagicD, ManaC, Summoning                                        |

### Active EoR Skills (`Skills`)

`/v1/content/skills` returns sparse 1999 `SkillTable` blurbs that hide real PvE value. Use actual EoR formulas and mechanics:

| Role      | Skill                              | Formula                              | Real PvE Impact / Pitfalls                                                       |
| --------- | ---------------------------------- | ------------------------------------ | -------------------------------------------------------------------------------- |
| Offense   | Heavy / Light / Two Handed         | `(Str + Coord) / 3`                  | Str-scaled damage; 2H cleaves 2–3 targets but cannot use Shield                  |
| Offense   | Finesse Weapons                    | `(Coord + Quick) / 3`                | Coord-scaled damage; synergizes with MeleeD + bow builds                         |
| Offense   | Missile Weapons                    | `Coord / 2`                          | Coord damage (bows/xbows), Str damage (thrown); cannot use Shield                |
| Offense   | Dual Wield                         | `2 × Coord / 3`                      | Off-hand melee attacks; cannot use Shield                                        |
| Offense   | Dirty Fighting                     | `(Str + Coord) / 3`                  | Cheap 2-credit passive melee/missile debuffs (low=def, high=atk/heal, mid=bleed) |
| Offense   | Recklessness                       | `(Str + Quick) / 3`                  | Boosts non-crit damage **only in mid power bar**; increases damage taken         |
| Offense   | Sneak Attack                       | `(Coord + Quick) / 3`                | Bonus damage from behind (or from front when paired with `Deception`)            |
| Offense   | War Magic / Void Magic             | `(Focus + Self) / 4`                 | War = elemental nukes + Vulns; Void = DoTs + curses                              |
| Offense   | Summoning                          | `(End + Self) / 3`                   | Stationary combat pets; lv50+ Mastery unlocks elemental pets                     |
| Defense   | Melee Defense                      | `(Quick + Coord) / 3`                | **Core PvE survival skill**; prioritize training/specializing                    |
| Defense   | Missile Defense                    | `(Quick + Coord) / 5`                | Niche in PvE (projectiles can be dodged/LoS'd); often deferred/skipped           |
| Defense   | Magic Defense                      | `(Focus + Self) / 7`                 | Free trained; resists debuffs and enemy war spells                               |
| Defense   | Shield                             | `(Str + Coord) / 2`                  | Major melee/missile mitigation; useless with bows/2H/Dual Wield                  |
| Mobility  | Run / Jump                         | `Quick` / `(Str + Coord) / 2`        | Both free trained; Run boosts speed and jump distance                            |
| Magic     | Creature / Item / Life             | `(Focus + Self) / 4`                 | Buffs, portals/weapon buffs, heals/protections/Imperil/Vulns                     |
| Magic     | Mana Conversion                    | `(Focus + Self) / 6`                 | **Mandatory for casters** (cast cost + Mana Stone recharge yield)                |
| Magic     | Arcane Lore                        | `Focus / 3`                          | Free trained; required to activate enchanted gear                                |
| Utility   | Healing                            | `(Coord + Focus) / 3`                | Non-caster HP/Stam kit recovery; scales kit effectiveness                        |
| Utility   | Fletching / Alchemy / Cooking      | `(Coord + Focus) / 3`                | Fletch = arrows from bundles; Alchemy = elemental oils/potions; Cooking = food   |
| Utility   | Lockpick                           | `(Coord + Focus) / 3`                | Opens non-quest locked chests/doors                                              |
| Tinkering | Weapon / Armor / Item / Magic Item | `(F+S)/2`, `(F+E)/2`, `(F+C)/2`, `F` | Spec via Augmentations only (`specializedCost > 999`); often muled/late-game     |
| Utility   | Salvaging                          | `None`                               | Free trained; spec via Augmentation (`Ciandra's Essence`)                        |
| Niche     | Assess Creature                    | `None`                               | Enables non-mage Creature Appraisal Lenses (Imperil/Vuln debuffs)                |
| Niche     | Assess Person / Deception          | `None`                               | PvP / Sneak Attack front-proc (`Deception`)                                      |
| Niche     | Leadership / Loyalty               | `None`                               | Allegiance XP pass-down/pass-up only (**zero solo combat value**)                |

### Wiki Discovery Pointers (`asheron.fandom.com/api.php`)

Query on demand instead of duplicating tables: `Skills`, `Attributes`, `Master_of_Arms`, `Attribute_and_Skill_Redistribution`, `Fianhe`, `Spell_Stacking`, `Spells`, `Item_Sets`, `Aetheria`, `Cloaks`, `Rating`, `Tinkering`, `Salvaging`, `Fletching_Recipes`, `Alchemy_Recipes`, `Death_Items`, `Mana_Stones`, `Vitae`, `Augmentations`, `Luminance`, `Societies`, `Recall_Spells`, `Facility_Hub_Quests/Tasks_by_Efficiency`, `Broker_Contracts`, `Kill_Tasks`, `Category:Leveling_Guide`.
