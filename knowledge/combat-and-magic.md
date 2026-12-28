# Combat & Magic Mechanics (Vanilla EoR)

Detailed combat, magic, summoning, and survival rules for Asheron's Call (End-of-Retail / ACE).

## Facing, Movement & Targeting

- **Server Facing Gate:** Holtburger allows moving while casting/shooting, but the server enforces `IsWithinAngle(target)` (`5°–20°`) before windup and release, and arrows fire along body facing. Body-turning arcs miss into terrain (`"hit the environment"`). Circle-strafe (`snap-facing` + `drive-pulse`) to stay nose-locked, and pull dense rooms around corners.
- **LoS Through Floors & Doors:** Mobs behind closed doors or underground bunkers can appear within 5–10m in 3D while unreachable. Drop obstructed targets rather than firing into geometry.
- **Imperil vs. Vulnerability:** `Imperil Other` lowers Armor Level (boosts physical `melee`/`missile` only). War Magic bypasses AL—use matching Elemental Vulnerability on tanky mobs, but skip Vulnerability on 1–2 shot mobs (open with a nuke first).

## Stamina, Peace Mode & Vitae

- **Stamina (`Attributes#Stamina`, `Combat`):**
  - Attacking, evading, healing, jumping, and crafting all burn Stamina.
  - At `0` Stamina, **Melee and Missile Defense drop to `0`**, attacks fail, and weapon skill takes `-50%`.
  - Carry stamina food/potions (non-casters) or `Revitalize` (casters).
- **Peace Mode:** Drops defense posture to its lowest—stay in combat stance around hostiles and only enter `peace` briefly for NPC `give` turn-ins, corpse looting, or lockpicking.
- **Vitae Death Spiral (`Vitae`):**
  - Death adds Vitae penalty (stacking up to **-40% to all attributes and skills**) and drops highest-value unbonded items.
  - Vitae can silently drop skills/attributes below weapon wield requirements, armor/cantrip Arcane Lore checks, or spell-cast skill thresholds—causing repeat deaths if you charge straight back in.
  - Recover your corpse safely, re-equip/verify gear activation, and work off heavy Vitae on safer targets or quest XP before resuming lethal rooms.

## Ammunition Burden & Fletching (`Arrow`, `Fletching`)

- Finished arrows weigh **`10 BU` each** (`2,500 BU` per 250-stack; `1,000` arrows = `10,000 BU`), crippling low-Strength characters.
- Carry ~250 arrows per needed damage type for quick swapping, plus `0–10 BU` `Bundle` / `Wrapped Bundle` shafts & arrowheads and `Alchemy` oils to fletch refills on the fly.

## Summoning (`Summoning`, `Summoning_Mastery`)

- Below **Level 50** (before choosing a Summoning Mastery), only **Golem** essences (bludgeon, sold by `Geomancers`) are usable.
- At **Level 50**, complete `Summoning_Mastery` to unlock elemental/specialized pets—skipping it leaves Summoning stuck on weak Golems.
- Pets are stationary/tethered to their spawn point—only summon inside engagement range and do not kite mobs away from an active pet.
- Using an essence on its final charge (`Structure === 1`) **permanently destroys it**; recharge with an `Encapsulated Spirit` first.

## Foci, Buffs, Dispels & Recalls

- **School Foci:** `Verdancy` (Life), `Strife` (War), `Shadow` (Void), `Artifice` (Item), and `Enchantment` (Creature) replace taper/scarab components. Item-school recalls require `Foci of Artifice` + Item Magic skill.
- **Buffs & Dispels:** Buffs drive most survivability, damage, and wield checks (item buffs like `Blood Drinker` / `Impenetrability` live on equipped items, not player enchantments). If stripped by enemy Dispel or a dispel floor trap, stop pushing and rebuff immediately.
- **Non-Mage Buff Options:** Characters without Creature/Item/Life trained rely on permanent self-buff gems (e.g., `Blackmoor's Favor`), healing kits + stamina food, player buff bots (in multiplayer hubs), or eventually training buff schools.
- **Recalls Under Fire:** `/lifestone` and `/marketplace` take zero components but run a long rooting channel (~15s+) that locks you in place unable to fight or heal and breaks on damage or movement. Never use them as a mid-combat escape—clear/break LoS and aggro first, or take a world portal.
