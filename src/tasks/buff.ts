import type { LiveApiSchemas } from "../protocol/types.js";
import {
  computeComponentShortfalls,
  countOwnedByWcid,
  DEFAULT_SURVIVAL_CONFIG,
  defineTask,
  ensureCombatMode,
  extractSkillLevels,
  filterSpellsNeedingRefresh,
  getOwnedInventoryItems,
  highestPowerPerCategory,
  loadSurvivalResources,
  normalizeSchoolKey,
  PausedInterruptedError,
  parseNumberArg,
  restToRecoverVitals,
  runSurvivalReflex,
} from "../sdk/index.js";

const PLAYER_BUFF_SCHOOLS = new Set(["creatureenchantment", "itemenchantment", "lifemagic"]);
const CASTING_STEIN_RE = /casting stein/i;
const RESTORABLE_HAND_SLOT_RE = /melee-weapon|two-handed|missile-weapon|shield/i;

const BASIC_BUFF_PATTERNS = [
  /\bstrength\b/i,
  /\bendurance\b/i,
  /\bcoordination\b/i,
  /\bquickness\b/i,
  /\bfocus\b/i,
  /\bwillpower\b/i,
  /\barmor\s+(self|other)\b/i,
  /\baura of (defender|blood drinker|heart\s*seeker|swift killer|hermetic link) self\b/i,
  /\bregeneration\b/i,
  /\brejuvenation\b/i,
  /\bmana renewal\b/i,
];

const FULL_BUFF_PATTERNS = [
  ...BASIC_BUFF_PATTERNS,
  /\b(acid|bludgeoning|cold|fire|lightning|piercing|slashing) protection\b/i,
  /\binvulnerability\b/i,
  /\bimpregnability\b/i,
  /\bimpenetrability\b/i,
  /\bmagic resistance\b/i,
  /\b(war magic|void magic|life magic|creature enchantment|item enchantment|mana conversion) mastery\b/i,
  /\b(two handed (?:combat|weapon)|dirty fighting|(?:heavy|light|finesse) weapons?|missile weapons?|unarmed combat|melee defense|missile defense|magic defense) mastery\b/i,
  /\barcane enlightenment\b/i,
  /\bsummoning mastery\b/i,
];

/** Extract normalized keys of skills that are currently trained or specialized. */
function extractTrainedSkillKeys(
  sheet: Pick<LiveApiSchemas["CharacterSheetView"], "skills">,
): Set<string> {
  const trained = new Set<string>();
  for (const entry of sheet.skills) {
    if (entry.stat.training === "Trained" || entry.stat.training === "Specialized") {
      trained.add(normalizeSchoolKey(entry.stat.skillType));
    }
  }
  return trained;
}

/** Maximum retry attempts for a transient failed/timed-out buff cast. */
export const MAX_BUFF_CAST_RETRIES = 2;

const MASTERY_PREFIX_RE = /^(?:incantation of|aura of)\s+/i;
const MASTERY_BUFF_RE = /^(.+?)\s+mastery\b/i;

const MASTERY_SKILL_ALIASES: Readonly<Record<string, string>> = {
  twohandedweapon: "twohandedcombat",
  heavyweapon: "heavyweapons",
  lightweapon: "lightweapons",
  finesseweapon: "finesseweapons",
  missileweapon: "missileweapons",
};

/** Extract the normalized AC skill key for a `<Skill> Mastery` buff spell, or `null` if not a mastery buff. */
function extractMasterySkillKey(spellName: string): string | null {
  const stripped = spellName.trim().replace(MASTERY_PREFIX_RE, "");
  const match = MASTERY_BUFF_RE.exec(stripped);
  if (!match?.[1]) return null;
  const key = normalizeSchoolKey(match[1]);
  return MASTERY_SKILL_ALIASES[key] ?? key;
}

