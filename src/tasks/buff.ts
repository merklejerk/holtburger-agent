import type { LiveApiSchemas } from "../protocol/types.js";
import {
  computeComponentShortfalls,
  countOwnedByWcid,
  defineTask,
  ensureCombatMode,
  extractSkillLevels,
  filterSpellsNeedingRefresh,
  highestPowerPerCategory,
  loadSurvivalResources,
  normalizeSchoolKey,
  PausedInterruptedError,
  parseNumberArg,
  runSurvivalReflex,
} from "../sdk/index.js";

const PLAYER_BUFF_SCHOOLS = new Set(["creatureenchantment", "itemenchantment", "lifemagic"]);

const BASIC_BUFF_PATTERNS = [
  /\bstrength\b/i,
  /\bendurance\b/i,
  /\bcoordination\b/i,
  /\bquickness\b/i,
  /\bfocus\b/i,
  /\bwillpower\b/i,
  /\barmor\s+(self|other)\b/i,
  /\baura of (defender|blood drinker|heartseeker|swift killer|hermetic link) self\b/i,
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
  /\barcane enlightenment\b/i,
  /\bsummoning mastery\b/i,
];

export function selectCandidateBuffs(
  knownSpells: LiveApiSchemas["SpellDefinitionView"][],
  options: {
    isOtherTarget: boolean;
    profile: string;
    explicitTerms: string[];
    skillLevels?: ReadonlyMap<string, number>;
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
    // Item Enchantment `selected-target` spells target equipment items, never player GUIDs.
    // Only `self-target` Item Enchantment auras apply directly to the caster.
    if (
      schoolKey === "itemenchantment" &&
      (options.isOtherTarget || spell.castingRoute !== "self-target")
    ) {
      return false;
    }
    const patterns = options.profile === "full" ? FULL_BUFF_PATTERNS : BASIC_BUFF_PATTERNS;
    return patterns.some((pat) => pat.test(spell.name));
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

    const [self, knownSpells, enchantments, inventory, survivalResources, sheet] =
      await Promise.all([
        ctx.client.getSelf(ctx.signal),
        ctx.client.getSpells({ known: true, include: "effectiveComponents" }, ctx.signal),
        ctx.client.getEnchantments(ctx.signal),
        ctx.client.getInventory(ctx.signal),
        loadSurvivalResources(ctx),
        ctx.client.getSelfSheet(ctx.signal).catch(() => null),
      ]);
    const skillLevels = sheet ? extractSkillLevels(sheet) : undefined;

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

    for (let i = 0; i < queue.length; i++) {
      await ctx.checkpoint();
      const spell = queue[i];
      if (!spell) continue;

      updateChecklist(i);

      try {
        const curSelf = await ctx.client.getSelf(ctx.signal);
        const reflex = await runSurvivalReflex(ctx, curSelf, survivalResources);
        if (reflex.acted) {
          i--;
          continue;
        }

        await ensureCombatMode(ctx, curSelf.combatMode, "magic");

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

    const summary = `Buffed ${displayTarget}: ${castCount}/${queue.length} cast${failedCount > 0 ? ` (${failedCount} failed)` : ""}.`;
    await ctx.sayLocal(summary);
    return { summary, data: { target: displayTarget, castCount, failedCount } };
  },
});
