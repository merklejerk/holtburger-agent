import {
  assessNearbyThreats,
  BotPausedError,
  type CombatTactic,
  defineTask,
  engageCombat,
  type FleeResult,
  fleeToSafety,
  formatEntityTag,
  PausedInterruptedError,
  parseNumberArg,
  parseUint32Id,
  type TaskContext,
} from "../sdk/index.js";
import { lootValuableCorpsesNearby } from "./loot.js";

const POST_EXIT_SWARM_ATTACKERS = 8;
const POST_EXIT_LOW_HP_FRAC = 0.75;
const POST_COMBAT_AUTO_LOOT_RANGE_M = 18;
const POST_COMBAT_MAX_CORPSES = 6;

function parseTacticArg(value: string | boolean | undefined): CombatTactic {
  if (value === "kite" || value === "pull" || value === "stand" || value === "auto") {
    return value;
  }
  return "auto";
}

async function fleeAndReport(
  ctx: TaskContext,
  opts: {
    kills: number;
    style: string;
    reason: string;
    fleeReason?: string;
    maxHops?: number;
    allowAutoLoot?: boolean;
    formatEscaped: (distanceMoved: number) => string;
    formatIncomplete: (flee: FleeResult) => string;
  },
) {
  const fleeRes = await fleeToSafety(
    ctx,
    opts.maxHops !== undefined ? { maxHops: opts.maxHops } : undefined,
  );
  const baseSummary = fleeRes.escaped
    ? opts.formatEscaped(fleeRes.distanceMoved)
    : opts.formatIncomplete(fleeRes);
  const unlootedKills = opts.allowAutoLoot && opts.kills > 0 ? opts.kills : 0;
  const summary =
    unlootedKills > 0
      ? `${baseSummary} (${unlootedKills} kill(s) unlooted — area unsafe to loot.)`
      : baseSummary;
  await ctx.sayLocal(summary);
  if (!fleeRes.escaped) {
    ctx.escalate(summary);
  }
  return {
    summary,
    data: {
      kills: opts.kills,
      style: opts.style,
      reason: opts.reason,
      ...(opts.fleeReason !== undefined ? { fleeReason: opts.fleeReason } : {}),
      ...(unlootedKills > 0 ? { unlootedKills } : {}),
      flee: fleeRes,
    },
  };
}