export function selectCandidateBuffs(
  knownSpells: LiveApiSchemas["SpellDefinitionView"][],
  options: {
    isOtherTarget: boolean;
    profile: string;
    explicitTerms: string[];
    skillLevels?: ReadonlyMap<string, number>;
    trainedSkills?: ReadonlySet<string>;
  },
): LiveApiSchemas["SpellDefinitionView"][] {
  const beneficial = knownSpells.filter((s) => {
    if (!s.isBeneficial) return false;
    if (s.duration === null || s.duration === undefined || s.duration < 60) return false;
    if (options.isOtherTarget) {
      return s.castingRoute === "selected-target";
    }
    return s.castingRoute === "self-target" || s.castingRoute === "selected-target";
  });

  const filtered = beneficial.filter((spell) => {
    if (options.explicitTerms.length > 0) {
      const lower = spell.name.toLowerCase();
      return options.explicitTerms.some((term) => lower.includes(term));
    }
    const schoolKey = normalizeSchoolKey(spell.school);
    if (!PLAYER_BUFF_SCHOOLS.has(schoolKey)) {
      return false;
    }
    // Item Enchantment `selected-target` spells target equipment items, never player GUIDs —
    // except `Impenetrability`, which buffs all equipped armor when cast on self.
    const isSelfImpenetrability = !options.isOtherTarget && /\bimpenetrability\b/i.test(spell.name);
    if (
      schoolKey === "itemenchantment" &&
      (options.isOtherTarget || (spell.castingRoute !== "self-target" && !isSelfImpenetrability))
    ) {
      return false;
    }
    const patterns = options.profile === "full" ? FULL_BUFF_PATTERNS : BASIC_BUFF_PATTERNS;
    if (!patterns.some((pat) => pat.test(spell.name))) {
      return false;
    }
    // Skip self `<Skill> Mastery` buffs for untrained/unspecialized skills so we don't waste
    // components or mana on obsolete buffs after a respec (e.g. Summoning Mastery after dropping it).
    if (!options.isOtherTarget && options.trainedSkills) {
      const masteryKey = extractMasterySkillKey(spell.name);
      if (masteryKey !== null && !options.trainedSkills.has(masteryKey)) {
        return false;
      }
    }
    return true;
  });

  // Prefer self-target versions when buffing self, highest castable power per spell category.
  const preferred = options.isOtherTarget
    ? filtered
    : filtered.filter((s) => !/\bother\b/i.test(s.name));

  return highestPowerPerCategory(preferred.length > 0 ? preferred : filtered, options.skillLevels);
}

