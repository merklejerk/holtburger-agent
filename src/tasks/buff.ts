import type { LiveApiSchemas } from "../protocol/types.js";
import {
  type ArmorBuffFamily,
  type ArmorBuffTimestamps,
  computeComponentShortfalls,
  countOwnedByWcid,
  DEFAULT_SURVIVAL_CONFIG,
  defineTask,
  ensureCombatMode,
  extractSkillLevels,
  extractTrainedSkills,
  filterSpellsNeedingRefresh,
  formatArmorBuffTierLabel,
  getArmorBuffRemainingSeconds,
  getOwnedInventoryItems,
  highestPowerPerCategory,
  type InspectableItem,
  loadArmorBuffTimestamps,
  loadSurvivalResources,
  normalizeSchoolKey,
  PausedInterruptedError,
  parseArmorBuffCastOutcomeMessage,
  parseArmorBuffSpellName,
  parseNumberArg,
  readArmorLevels,
  readCoverageSlots,
  recordArmorBuffCast,
  restToRecoverVitals,
  runSurvivalReflex,
  type TaskContext,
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
  /\bmagic resistance\b/i,
  /\b(war magic|void magic|life magic|creature enchantment|item enchantment|mana conversion) mastery\b/i,
  /\b(two handed (?:combat|weapon)|dirty fighting|(?:heavy|light|finesse) weapons?|missile weapons?|unarmed combat|melee defense|missile defense|magic defense) mastery\b/i,
  /\barcane enlightenment\b/i,
  /\bsummoning mastery\b/i,
];