export default defineTask({
  name: "combat",
  description:
    "Fight selected target or nearby hostiles with concurrent move-while-casting (--mode melee|missile|magic --tactic auto|kite|pull|stand --target <name|guid> --range 30 --count <N> --spell <name> --single --defensive --no-swap --no-summon --no-flee --no-loot)",
  async run(ctx, args) {
    const targetArg = typeof args.target === "string" ? args.target : null;
    const explicitGuid = targetArg ? parseUint32Id(targetArg) : null;
    const explicitName = targetArg && explicitGuid === null ? targetArg : null;
    const maxRange = parseNumberArg(args.range ?? args.radius ?? args["max-range"], 30, 1);
    const maxKillsRaw = args.count ?? args["max-kills"];
    const maxKills =
      maxKillsRaw !== undefined
        ? Math.max(1, Math.round(parseNumberArg(maxKillsRaw, 0)))
        : undefined;
    const allowFlee = args["no-flee"] !== true;
    const allowAutoLoot = args["no-loot"] !== true;

    const result = await engageCombat(ctx, {
      maxRange,
      ...(maxKills !== undefined ? { maxKills } : {}),
      singleOnly: args.single === true,
      defensiveOnly: args.defensive === true,
      disableLoadoutSwap: args["no-swap"] === true,
      disableSummon: args["no-summon"] === true,
      fleeOnOverwhelmed: allowFlee,
      tactic: parseTacticArg(args.tactic),
      ...(typeof args.mode === "string" ? { explicitMode: args.mode } : {}),
      ...(typeof args.spell === "string" ? { explicitSpell: args.spell } : {}),
      targetGuid: explicitGuid,
      targetName: explicitName,
    });

    if (result.reason === "no-spell") {
      ctx.escalate("No offensive targeted spell found in spellbook for magic combat.");
      return { summary: "Aborted: no offensive spell available" };
    }
    if (result.reason === "teleported") {
      const summary =
        result.kills > 0
          ? `Combat ended: teleported out after ${result.kills} kill(s).`
          : "Combat ended: teleported out.";
      await ctx.sayLocal(summary);
      return {
        summary,
        data: { kills: result.kills, style: result.style, reason: result.reason },
      };
    }
    if (result.reason === "died") {
      const summary =
        result.kills > 0
          ? `Died during combat after ${result.kills} kill(s).`
          : "Died during combat.";
      await ctx.sayLocal(summary);
      ctx.escalate(summary);
      return {
        summary,
        data: { kills: result.kills, style: result.style, reason: result.reason },
      };
    }
    if (result.reason === "flee-needed") {
      const label = result.fleeReason ?? "overwhelmed";
      return fleeAndReport(ctx, {
        kills: result.kills,
        style: result.style,
        reason: result.reason,
        allowAutoLoot,
        ...(result.fleeReason !== undefined ? { fleeReason: result.fleeReason } : {}),
        formatEscaped: (dist) =>
          `Disengaged (${label}) after ${result.kills} kill(s) and fled ${dist}m to safety.`,
        formatIncomplete: (flee) =>
          `Disengaged (${label}) after ${result.kills} kill(s); flee incomplete (${flee.remainingHostiles} hostiles nearby, moved ${flee.distanceMoved}m${flee.hpDropping ? ", HP still dropping" : ""}).`,
      });
    }
    if (result.reason === "stalled") {
      const sd = result.stallDetails;
      const contextParts: string[] = [];
      if (sd?.targetSwitchesSinceProgress && sd.targetSwitchesSinceProgress > 0) {
        contextParts.push(`after ${sd.targetSwitchesSinceProgress} target switch(es)`);
      }
      if (sd?.distanceM !== undefined) {
        contextParts.push(
          sd.maxRangeM !== undefined
            ? `at ${sd.distanceM}m/${sd.maxRangeM}m`
            : `at ${sd.distanceM}m`,
        );
      }
      if (sd?.outOfManaCount && sd.outOfManaCount > 0) {
        contextParts.push(
          sd.mana !== undefined && sd.manaMax !== undefined
            ? `OOM x${sd.outOfManaCount}, MP ${sd.mana}/${sd.manaMax}`
            : `OOM x${sd.outOfManaCount}`,
        );
      }
      const unlootedKills = allowAutoLoot && result.kills > 0 ? result.kills : 0;
      if (unlootedKills > 0) {
        contextParts.push(`${unlootedKills} kill(s) unlooted`);
      }
      const contextSuffix = contextParts.length > 0 ? ` (${contextParts.join(", ")})` : "";
      ctx.escalate(
        `Combat stalled (${result.style}) with no kill or target HP progress` +
          (result.lastTargetGuid ? ` on ${formatEntityTag("target", result.lastTargetGuid)}` : "") +
          `${contextSuffix}.`,
      );
      return {
        summary: `Escalated: combat stalled (${result.kills} kills before stall${unlootedKills > 0 ? `, ${unlootedKills} unlooted` : ""})`,
        data: {
          kills: result.kills,
          style: result.style,
          reason: result.reason,
          ...(unlootedKills > 0 ? { unlootedKills } : {}),
          ...(sd ? { stallDetails: sd } : {}),
        },
      };
    }
    if (result.reason === "obstructed") {
      const targetTag = result.lastTargetGuid
        ? formatEntityTag("target", result.lastTargetGuid)
        : (targetArg ?? "target");
      const summary = `Escalated: ${targetTag} is still alive but obstructed/unreachable (LoS or path blocked).`;
      await ctx.sayLocal(summary);
      ctx.escalate(summary);
      return {
        summary,
        data: {
          kills: result.kills,
          style: result.style,
          reason: result.reason,
          ...(result.lastTargetGuid !== null ? { lastTargetGuid: result.lastTargetGuid } : {}),
        },
      };
    }

    let postThreats: Awaited<ReturnType<typeof assessNearbyThreats>> | null = null;
    let postSelf: Awaited<ReturnType<typeof ctx.client.getSelf>> | null = null;
    const isCleanKillExit =
      result.kills > 0 &&
      (result.reason === "cleared" ||
        result.reason === "single-done" ||
        result.reason === "max-kills");
    if (isCleanKillExit && (allowFlee || allowAutoLoot)) {
      const [fetchedSelf, postCombat, postMonsters] = await Promise.all([
        ctx.client.getSelf(ctx.signal).catch(() => null),
        ctx.client.getCombat(ctx.signal).catch(() => null),
        ctx.client
          .getEntities(
            { category: "monster", maxDistance: 24, limit: 40, worldOnly: true },
            ctx.signal,
          )
          .catch(() => []),
      ]);
      postSelf = fetchedSelf;
      const recentSet = new Set(postCombat?.recentAttackers ?? []);
      postThreats = await assessNearbyThreats(ctx.client, postSelf?.position, postMonsters, {
        recentAttackers: recentSet,
        signal: ctx.signal,
      });
    }

    if (
      (result.reason === "single-done" || result.reason === "max-kills") &&
      allowFlee &&
      result.kills > 0 &&
      postSelf &&
      postThreats
    ) {
      // Never exit silently into unguarded `standby` when multiple same-floor active attackers
      // remain or HP is already depleted after `--count 1` / `--single` inside a dense room.
      const activeAttackers = postThreats.immediateAttackers.length;
      const hpFrac = postSelf.healthMax > 0 ? postSelf.health / postSelf.healthMax : 1;
      if (
        postSelf.health > 0 &&
        (activeAttackers >= POST_EXIT_SWARM_ATTACKERS ||
          (activeAttackers > 0 && hpFrac < POST_EXIT_LOW_HP_FRAC))
      ) {
        return fleeAndReport(ctx, {
          kills: result.kills,
          style: result.style,
          reason: "post-exit-flee",
          maxHops: 2,
          allowAutoLoot,
          formatEscaped: (dist) =>
            `Cleared ${result.kills} hostile(s), then fled ${dist}m from ${activeAttackers} remaining attacker(s).`,
          formatIncomplete: (flee) =>
            `Cleared ${result.kills} hostile(s), but ${flee.remainingHostiles} hostile(s) remain nearby after incomplete flee (moved ${flee.distanceMoved}m${flee.hpDropping ? ", HP still dropping" : ""}).`,
        });
      }
    }

    let lootSummarySuffix = "";
    let lootData: Record<string, unknown> | undefined;
    let skippedUnlootedKills = 0;
    if (
      isCleanKillExit &&
      allowAutoLoot &&
      !ctx.signal.aborted &&
      postSelf &&
      postSelf.health > 0
    ) {
      if (postThreats && !postThreats.isThreatened) {
        const maxCorpses = Math.min(POST_COMBAT_MAX_CORPSES, Math.max(1, result.kills));
        const lootRes = await lootValuableCorpsesNearby(
          ctx,
          POST_COMBAT_AUTO_LOOT_RANGE_M,
          undefined,
          maxCorpses,
        ).catch((err: unknown) => {
          if (
            err instanceof PausedInterruptedError ||
            err instanceof BotPausedError ||
            ctx.signal.aborted
          ) {
            throw err;
          }
          return null;
        });
        const data = lootRes?.data;
        if (data) {
          lootData = data;
          const itemsLooted = typeof data.itemsLooted === "number" ? data.itemsLooted : 0;
          const rejectedCount = typeof data.rejectedCount === "number" ? data.rejectedCount : 0;
          const importantRejected = Array.isArray(data.importantRejected)
            ? data.importantRejected
            : [];
          if (itemsLooted > 0 || rejectedCount > 0 || importantRejected.length > 0) {
            lootSummarySuffix = ` ${lootRes.summary}`;
          }
        }
      } else if (postThreats?.isThreatened) {
        skippedUnlootedKills = result.kills;
        lootSummarySuffix = ` (auto-loot skipped: ${result.kills} kill(s) unlooted while area is threatened)`;
      }
    }

    const baseSummary =
      result.kills > 0
        ? `Combat complete (${result.kills} hostile${result.kills === 1 ? "" : "s"} cleared).`
        : result.reason === "timed-out"
          ? "Combat timed out with no kills."
          : result.reason === "aborted"
            ? "Combat aborted."
            : targetArg
              ? `Target "${targetArg}" not found (dead, despawned, or out of scan range).`
              : "No hostiles in range.";
    const summary = `${baseSummary}${lootSummarySuffix}`;
    await ctx.sayLocal(
      result.lastTargetGuid
        ? `${summary} Last: ${formatEntityTag("target", result.lastTargetGuid)}`
        : summary,
    );
    return {
      summary,
      data: {
        kills: result.kills,
        style: result.style,
        ...(skippedUnlootedKills > 0 ? { unlootedKills: skippedUnlootedKills } : {}),
        ...(lootData ? { loot: lootData } : {}),
      },
    };
  },
});
