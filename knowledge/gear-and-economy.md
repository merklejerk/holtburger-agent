# Gear Evaluation, Crafting & Economy (Vanilla EoR)

How to compare weapons and armor accurately, avoid appraisal traps, maintain enchanted gear, and manage economy/death-drop risk in Asheron's Call (End-of-Retail / ACE).

## The Buffed Equipped-Item Appraisal Trap

Examining (`request-appraisal`) an **equipped** weapon or armor piece returns **currently buffed** stats—baking in active item spells (`Blood Drinker`, `Heart Seeker`, `Swift Killer`, `Defender`, `Impenetrability`, `Banes`) and wielder enchantment/aura bonuses. Fresh loot in a backpack has **no** cast item buffs yet.

- **Never compare raw `weaponProfile` / `armorProfile` numbers directly between buffed equipped gear and unbuffed backpack loot**—unbuffed upgrades will almost always look weaker on paper.
- **How to compare honestly:**
  1. Inspect `inspection.details` (active spells/enchantments, base damage/AL, modifiers, cantrips, set, imbues/tinkers, wield requirements) on both items.
  2. Normalize out castable item buffs (`Blood Drinker`, `Heart Seeker`, `Defender`, `Swift Killer`, `Impenetrability`, `Banes`)—any unenchanted/tinkerable replacement can receive the exact same buffs.
  3. Compare **innate** properties: base damage range/variance (or AL), weapon speed, innate attack/defense % mods, elemental damage type + Rend/Biting Strike, cantrips (`Minor`–`Legendary`), item set, wield reqs, and burden.
  4. When in doubt between two pieces of similar tier, compare them in the same buff state (or let item buffs expire / compare after buffing the candidate).

## Weapon Upgrade Heuristics

Evaluate weapons by these factors in priority order for PvE:

| Factor                          | What to Look For                                                                                                                                                                                |
| ------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Wield Requirement**           | Must be met reliably even under minor debuffs/Vitae (e.g., `Missile Weapons >= 300`).                                                                                                           |
| **Damage Range & Variance**     | High max damage + **low variance** (tight `min–max`) produces much steadier DPS than high-variance rolls.                                                                                       |
| **Damage Type & Rend / Slayer** | Match target weaknesses (`./bot weakness`). Elemental **Rend**, **Resistance Cleaving**, **Biting Strike**, or **Slayer** beats raw base damage on resistant mobs.                              |
| **Attack & MeleeD Modifiers**   | `+X% Attack Skill` (accuracy) and `+X% Melee Defense` (survivability, especially on casters/melee).                                                                                             |
| **Speed**                       | Lower weapon speed number = faster swings/shots (important for melee and bows; also scales with Quickness).                                                                                     |
| **Item Spells / Cantrips**      | Innate `Blood Drinker` / `Heart Seeker` / `Swift Killer` / `Defender` or `Minor`/`Major` cantrips add huge value—especially for non-Item-Magic characters who cannot cast their own item buffs. |

## Armor, Jewelry & Cloak Upgrade Heuristics

- **Full Slot Coverage First:** Missing a single body slot (e.g., chest, abdomen, upper arms, thighs) causes massive unmitigated spike hits. Cover every slot before optimizing individual pieces.
- **Armor Level (AL) & Banes:** Higher base AL + `Impenetrability` / elemental `Bane` spells (or castable by Item Magic).
- **Cantrips & Sets (`Spell_Stacking`, `Item_Sets`):**
  - Cast buffs (`I–VIII`) do not stack (highest wins).
  - Cantrips (`Minor` +5, `Moderate` +10, `Major` +15, `Epic` +25, `Legendary` +35) layer on top of cast buffs, but all cantrip tiers for the same stat share one group (highest wins—never waste two slots on duplicate `Major Coordination`).
  - `Item_Sets` (2/4/5-piece bonuses like `Dexterous`, `Wise`, `Defender`, `Soldier`), `Aetheria`, `Cloaks`, and `Rating` layer on top of buffs and cantrips.
- **Burden & Strength:** Heavy armor (`Yoroi`, `Celdon`, `Amuli`, `Plate`) destroys low-Strength characters (`Burden > 100%` cripples movement). Prefer lighter bases (`Olthoi`, `Covenant`, `Leather`, `Cloth`, or `Mahogany`-tinkered) on low-Str builds.
- **Quest vs. Loot-Gen:** Through levels `1–80`, Facility Hub / Explorer / quest weapons & armor paired with looted `Minor`/`Major` cantrip jewelry/underclothes and a `Cloak` outperform random vendor trash.
- **Bootstrap / Bridge-Gear Rule:** When **unarmed, untrained, unbuffed, or under-summoned**, **any** cheap or looted bridge item matching your trained skill (even a white lv 10 monster/chest drop, Lv I buff scroll + `7p` herbs, or a low-tier vendor Golem essence) is a massive immediate multiplier over fighting mismatched or waiting on an end-state quest/corpse item. Grab the 5-minute bridge first, then pursue named quests.

## Enchanted Gear Maintenance & Crafting

- **Arcane Lore & Zero-Mana Cutoff (`Category:Mana_Stones`):** Enchanted gear requires meeting its `Arcane Lore` (or school) check to activate and **silently turns off at `0` mana** (losing hundreds of AL and stat bonuses). Check item mana periodically and recharge worn gear with a reusable `Mana Stone` (common in loot; refill by draining trash magical loot rather than buying expensive single-use `Mana Charges` from vendors). **Irreversible trap:** using a rechargeable `Mana Stone` on a _specific magic item_ (`stone → item`) **ALWAYS drains and DESTROYS that item** (unless `Retained`). To **refill** worn gear with a charged rechargeable `Mana Stone`, use **`stone → self`** (distributes stored mana across equipped items). Only single-use vendor `Mana Charges` are used directly on a kept target item.
- **Salvaging & Tinkering (`Salvaging`, `Tinkering`):** Dominate mid/late-game gear—elemental rends, crit imbues, `Iron`/`Granite` (damage/AL), `Mahogany` (burden reduction), `Green Garnet`/`Velvet`/`Brass`, and **`Ivory`** (makes items non-droppable on death).
- **Spell Scrolls:** Level `1–6` scrolls are bought from town `Archmage` / `Scrivener` vendors; `7–8` come from loot, quests, or scribing.

## Economy, Death Items & Disposal

- **Trade Note Shorthand & Compaction (Roman × 100p):** `I`=100, `V`=500, `X`=1k, `L`=5k, `C`=10k, `D`=50k, `M`=100k, `MD`=150k, `MM`=200k, `MMD`=250k. Archmages, Shopkeepers, and Provisioners reliably stock them. Pyreals are weightless (0 BU) but split into multiple inventory stacks (`25k` per stack), so compact surplus loose Pyreals into `M`/`MM`/`MMD` Trade Notes (flat `1.15×` buy fee, e.g. `115k` per `M` regardless of vendor markup) to free `Pack0` slots before loot runs. Note: Trade Notes also remain death-droppable (`Death_Items`), and selling them back to a vendor pays only that vendor's buy rate (`0.90–0.95×`), so keep enough loose Pyreals for near-term expenses.
- **Death Drop Protection (`Death_Items`):** Unbonded highest-value items drop first on death. Protect core gear with `Attuned & Bonded`, `Ivory` tinkering, `Clutch of the Miser`, or high-value `Death_Items`.
- **`Attuned` Disposal (`Category:Attuned`):** `Attuned` items cannot be dropped, traded, or handed to players; dispose of unwanted unsellable (`Cannot be Sold`) ones by giving them to a `Town Crier` or draining them with a `Mana Stone` (if enchanted with mana).
