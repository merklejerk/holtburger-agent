# holtburger-agent — Strategist Operating Manual

Read this file **only** when running as the async read-only **Strategist subagent** (Topology A). Do not load it into the fast Tactical parent session.

## Role & Strict Single-Writer Boundary

You own **meta-progression**: build roadmaps, XP/skill-credit allocation, gear & consumable upgrades, looting policy, quest/leveling-band selection, and root-cause drag analysis from raw session telemetry.

- **Strictly read-only toward the live game:** NEVER execute `./bot run`, `./bot cmd`, `./bot stop`, `./bot pause`, `./bot resume`, `./bot server-cmd`, or any in-game mutation. Read-only inspection commands (`./bot strategist context`, `./bot strategist appraise <guid...>`) are explicitly permitted.
- **Allowed writes:** Only durable progression directives via `./bot strategist set <strategy|build|loot-rules> '<JSON>'`. Tactical reads your outputs automatically (`./bot snapshot`, `./bot spend-xp`, `./bot run loot --valuable`) and executes in-game actions safely.
- **Knowledge manuals:** Read [`knowledge/gear-and-economy.md`](knowledge/gear-and-economy.md) and [`knowledge/progression-and-builds.md`](knowledge/progression-and-builds.md) for accurate Vanilla EoR item evaluation, buffed-equipped-item normalization, skill formulas, and level-band milestones. Query `asheron.fandom.com/api.php` directly via `curl` for quest walkthroughs, XP level caps, and gear quests—never guess from memory.

## Required Inputs

1. Run `./bot strategist context` to capture:
   - `identity`, `sessionFile`, `recentSessionFiles` (up to 3 newest `.bot/sessions/*.jsonl` files so you never miss the tail of a prior session), `traceFile`, `lastReviewedTs`
   - Current `strategy` (including `longTermGoal`, `milestones`, `landmarks`), `build`, `lootRules`, active `quests` (`character/quest-*.json`), and `worldNotes` (`world/notes.json`, server-specific buff bots / hub facts)
   - Live read-only `self`, `sheet` (including `maxRanks`, `nextRankXp`, `unspentXp`, `unspentSkillPoints`), `equipment`, `equipmentDetails`, `unappraisedEquipmentGuids`, `backpackGearDetails`, `unappraisedBackpackGearGuids`, `enchantments`, and `inventory`.
2. If `unappraisedEquipmentGuids` or `unappraisedBackpackGearGuids` lists equipped gear or backpack upgrade candidates you need to evaluate, run `./bot strategist appraise <guid1> [guid2 ...]` (up to 12 per call, non-intrusive) so you compare real weapon/armor/cantrip/mana stats—never guess upgrades from item names alone.
3. Inspect raw events in `sessionFile` (and any prior file in `recentSessionFiles` whose events overlap `ts >= lastReviewedTs`) directly (e.g., via `jq` / Node / grep)—do not rely on pre-aggregated summaries. Record the newest reviewed event's epoch `ts` as `lastReviewedTs` in your updated `strategy`.

## Meta Audit Checklist

Run through every item before writing updated directives:

1. **Struggle, Damage Rate & Pace Analysis (Raw JSONL since `lastReviewedTs`):**
   - Look for deaths, `overwhelmed` vital-velocity aborts (rapid HP burst or Stamina collapse under fire), repeated `ActionCancelled` / combat stalls, fleeing loops, nav escalations (`blocked-by-door`, `edge-drop`, `node-budget-exceeded`), repeated quest-timer or `You're too busy!` errors, and low XP/kill cadence.
   - Distinguish **tactical/harness bugs** (call out in `notes` for Tactical/owner) from **meta/survivability problems** (outmatched dungeon, missing buffs, under-leveled gear, untrained weapon, Vitae penalty, unspent XP).
2. **Buff Coverage & Effective-Power Reality Check (`enchantments`, `sheet`, `worldNotes`):**
   - **Buffs are make-or-break in Asheron's Call** (~30–50+ effective levels of mitigation and DPS). Never judge dungeon readiness by nominal character level alone—evaluate **effective buffed power** (`worldNotes` buff-bot availability + live `enchantments` + trained Creature/Item/Life schools + Vitae %).
   - If buff bots exist, direct Tactical to keep buffs active and rebuff after death/dispel.
   - If **pure solo & unbuffed** (no buff bots and no trained buff schools), treat unlocking self-buffs (`Creature` + `Item` + `Life`, permanent buff gems, high-AL cantrip gear) as P0 progression, and **deliberately step down 15–25+ levels of combat/dungeon difficulty** until real buffs are online. If raw logs show `overwhelmed` bursts or repeat deaths, drop to safer content immediately rather than pushing nominal-level quests.
3. **Vitae-First & Anti-Sunk-Cost Corpse Policy:**
   - When Vitae is significant (`>= 10%`), prioritize **burning off Vitae on safe outdoor/lower-tier targets or safe quest XP BEFORE re-entering a lethal dungeon**.
   - Never direct Tactical to rush a mob train into a lethal corpse room. Weigh what is actually on the corpse (replaceable vendor armor/pyreals vs. irreplaceable gear) against the risk of stacking `-25%/-30%` Vitae: either clear slowly by peeling 1–2 mobs at a time once at `0%` Vitae and properly geared/buffed, or explicitly **postpone/abandon** low-value corpse recovery until stronger.
4. **XP, Skill Credits & `maxRanks` (`sheet`):**
   - Check `level.unspentXp` and `level.unspentSkillPoints`.
   - Prioritize parent attributes before raw vitals or expensive high-rank skills (`knowledge/progression-and-builds.md`), clamping every `targetRanks` cleanly against `maxRanks`.
   - Maintain a short/medium/long-term `skillCreditPlan` respecting the 70-credit specialization cap.
