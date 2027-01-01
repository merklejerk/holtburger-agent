# Combat & Magic Mechanics (Vanilla EoR)

Detailed combat, magic, summoning, and survival rules for Asheron's Call (End-of-Retail / ACE).

## Facing, Movement & Targeting

- **Facing, Corner-Tanking & Rear-Arc Penalty:** When wielding a melee weapon, attacks from the flanks/rear impose a **`-20%` Melee Defense penalty** (and shields only protect the front `~180°` arc). Against melee packs, **back into a corner or hug a wall** rather than standing surrounded in the open—this prevents rear-arc penalties and dramatically cuts stamina drain from blocked/evaded hits.
- **Server Facing Gate:** Holtburger allows moving while casting/shooting, but the server enforces `IsWithinAngle(target)` (`5°–20°`) before windup and release, and arrows fire along body facing. Body-turning arcs miss into terrain (`"hit the environment"`). Circle-strafe (`snap-facing` + `drive-pulse`) to stay nose-locked, and pull dense rooms around corners.
- **LoS Through Floors & Doors:** Mobs behind closed doors or underground bunkers can appear within 5–10m in 3D while unreachable. Drop obstructed targets rather than firing into geometry.
- **Imperil vs. Vulnerability:** `Imperil Other` lowers Armor Level (boosts physical `melee`/`missile` only). War Magic bypasses AL—use matching Elemental Vulnerability on tanky mobs, but skip Vulnerability on 1–2 shot mobs (open with a nuke first). **Melee Imperil:** Enemy debuffs roll against target `Magic Defense`, and swapping off a melee weapon (`Life Magic` wand or `Assess Creature` Lens) drops attack uptime and cleave DPS—apply `Imperil` selectively on tough high-AL targets rather than trash mobs, and check `Life_Magic_Alternatives` (e.g., cast-on-strike `Princely`/`Royal` Runed weapons avoid swaps).

## Stamina, Peace Mode & Vitae

- **Stamina (`Attributes#Stamina`, `Combat`):**
  - Attacking, evading, **being attacked**, healing, jumping, and crafting all burn Stamina. Eating stamina food while surrounded by hard-hitting mobs will be drained again within seconds unless you disengage or thin the pack.
  - At `0` Stamina, **Melee and Missile Defense drop to `0`**, attacks fail, healing kits fail deterministically (`"You're Exhausted!"`), and weapon skill takes `-50%`. Note that healing kits with Stamina available still fail via RNG (more often at low HP), so retrying a non-exhausted heal fail immediately is normal.
  - Carry stamina food/potions (non-casters) or `Revitalize` (casters). For **non-Life casters** (Void/War) facing mana downtime, consider the **`Casting Stein`** (`Ulgrim's Casting Stein` quest, any level, `ALore 50`, `Spellcraft 200`, `50 BU`, built-in `Stamina to Mana Self IV`) to convert stamina into mana out of combat instead of stalling on long lying rests. Out of combat, **lie down / sleep (`set-rest-posture: "lying"`)** in `peace` mode to regenerate Stamina/Health/Mana rapidly for free instead of burning consumables—never rest near active hostiles because `peace` drops Defense.
- **Peace Mode:** Drops defense posture to its lowest—stay in combat stance around hostiles (even unarmed `melee` stance grants full Melee Defense) and only enter `peace` briefly for NPC `give` turn-ins, corpse looting, or lockpicking.
- **Vitae Death Spiral & Corpse Recovery (`Vitae`):**
  - Death adds Vitae penalty (stacking up to **-40% to all attributes and skills**) and drops highest-value unbonded items.
  - Vitae silently drops skills/attributes below weapon wield requirements, armor/cantrip Arcane Lore checks, or spell-cast skill thresholds—and slashes Defense, causing repeat deaths if you charge straight back in.
  - **Never rush a mob train onto a corpse under heavy Vitae (`>= 10%`).** Burn off Vitae on safe targets/quests first, verify weapon skill and armor coverage, and either peel 1–2 mobs at a time to clear your way in or postpone/abandon low-value corpse recovery until stronger.

