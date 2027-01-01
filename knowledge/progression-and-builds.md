# Character Systems, Skills & Progression (Vanilla EoR)

End-of-Retail character progression mechanics, leveling bands, attribute/skill formulas, and wiki discovery pointers.

## EoR Progression Baseline

- **Caps & Credits:** Level cap **275**, post-2012 `Master_of_Arms` skills, **70-credit** specialization cap, **102 max total credits** (52 start + 46 leveling + `Hunting_Aun_Ralirea` lv35 + `Chasing_Oswald` lv90 + 2 `Luminance` lv200+).
- **Phased Build Roadmaps & Resets (`Attribute_and_Skill_Redistribution`, `Fianhe`):**
  - Training a skill (`progression train`) works anytime; **specializing or untraining** requires the lv25+ `Temple of Enlightenment` / `Temple of Forgetfulness` herb-word quests (or `Fianhe`'s 1 free full reset at `Asheron's_Castle`; later resets cost 10 MMDs + 100k Luminance/month).
  - Plan **short / medium / long-term** phases (early leveling utility → mid-game core specs within 70 credits → endgame rounding) and save targets in `./bot strategist set build ...`.
  - **Mid-Game Focus vs. "Master of None":** Early/mid-game credits and XP are tight—before adding magic or utility schools, check starting attributes, `<Skill>_Alternatives`, and whether low-rank utility directly multiplies the core build vs. splitting credits/XP into a competing archetype (e.g., half-ranked `Summoning` alongside melee). Prefer minimal-rank core multipliers (self-buffs/debuffs) over parallel archetypes; defer hybrid/luxury schools until late-game credits open up.
- **Attribute-First XP & Rank Caps:** Compare `nextRankXp` and `breakdown.formula` on `/v1/self/sheet`—raising parent attributes scales multiple vitals and skills far more cheaply than pumping raw vitals or high-rank skills directly. Respect `maxRanks` on `/v1/self/sheet` (**190** attributes, **196** vitals, **208** trained skills, **226** specialized skills); `nextRankXp` is **cumulative** to the next rank (`null` when untrained/unusable or at cap).

## Level-Band Progression Milestones

**Buff-Coverage Calibration:** Wiki level bands assume buffed players (buff bots or trained Creature/Item/Life self-buffs). On pure solo servers without buff bots, an unbuffed character has far lower effective defense and mitigation—prioritize training self-buff schools early and step down 15–25+ levels of dungeon difficulty until buffs are active.

Always verify exact quest prerequisites, min/max level gates, and repeat timers (`20h`/`6d`/`20d`/`27d`) via `asheron.fandom.com/api.php` before traveling:

| Level Band  | Primary XP & Gear Signposts                                                                                                                                                                                                               | Key Traps / Gates                                                                                                                   |
| ----------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| **1–50**    | `Facility_Hub_Quests` (massive bracketed XP + starter weapons/armor + fast wing portals), Town Kill Tasks, early `Broker_Contracts`, Exploration Society quests.                                                                          | Facility Hub quests **cap out at Level 50** (and individual wing quests have lower caps). Talk to the Warden to flag each wing.     |
| **50–100**  | `Summoning_Mastery` (at lv 50 for summoners), Tusker Island / Olthoi dungeons, `Broker_Contracts`, Glenden Wood / Wai Jhou / Silyun / Vissidal arcs, quest/Explorer/Society weapons & cantrip loot, `Aetheria_Quest` slot 1 at **lv 75**. | Starter/Pathwarden gear falls off hard past 40–50; prioritize weapon upgrades (Rend/Slayer/tinkered) and full cantrip/set coverage. |
| **100–180** | Dark Isle, Tou-Tou, Graveyard, higher Kill Tasks & `Broker_Contracts`, `Augmentations` (**lv 125+**, +1 free racial), `Aetheria` slot 2 (**lv 150**), Tinkered/Imbued loot-gen sets.                                                      | High-end mobs dispel/hollow; keep Mana Stones, buff coverage, and Death Item protection current.                                    |
| **180–275** | `Societies` (**lv 180+**, one faction: dailies + armor/weapons), `Luminance` (**lv 200+**: auras, ratings, +2 skill credits), `Aetheria` slot 3 (**lv 225**), endgame quests & Legendary cantrips.                                        | Skill-credit specialization budget caps at 70—plan final respec before spending late credits.                                       |

## Primary Attributes (`Attributes`)

| Attribute        | Vitals / Core Effect                                  | Hidden Damage Mod        | Key Derived Skills                                                                                                                                      |
| ---------------- | ----------------------------------------------------- | ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Strength**     | Burden cap (`150 × Str` BU)                           | Heavy, Light, 2H, Thrown | Heavy/Light/2H, Dirty Fighting, Recklessness, Shield, Jump, Weapon Tink (**also cheap burden relief on low-Str casters/archers when `burden >= 0.80`**) |
| **Endurance**    | `Health = End/2`, `Stamina = End`, regen/drain resist | —                        | Summoning, Armor Tink                                                                                                                                   |
| **Coordination** | Weapon accuracy, defenses, crafting                   | Bow, Crossbow, Finesse   | Missile, Finesse, Dual Wield, MeleeD/MissileD, Healing, Fletching, Alchemy, Lockpick                                                                    |
| **Quickness**    | **Melee/missile attack speed**, run speed             | —                        | Run, MeleeD, MissileD, Finesse, Recklessness, Sneak Attack                                                                                              |
| **Focus**        | Spellcraft, tinkering, lore                           | —                        | All 5 Magic schools, MagicD, ManaC, Arcane Lore, all 4 Tinkering, crafting                                                                              |
| **Self**         | `Mana = Self`                                         | —                        | All 5 Magic schools, MagicD, ManaC, Summoning                                                                                                           |

## Active EoR Skills (`Skills`)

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

## Wiki Discovery Pointers (`asheron.fandom.com/api.php`)

Query on demand instead of duplicating tables: `Skills`, `Attributes`, `Master_of_Arms`, `Attribute_and_Skill_Redistribution`, `Fianhe`, `Spell_Stacking`, `Spells`, `Item_Sets`, `Aetheria_Quest`, `Cloaks`, `Rating`, `Tinkering`, `Salvaging`, `Fletching_Recipes`, `Alchemy_Recipes`, `Death_Items`, `Mana_Stones`, `Vitae`, `Augmentations`, `Luminance`, `Societies`, `Recall_Spells`, `Summoning_Mastery`, `Facility_Hub_Quests/Tasks_by_Efficiency`, `Broker_Contracts`, `Kill_Tasks`, `Category:Leveling_Guide`.