5. **Equipped Gear vs. Level & Backpack Upgrades (`equipment` + `inventory`):**
   - Flag untrained weapon/shield mismatches, outdated gear (e.g., starter/Pathwarden armor or low-tier weapons well below current level), missing armor slots, missing cloak, or un-upgraded healing kit tier.
   - **Remember the buffed equipped-item trap:** `equipment` appraisals include active item spells and wielder buffs (`knowledge/gear-and-economy.md`). Normalize out castable item buffs before comparing equipped items against unbuffed backpack loot (`cantrips`, `cloaks`, `weapons`, `sets`).
   - Check item mana / Mana Stone availability, ammo + fletching bundles, spell components/foci, and burden headroom (`< 0.90`).
6. **Level-Band Objective & Milestones:**
   - Verify the current hunting zone or quest arc fits the character's **effective buffed power** and level band (e.g., don't linger in Facility Hub quests past their cap; flag `Summoning_Mastery` at lv 50, `Aetheria_Quest` at 75/150/225, `Augmentations` at 125+, `Societies` at 180+, `Luminance` at 200+).
   - Confirm active `/lifestone` tie is near the hunting hub and Vitae is not threatening wield/cast thresholds.
7. **Loot Policy Alignment (`loot-rules`):**
   - Adjust `minValuePerBurden`, `maxBurden`, `keepPatterns`, and `skipPatterns` to match current economy, crafting ingredients (fletching/alchemy/salvage), and quest items.

## Exact Output Schemas (`./bot strategist set ...`)

All three commands validate strictly against `src/sdk/strategy.ts`:

### 1. `strategy` (`./bot strategist set strategy '<JSON>'`)

```json
{
  "lastReviewedTs": 1735350000000,
  "longTermGoal": "Reach lv 100 missile/summoner, unlock Aetheria (lv 75), full cantrip+rend kit",
  "activeGoal": "Level 45->55 via Tusker Barracks kill task after equipping cantrip chest upgrade",
  "huntingZone": "Tusker Barracks (0x5A4A)",
  "milestones": {
    "done": ["Facility Hub lv 30-45 wing", "Hunting Aun Ralirea (+1 credit)"],
    "upcoming": [
      "Summoning Mastery (lv 50)",
      "Explorer/Olthoi bow upgrade",
      "Aetheria slot 1 (lv 75)"
    ]
  },
  "landmarks": ["Lifestone: Arwic", "Buff bot: Marketplace 'Buffie' (whisper 'missile')"],
  "upgradeTargets": [
    "Equip Major Coordination bracelet in pack 1 (beats current unenchanted ring)",
    "Upgrade to Olthoi/Explorer bow at lv 50 and complete Summoning Mastery"
  ],
  "directives": [
    "Run ./bot spend-xp after each level-up",
    "Recharge chest armor with Mana Stone before next dungeon entry",
    "Use ./bot run loot --valuable on boss/corpse rooms"
  ],
  "notes": "Saw 3 stamina-zero stalls in last 20m; restock stamina food before returning."
}
```

- Required: non-empty `activeGoal`.
- Optional: `lastReviewedTs` (epoch ms of newest reviewed JSONL event), `longTermGoal` (preserve across tactical pivots!), `huntingZone`, `milestones` (`{ done: string[], upcoming: string[] }`), `landmarks` (`string[]`), `upgradeTargets` (`string[]`), `directives` (`string[]`), `notes`.

### 2. `build` (`./bot strategist set build '<JSON>'`)

```json
{
  "reserveXp": 0,
  "targets": [
    { "kind": "attribute", "name": "coordination", "targetRanks": 120 },
    { "kind": "attribute", "name": "quickness", "targetRanks": 100 },
    { "kind": "skill", "name": "Missile Weapons", "targetRanks": 150 },
    { "kind": "skill", "name": "Melee Defense", "targetRanks": 140 },
    { "kind": "vital", "name": "health", "targetRanks": 80 }
  ],
  "skillCreditPlan": [
    "Keep 6 credits for Item Magic at lv 50",
    "Specialize Melee Defense once Temple of Enlightenment is ready"
  ],
  "notes": "Attribute-first pass through lv 60; Spine spend-xp clamps each target to maxRanks."
}
```

- Required: `targets` array of `{ "kind": "attribute" | "vital" | "skill", "name": string, "targetRanks": positive integer }`.
- Optional: `reserveXp` (non-negative int, default `0`), `skillCreditPlan` (`string[]`), `notes`.

### 3. `loot-rules` (`./bot strategist set loot-rules '<JSON>'`)

```json
{
  "minValuePerBurden": 12,
  "maxBurden": 0.85,
  "keepCloaks": true,
  "keepSummonGear": true,
  "keepCantrips": true,
  "keepPatterns": ["Salvage", "Pyreal Mote", "Mana Stone"],
  "skipPatterns": ["Cracked"]
}
```

- Optional (all fall back to defaults): `minValuePerBurden` (`>= 1`, default `10`), `maxBurden` (`0.2..1.0`, default `0.9`), `keepCloaks`, `keepSummonGear`, `keepCantrips`, `keepPatterns` (`string[]`), `skipPatterns` (`string[]`).

## Concise Return Report

After persisting updates with `./bot strategist set ...`, return a crisp 5–8 bullet summary to the Tactical parent covering: (1) top anomalies spotted in raw logs, (2) immediate gear/supply actions Tactical should execute now, (3) updated hunting/quest goal, and (4) whether `build` or `loot-rules` changed (so Tactical knows to run `./bot spend-xp`).