function isWornArmorPiece(item: InspectableItem): boolean {
  if (readCoverageSlots(item).length === 0) return false;
  const { unbuffed, effective } = readArmorLevels(item);
  return (unbuffed ?? effective ?? 0) > 0;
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
    // except `Impenetrability` and `Bane` spells, which hit all equipped armor when cast on self.
    const isSelfArmorBuff = !options.isOtherTarget && parseArmorBuffSpellName(spell.name) !== null;
    if (
      schoolKey === "itemenchantment" &&
      (options.isOtherTarget || (spell.castingRoute !== "self-target" && !isSelfArmorBuff))
    ) {
      return false;
    }
    const patterns = options.profile === "full" ? FULL_BUFF_PATTERNS : BASIC_BUFF_PATTERNS;
    if (
      !(options.profile === "full" && isSelfArmorBuff) &&
      !patterns.some((pat) => pat.test(spell.name))
    ) {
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

  const pool = preferred.length > 0 ? preferred : filtered;
  // Explicit `--spells` requests bypass the default +20 skill-margin filter so callers can
  // deliberately cast newly learned or borderline spells instead of getting zero candidates.
  if (options.explicitTerms.length > 0) {
    return highestPowerPerCategory(pool);
  }
  return highestPowerPerCategory(pool, options.skillLevels);
}

/**
 * Filter self-buff candidates down to spells needing refresh. Regular player buffs check
 * `enchantments.instances`; self-cast armor buffs (`Impenetrability`/`Bane`) live on equipped
 * armor instead (where appraisal omits `remainingSeconds`), so they check `active-enchantment`
 * tiers AND optional local cast timestamps when supplied.
 */
export function filterSelfBuffsNeedingRefresh(
  candidates: LiveApiSchemas["SpellDefinitionView"][],
  enchantments: LiveApiSchemas["ResolvedEnchantments"],
  minRemainingSeconds = 120,
  equipmentDetails?: readonly InspectableItem[],
  armorCastTimestamps?: ArmorBuffTimestamps | null,
  nowMs = Date.now(),
): LiveApiSchemas["SpellDefinitionView"][] {
  const armorPieces = (equipmentDetails ?? [])
    .filter(isWornArmorPiece)
    .map((item) => ({ armor: readArmorLevels(item) }));
  const playerBuffs = candidates.filter((s) => parseArmorBuffSpellName(s.name) === null);
  const playerNeeded = new Set(
    filterSpellsNeedingRefresh(playerBuffs, enchantments, minRemainingSeconds).map((s) => s.id),
  );
  return candidates.filter((spell) => {
    const armorMeta = parseArmorBuffSpellName(spell.name);
    if (!armorMeta) {
      return playerNeeded.has(spell.id);
    }
    if (armorPieces.length === 0) {
      return true;
    }
    // Refresh immediately if any worn armor piece is missing the buff or below the castable tier.
    const missingOrLower = armorPieces.some((piece) => {
      const activeTier =
        armorMeta.family === "impenetrability"
          ? piece.armor.activeImpenTier
          : (piece.armor.activeBanes[armorMeta.family] ?? null);
      return activeTier === null || activeTier < armorMeta.tier;
    });
    if (missingOrLower) {
      return true;
    }
    if (armorCastTimestamps === undefined || armorCastTimestamps === null) {
      return false;
    }
    // Appraisal exposes no `remainingSeconds` for item enchantments, so fall back to locally
    // recorded cast timestamps when provided. Missing/older/expired records fail safe and refresh.
    const record = armorCastTimestamps[armorMeta.family];
    if (!record || record.tier < armorMeta.tier) {
      return true;
    }
    const remainingSeconds = getArmorBuffRemainingSeconds(record, nowMs);
    return remainingSeconds === null || remainingSeconds < minRemainingSeconds;
  });
}

/** Advance to the current chat-event head so pre-cast history is never misread as cast feedback. */
async function advanceChatEventCursor(
  ctx: TaskContext,
  knownCursor: number | null,
): Promise<number | null> {
  if (typeof ctx.client.getEvents !== "function") return null;
  if (knownCursor !== null) {
    const page = await ctx.client
      .getEvents({ since: knownCursor, topics: "chat", limit: 500 }, ctx.signal)
      .catch(() => null);
    return page ? page.nextSeq : knownCursor;
  }
  const info =
    typeof ctx.client.getInfo === "function"
      ? await ctx.client.getInfo(ctx.signal).catch(() => null)
      : null;
  if (info && typeof info.latestEventSeq === "number" && info.latestEventSeq > 0) {
    return info.latestEventSeq;
  }
  let cursor = 0;
  for (let pageIdx = 0; pageIdx < 10; pageIdx++) {
    const page = await ctx.client
      .getEvents({ since: cursor, topics: "chat", limit: 500 }, ctx.signal)
      .catch(() => null);
    if (!page) return null;
    const next = page.nextSeq;
    if (page.events.length < 500 || next === cursor) {
      return next;
    }
    cursor = next;
  }
  return cursor;
}

interface ArmorCastChatSummary {
  appliedCount: number;
  surpassedCount: number;
  maxSurpassedByTier: number | null;
  maxSurpassedByName: string | null;
  nextSeq: number;
}

/** Inspect magic-channel cast feedback emitted since `sinceSeq` for `family`. */
async function readArmorBuffCastOutcome(
  ctx: TaskContext,
  sinceSeq: number,
  family: ArmorBuffFamily,
): Promise<ArmorCastChatSummary | null> {
  if (typeof ctx.client.getEvents !== "function") return null;
  const page = await ctx.client
    .getEvents({ since: sinceSeq, topics: "chat", limit: 200 }, ctx.signal)
    .catch(() => null);
  if (!page) return null;
  let appliedCount = 0;
  let surpassedCount = 0;
  let maxSurpassedByTier: number | null = null;
  let maxSurpassedByName: string | null = null;
  for (const env of page.events) {
    const ev = env.event;
    if (ev.kind !== "chat" || ev.channel !== "magic") continue;
    const parsed = parseArmorBuffCastOutcomeMessage(ev.message);
    if (!parsed || parsed.family !== family) continue;
    if (parsed.kind === "surpassed") {
      surpassedCount++;
      if (
        parsed.surpassedByTier !== null &&
        (maxSurpassedByTier === null || parsed.surpassedByTier > maxSurpassedByTier)
      ) {
        maxSurpassedByTier = parsed.surpassedByTier;
        maxSurpassedByName = parsed.surpassedByName;
      } else if (maxSurpassedByName === null && parsed.surpassedByName) {
        maxSurpassedByName = parsed.surpassedByName;
      }
    } else {
      appliedCount++;
    }
  }
  return {
    appliedCount,
    surpassedCount,
    maxSurpassedByTier,
    maxSurpassedByName,
    nextSeq: page.nextSeq,
  };
}

/** Highest active/non-expired tier currently observed for an armor buff family across worn gear or local timestamps. */
function findHighestActiveArmorBuffTier(
  family: ArmorBuffFamily,
  armorDetails: readonly InspectableItem[] | undefined,
  timestamps: ArmorBuffTimestamps | undefined,
  nowMs = Date.now(),
): number | null {
  let highest: number | null = null;
  for (const item of armorDetails ?? []) {
    if (!isWornArmorPiece(item)) continue;
    const armor = readArmorLevels(item);
    const tier =
      family === "impenetrability" ? armor.activeImpenTier : (armor.activeBanes[family] ?? null);
    if (tier !== null && (highest === null || tier > highest)) {
      highest = tier;
    }
  }
  const record = timestamps?.[family];
  const remaining = getArmorBuffRemainingSeconds(record, nowMs);
  if (record && remaining !== null && remaining > 0) {
    if (highest === null || record.tier > highest) {
      highest = record.tier;
    }
  }
  return highest;
}

/** Bounded concurrency when re-appraising worn armor after self Impenetrability/Bane casts. */
const ARMOR_REAPPRAISAL_BATCH_SIZE = 2;

/** Refresh cached appraisals for worn armor pieces so loadout digests see newly cast tiers immediately. */
async function refreshWornArmorAppraisals(
  ctx: TaskContext,
  armorDetails: readonly LiveApiSchemas["EntityDetail"][],
): Promise<void> {
  if (typeof ctx.client.appraiseEntityProperties !== "function") return;
  const guids = armorDetails.filter(isWornArmorPiece).map((d) => d.guid);
  for (let i = 0; i < guids.length; i += ARMOR_REAPPRAISAL_BATCH_SIZE) {
    if (ctx.signal.aborted) return;
    const batch = guids.slice(i, i + ARMOR_REAPPRAISAL_BATCH_SIZE);
    await Promise.all(
      batch.map((guid) =>
        ctx.client
          .appraiseEntityProperties(guid, ctx.signal, { includeInspection: true })
          .catch(() => null),
      ),
    );
  }
}

export default defineTask({
  name: "buff",
  description:
    'Buff self or a nearby ally (--target <name> --profile basic|full --spells "Strength,Focus" --min-remaining 120 --force --dry-run)',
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
    const force = args.force === true;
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
    const trainedSkills = sheet ? extractTrainedSkills(sheet) : undefined;

    let targetGuid = self.guid;
    let isOtherTarget = false;
    let displayTarget = self.name ?? "self";

    const normalizedTarget = targetName?.trim().toLowerCase() ?? null;
    const selfNameLower = (self.name ?? "").trim().toLowerCase();
    if (normalizedTarget && normalizedTarget !== "self" && normalizedTarget !== selfNameLower) {
      const entities = await ctx.client.getEntities(
        { category: "player", maxDistance: 35, includeFacts: false, worldOnly: true },
        ctx.signal,
      );
      const match = entities.find((e) => e.name.toLowerCase().includes(normalizedTarget));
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

    const hasSelfArmorCandidates =
      !isOtherTarget && candidates.some((s) => parseArmorBuffSpellName(s.name) !== null);
    const armorDetails =
      hasSelfArmorCandidates && equipment?.items?.length
        ? (
            await Promise.all(
              equipment.items.map((it) =>
                ctx.client.getEntityDetail(it.guid, undefined, ctx.signal).catch(() => null),
              ),
            )
          ).filter((d): d is LiveApiSchemas["EntityDetail"] => d !== null)
        : undefined;

    const knownArmorBuffTimestamps = hasSelfArmorCandidates
      ? loadArmorBuffTimestamps(ctx.state)
      : undefined;
    const armorCastTimestamps = force ? undefined : knownArmorBuffTimestamps;

    const queue =
      isOtherTarget || force
        ? candidates
        : filterSelfBuffsNeedingRefresh(
            candidates,
            enchantments,
            minRemaining,
            armorDetails,
            armorCastTimestamps,
          );

    if (candidates.length === 0) {
      const msg =
        explicitTerms.length > 0
          ? `No known beneficial buffs matching ${explicitTerms.join(", ")} for ${displayTarget}.`
          : `No eligible ${profile} buffs found for ${displayTarget}.`;
      await ctx.sayLocal(msg);
      return {
        summary: msg,
        data: {
          castCount: 0,
          candidateCount: 0,
          ...(explicitTerms.length > 0 ? { explicitTerms } : {}),
        },
      };
    }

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
    let castSelfArmorBuff = false;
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
    // A caster is now equipped even if we swapped into one from the pack above.
    survivalResources.hasCasterEquipped = true;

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
      const oomManaFloor = new Map<number, number>();
      let chatEventCursor: number | null = null;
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

          // When below the next spell's mana cost (or a prior OOM rejection floor), refill via
          // Casting Stein, fast survival reflex (`Stamina to Mana` / mana potion), or fall back
          // to lying rest targeting enough mana for the rest of the queue (capped at 95%).
          const requiredMana = Math.max(0, spell.baseMana ?? 0, oomManaFloor.get(spell.id) ?? 0);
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
            const remainingMana = queue
              .slice(i)
              .reduce((sum, s) => sum + Math.max(0, s.baseMana ?? 0), 0);
            const targetManaFrac = Math.min(
              0.95,
              Math.max(requiredMana, remainingMana) / curSelf.manaMax,
            );
            for (let manaTry = 0; manaTry < 4 && curSelf.mana < requiredMana; manaTry++) {
              const beforeMana = curSelf.mana;
              const manaReflex = await runSurvivalReflex(ctx, curSelf, survivalResources, {
                ...DEFAULT_SURVIVAL_CONFIG,
                manaThreshold: Math.max(targetManaFrac, (requiredMana + 1) / curSelf.manaMax),
              });
              if (!manaReflex.acted) break;
              curSelf = await ctx.client.getSelf(ctx.signal);
              // Only stop early if a mana-recovery action itself failed to gain mana;
              // Revitalize Self or Heal Self spends mana to restore stamina/HP for the next Stamina-to-Mana cast.
              if (/mana/i.test(manaReflex.action ?? "") && curSelf.mana <= beforeMana) break;
            }
            if (curSelf.mana < requiredMana) {
              await ensureCombatMode(ctx, curSelf.combatMode, "peace");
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

          const armorMeta = !isOtherTarget ? parseArmorBuffSpellName(spell.name) : null;
          if (armorMeta) {
            const existingTier = findHighestActiveArmorBuffTier(
              armorMeta.family,
              armorDetails,
              knownArmorBuffTimestamps,
            );
            if (existingTier !== null && existingTier > armorMeta.tier) {
              await ctx.sayLocal(
                `Selected ${formatArmorBuffTierLabel(armorMeta.family, armorMeta.tier)} is below active ${formatArmorBuffTierLabel(armorMeta.family, existingTier)} (likely Vitae or unbuffed skill) — get buffbot VIIs/clear Vitae for full tier.`,
                "warn",
              );
            }
          }
          const beforeCastSeq: number | null = armorMeta
            ? await advanceChatEventCursor(ctx, chatEventCursor)
            : null;
          if (beforeCastSeq !== null) {
            chatEventCursor = beforeCastSeq;
          }

          const res = await ctx.client.command(
            { kind: "cast-spell", spellId: spell.id, aim },
            { until: "settled", timeoutMs: 7_000 },
            ctx.signal,
          );
          const castFailed = res.outcome?.kind === "busy" && !res.outcome.succeeded;
          if (res.accepted && !res.timedOut && !castFailed) {
            castCount++;
            if (armorMeta) {
              const chatOutcome: ArmorCastChatSummary | null =
                beforeCastSeq !== null
                  ? await readArmorBuffCastOutcome(ctx, beforeCastSeq, armorMeta.family)
                  : null;
              if (chatOutcome) {
                chatEventCursor = chatOutcome.nextSeq;
              }
              if (chatOutcome && chatOutcome.surpassedCount > 0 && chatOutcome.appliedCount === 0) {
                const castLabel = formatArmorBuffTierLabel(armorMeta.family, armorMeta.tier);
                const higherLabel =
                  chatOutcome.maxSurpassedByName ??
                  (chatOutcome.maxSurpassedByTier !== null
                    ? formatArmorBuffTierLabel(armorMeta.family, chatOutcome.maxSurpassedByTier)
                    : "a stronger spell");
                await ctx.sayLocal(
                  `${castLabel} was surpassed by ${higherLabel} on ${chatOutcome.surpassedCount} piece(s) — keeping existing buff timestamp (check Vitae/buffbot VIIs before re-casting).`,
                  "warn",
                );
              } else {
                castSelfArmorBuff = true;
                if (typeof spell.duration === "number" && spell.duration > 0) {
                  recordArmorBuffCast(
                    ctx.state,
                    armorMeta.family,
                    armorMeta.tier,
                    spell.duration,
                    Date.now(),
                  );
                }
                if (chatOutcome && chatOutcome.surpassedCount > 0) {
                  const castLabel = formatArmorBuffTierLabel(armorMeta.family, armorMeta.tier);
                  await ctx.sayLocal(
                    `${castLabel} applied to ${chatOutcome.appliedCount} piece(s), surpassed on ${chatOutcome.surpassedCount} stronger piece(s).`,
                    "warn",
                  );
                }
              }
            }
          } else if (res.accepted) {
            const castError = res.outcome?.kind === "busy" ? (res.outcome.error ?? "") : "";
            if (/don'?t have enough mana|not enough mana/i.test(castError)) {
              const bumpFloor = Math.min(
                curSelf.manaMax || Number.MAX_SAFE_INTEGER,
                curSelf.mana + 15,
              );
              oomManaFloor.set(spell.id, Math.max(oomManaFloor.get(spell.id) ?? 0, bumpFloor));
            }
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
      if (castSelfArmorBuff && !ctx.signal.aborted && armorDetails?.length) {
        await refreshWornArmorAppraisals(ctx, armorDetails);
      }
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