export default defineTask({
  name: "buff",
  description:
    'Buff self or a nearby ally (--target <name> --profile basic|full --spells "Strength,Focus" --min-remaining 120 --dry-run)',
  async run(ctx, args) {
    const targetName = typeof args.target === "string" ? args.target : null;
    const profile = typeof args.profile === "string" ? args.profile.toLowerCase() : "basic";
    const explicitTerms =
      typeof args.spells === "string"
        ? args.spells
            .split(",")
            .map((s) => s.trim().toLowerCase())
            .filter((s) => s.length > 0)
        : [];
    const minRemaining = parseNumberArg(args["min-remaining"], 120, 0);
    const dryRun = args["dry-run"] === true;

    const [self, knownSpells, enchantments, inventory, equipment, survivalResources, sheet] =
      await Promise.all([
        ctx.client.getSelf(ctx.signal),
        ctx.client.getSpells({ known: true, include: "effectiveComponents" }, ctx.signal),
        ctx.client.getEnchantments(ctx.signal),
        ctx.client.getInventory(ctx.signal),
        ctx.client.getEquipment(ctx.signal).catch(() => null),
        loadSurvivalResources(ctx),
        ctx.client.getSelfSheet(ctx.signal).catch(() => null),
      ]);
    const skillLevels = sheet ? extractSkillLevels(sheet) : undefined;
    const trainedSkills = sheet ? extractTrainedSkillKeys(sheet) : undefined;

    let targetGuid = self.guid;
    let isOtherTarget = false;
    let displayTarget = self.name ?? "self";

    if (targetName && targetName.toLowerCase() !== (self.name ?? "").toLowerCase()) {
      const entities = await ctx.client.getEntities(
        { category: "player", maxDistance: 35, includeFacts: false, worldOnly: true },
        ctx.signal,
      );
      const match = entities.find((e) => e.name.toLowerCase().includes(targetName.toLowerCase()));
      if (!match) {
        ctx.escalate(`Buff target "${targetName}" not found within 35m.`);
        return { summary: `Target "${targetName}" not found nearby` };
      }
      targetGuid = match.guid;
      displayTarget = match.name;
      isOtherTarget = true;
    }

    const candidates = selectCandidateBuffs(knownSpells, {
      isOtherTarget,
      profile,
      explicitTerms,
      ...(skillLevels ? { skillLevels } : {}),
      ...(trainedSkills ? { trainedSkills } : {}),
    });

    const queue = isOtherTarget
      ? candidates
      : filterSpellsNeedingRefresh(candidates, enchantments, minRemaining);

    if (queue.length === 0) {
      const msg = `All ${candidates.length} buffs on ${displayTarget} are already fresh.`;
      await ctx.sayLocal(msg);
      return { summary: msg, data: { castCount: 0 } };
    }

    const shortfalls =
      self.spellComponentsRequired === false
        ? []
        : computeComponentShortfalls(queue, countOwnedByWcid(inventory));

    if (shortfalls.length > 0) {
      const missingStr = shortfalls.map((s) => `${s.name} (need ${s.missing})`).join(", ");
      await ctx.sayLocal(`Missing spell components for buffing: ${missingStr}`, "warn");
      ctx.escalate("Insufficient spell components for buff queue", { shortfalls });
      if (dryRun) {
        return { summary: `Dry run: missing components (${missingStr})`, data: { shortfalls } };
      }
    }

    if (dryRun) {
      const names = queue.map((s) => s.name);
      return {
        summary: `Dry run: ${queue.length} buffs needed for ${displayTarget}`,
        data: { spells: names, shortfalls },
      };
    }

    let castCount = 0;
    let failedCount = 0;
    let previousHandItemGuids: number[] = [];
    // Detect an equipped Casting Stein (built-in Stamina to Mana Self IV) so buffing can refill
    // mana instantaneously from stamina instead of lying down for 60s+/cast.
    let stamToManaCasterGuid: number | null =
      equipment?.items.find((it) => CASTING_STEIN_RE.test(it.name ?? ""))?.guid ?? null;

    // Ensure a caster is equipped BEFORE the loop so a backpack Casting Stein is available for
    // spell #1's mana refill instead of lying down for 90s before swapping.
    let inMagicReady = await ensureCombatMode(ctx, self.combatMode, "magic");
    if (!inMagicReady) {
      const ownedItems = getOwnedInventoryItems(inventory);
      const wand =
        ownedItems.find((it) => it.category === "wand" && CASTING_STEIN_RE.test(it.name)) ??
        ownedItems.find((it) => it.category === "wand");
      if (wand) {
        previousHandItemGuids = (equipment?.items ?? [])
          .filter((it) => it.slots.some((s) => RESTORABLE_HAND_SLOT_RE.test(s)))
          .map((it) => it.guid);
        await ctx.client.command(
          {
            kind: "inventory",
            item: wand.guid,
            target: { kind: "equip-preferred", alternate: false },
          },
          { until: "settled", timeoutMs: 4_000 },
          ctx.signal,
        );
        if (CASTING_STEIN_RE.test(wand.name)) {
          stamToManaCasterGuid = wand.guid;
        }
        const afterEquipSelf = await ctx.client.getSelf(ctx.signal);
        inMagicReady = await ensureCombatMode(ctx, afterEquipSelf.combatMode, "magic");
      }
    }
    if (!inMagicReady) {
      ctx.escalate(
        "Cannot enter magic combat mode to cast buffs (equip a wand, orb, or staff and retry).",
      );
      return {
        summary: `Aborted buffing ${displayTarget}: could not enter magic mode.`,
        data: { target: displayTarget, castCount, failedCount },
      };
    }

    const updateChecklist = (idx: number) => {
      const lines = [
        `Target: **${displayTarget}** (${castCount}/${queue.length})`,
        ...queue.slice(Math.max(0, idx - 1), idx + 4).map((s, offset) => {
          const abs = Math.max(0, idx - 1) + offset;
          const mark = abs < idx ? "x" : " ";
          return `- [${mark}] ${s.name}`;
        }),
      ];
      ctx.hud.setProgress(lines);
    };

    try {
      const retries = new Map<number, number>();
      for (let i = 0; i < queue.length; i++) {
        await ctx.checkpoint();
        const spell = queue[i];
        if (!spell) continue;

        updateChecklist(i);

        try {
          let curSelf = await ctx.client.getSelf(ctx.signal);
          const reflex = await runSurvivalReflex(ctx, curSelf, survivalResources, {
            ...DEFAULT_SURVIVAL_CONFIG,
            manaThreshold: 0,
          });
          if (reflex.acted) {
            i--;
            continue;
          }

          // When below the next spell's mana cost, refill via Casting Stein if held or lie down
          // once via `restToRecoverVitals` targeting enough mana for the rest of the queue (capped
          // at 95%) instead of firing guaranteed-fail OOM casts.
          const requiredMana = Math.max(0, spell.baseMana ?? 0);
          if (requiredMana > 0 && curSelf.mana < requiredMana && curSelf.manaMax > 0) {
            if (stamToManaCasterGuid !== null) {
              if (curSelf.staminaMax > 0 && curSelf.stamina / curSelf.staminaMax < 0.45) {
                await ensureCombatMode(ctx, curSelf.combatMode, "peace");
                await restToRecoverVitals(ctx, {
                  targetHpFrac: 0,
                  targetStamFrac: 0.9,
                  targetManaFrac: 0,
                  maxWaitMs: 30_000,
                  posture: "lying",
                  hudPrefix: `Buffing (${castCount}/${queue.length}): resting for stamina`,
                });
                curSelf = await ctx.client.getSelf(ctx.signal);
              }
              if (await ensureCombatMode(ctx, curSelf.combatMode, "magic")) {
                await ctx.client
                  .command(
                    {
                      kind: "use-item",
                      source: stamToManaCasterGuid,
                      target: self.guid,
                    },
                    { until: "settled", timeoutMs: 4_000 },
                    ctx.signal,
                  )
                  .catch(() => null);
                curSelf = await ctx.client.getSelf(ctx.signal);
              }
            }
            if (curSelf.mana < requiredMana) {
              await ensureCombatMode(ctx, curSelf.combatMode, "peace");
              const remainingMana = queue
                .slice(i)
                .reduce((sum, s) => sum + Math.max(0, s.baseMana ?? 0), 0);
              const targetManaFrac = Math.min(
                0.95,
                Math.max(requiredMana, remainingMana) / curSelf.manaMax,
              );
              await restToRecoverVitals(ctx, {
                targetHpFrac: 0,
                targetStamFrac: 0,
                targetManaFrac,
                maxWaitMs: 90_000,
                posture: "lying",
                hudPrefix: `Buffing (${castCount}/${queue.length}): resting for mana`,
              });
              curSelf = await ctx.client.getSelf(ctx.signal);
            }
          }

          if (!(await ensureCombatMode(ctx, curSelf.combatMode, "magic"))) {
            ctx.escalate(
              "Cannot enter magic combat mode to cast buffs (equip a wand, orb, or staff and retry).",
            );
            return {
              summary: `Aborted buffing ${displayTarget}: could not enter magic mode.`,
              data: { target: displayTarget, castCount, failedCount },
            };
          }

          const aim: LiveApiSchemas["SpellCastAim"] =
            spell.castingRoute === "self-target"
              ? { kind: "untargeted" }
              : { kind: "normal", selection: targetGuid };

          if (aim.kind === "normal") {
            await ctx.client.command(
              { kind: "set-selection", guid: targetGuid },
              { until: "accepted" },
              ctx.signal,
            );
          }

          const res = await ctx.client.command(
            { kind: "cast-spell", spellId: spell.id, aim },
            { until: "settled", timeoutMs: 7_000 },
            ctx.signal,
          );
          const castFailed = res.outcome?.kind === "busy" && !res.outcome.succeeded;
          if (res.accepted && !res.timedOut && !castFailed) {
            castCount++;
          } else if (res.accepted) {
            const usedRetries = retries.get(spell.id) ?? 0;
            if (usedRetries < MAX_BUFF_CAST_RETRIES) {
              retries.set(spell.id, usedRetries + 1);
              i--;
            } else {
              failedCount++;
            }
          } else {
            failedCount++;
          }
          await ctx.sleep(200);
        } catch (err) {
          if (err instanceof PausedInterruptedError) {
            i--;
            continue;
          }
          throw err;
        }
      }
    } finally {
      if (previousHandItemGuids.length > 0 && !ctx.signal.aborted) {
        for (const itemGuid of previousHandItemGuids) {
          await ctx.client
            .command(
              {
                kind: "inventory",
                item: itemGuid,
                target: { kind: "equip-preferred", alternate: false },
              },
              { until: "settled", timeoutMs: 4_000 },
              ctx.signal,
            )
            .catch(() => {});
        }
      }
    }

    const summary = `Buffed ${displayTarget}: ${castCount}/${queue.length} cast${failedCount > 0 ? ` (${failedCount} failed)` : ""}.`;
    await ctx.sayLocal(summary);
    return { summary, data: { target: displayTarget, castCount, failedCount } };
  },
});