## Ammunition Burden & Fletching (`Arrow`, `Fletching`)

- Vendor/base arrows weigh `5–10 BU` each (check live burden before stocking multiple 250-stacks; `Greater Deadly` arrows are `5 BU`).
- **Always upgrade past vendor defaults once `Fletching` + `Alchemy` clear the combine (`100–120` diff for `Deadly`):** `Armor Piercing Arrow` (`9–10` dmg) → `Greater` (`13.5–15`, `Bloodseeker Oil`) → **`Deadly` (`24–30`, `~3×`, `Concentrated Bloodhunter Oil` / `Stibnite Pea` + `Concentrated Aqua Incanta`; `1,000` arrows per `Wrapped` combine, `5 BU` each live on ACE)** → `Greater Deadly` (`32–40`, `~4×`, `5 BU`). Same oil chain upgrades elemental arrows (`Acid`/`Fire`/`Frost`/`Lightning`).
- Carry ~250 arrows per needed damage type for quick swapping, plus `0–15 BU` `Bundle` / `Wrapped Bundle` shafts, arrowheads, and `Alchemy` oils to fletch refills on the fly.

## Summoning (`Summoning`, `Summoning_Mastery`)

- Below **Level 50** (before choosing a Summoning Mastery), only **Golem** essences (bludgeon, sold by `Geomancers`) are usable.
- At **Level 50**, complete `Summoning_Mastery` to unlock elemental/specialized pets—skipping it leaves Summoning stuck on weak Golems.
- Pets are stationary/tethered to their spawn point—only summon inside engagement range and do not kite mobs away from an active pet.
- Using an essence on its final charge (`Structure === 1`) **permanently destroys it**; recharge with an `Encapsulated Spirit` first.

## Foci, Buffs, Dispels & Recalls

- **School Foci:** `Verdancy` (Life), `Strife` (War), `Shadow` (Void), `Artifice` (Item), and `Enchantment` (Creature) let you cast that school using **only `Scarabs` and `Prismatic Tapers`** (replacing colored tapers, herbs, powders, and talismans). `Prismatic Tapers` are only used when you carry the matching school's Focus. Each Focus is sold by Scriveners for `25,000p` (`500` base value × `50` sell multiplier) and occupies one **side-pack container slot** (the 7-pack cap, not a regular inventory slot; `Attuned`, `Bonded`). Item-school recalls require `Foci of Artifice` + Item Magic skill.
- **Buffs & Dispels (Make-or-Break Power Gap):** Full buffs (`Impenetrability`, `Banes`, `Melee Defense`, `Blood Drinker`, attribute VI–VIIIs) are worth **30–50+ effective levels** of survivability and DPS (item buffs live on equipped items, not player enchantments). In EoR, casting `Impenetrability` or a `Bane` directly on **self** hits every equipped armor piece in a single cast—do not waste casts buffing pieces one by one. A nominal-level dungeon that is easy with buff bots can be lethal solo without buffs—if unbuffed solo, step down content difficulty until self-buffs are trained, and if stripped by enemy Dispel or a dispel floor trap, stop pushing and rebuff immediately.
- **Non-Mage Buff Options:** Characters without Creature/Item/Life trained rely on permanent self-buff gems (e.g., `Blackmoor's Favor`), healing kits + stamina food, player buff bots (in multiplayer hubs), or **`Master Enchanter` in the `Facility Hub`** (sells one-shot `Armor Other IV` + all 7 `Protection Other IV`s + all 6 `Attribute Other IV`s—wiki lists `200p`/`400p`, **verified live on ACE at `800p` each**; eliminates training `Life Magic` solely for Lv IV protections during mid-game solo play!). Verify live prices and buff duration via `vendor` before respec.
- **Recalls Under Fire:** Client recalls (`{"kind":"recall","destination":"lifestone"}` / `"marketplace"`, never `server-cmd`) run a long rooting channel (~15s+) that breaks on damage or movement—never rely on recalls as an escape hatch under fire (see `knowledge/dungeons-and-travel.md` for portal-gem cast times and escape routing).
