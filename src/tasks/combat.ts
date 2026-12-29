import {
  type CombatTactic,
  defineTask,
  engageCombat,
  fleeToSafety,
  formatEntityTag,
  isIndoorLandblock,
  parseNumberArg,
  parseUint32Id,
  SAME_FLOOR_MAX_DZ,
  type TaskContext,
} from "../sdk/index.js";

const POST_EXIT_SWARM_ATTACKERS = 8;
const POST_EXIT_LOW_HP_FRAC = 0.75;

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
    formatEscaped: (distanceMoved: number) => string;
    formatIncomplete: (remainingHostiles: number) => string;
  },
) {
  const fleeRes = await fleeToSafety(ctx);
  const summary = fleeRes.escaped
    ? opts.formatEscaped(fleeRes.distanceMoved)
    : opts.formatIncomplete(fleeRes.remainingHostiles);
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
      flee: fleeRes,
    },
  };
}

export default defineTask({
  name: "combat",
  description:
    "Fight selected target or nearby hostiles with concurrent move-while-casting (--mode melee|missile|magic --tactic auto|kite|pull|stand --target <name|guid> --range 30 --count <N> --spell <name> --single --defensive --no-swap --no-summon --no-flee)",
  async run(ctx, args) {
    const targetArg = typeof args.target === "string" ? args.target : null;
    const explicitGuid = targetArg ? parseUint32Id(targetArg) : null;
    const explicitName = targetArg && explicitGuid === null ? targetArg : null;
    const maxRange = parseNumberArg(args.range ?? args.radius, 30, 1);
    const maxKillsRaw = args.count ?? args["max-kills"];
    const maxKills =
      maxKillsRaw !== undefined
        ? Math.max(1, Math.round(parseNumberArg(maxKillsRaw, 0)))
        : undefined;
    const allowFlee = args["no-flee"] !== true && explicitGuid === null;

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
    if (result.reason === "flee-needed") {
      const label = result.fleeReason ?? "overwhelmed";
      return fleeAndReport(ctx, {
        kills: result.kills,
        style: result.style,
        reason: result.reason,
        ...(result.fleeReason !== undefined ? { fleeReason: result.fleeReason } : {}),
        formatEscaped: (dist) =>
          `Disengaged (${label}) after ${result.kills} kill(s) and fled ${dist}m to safety.`,
        formatIncomplete: (rem) =>
          `Disengaged (${label}) after ${result.kills} kill(s); flee incomplete (${rem} hostiles nearby).`,
      });
    }
    if (result.reason === "stalled") {
      ctx.escalate(
        `Combat stalled (${result.style}) with no kill or target HP progress` +
          (result.lastTargetGuid ? ` on ${formatEntityTag("target", result.lastTargetGuid)}` : "") +
          ".",
      );
      return {
        summary: `Escalated: combat stalled (${result.kills} kills before stall)`,
        data: { kills: result.kills, style: result.style, reason: result.reason },
      };
    }

    if (
      (result.reason === "single-done" || result.reason === "max-kills") &&
      allowFlee &&
      result.kills > 0
    ) {
      // Never exit silently into unguarded `standby` when multiple same-floor active attackers
      // remain or HP is already depleted after `--count 1` / `--single` inside a dense room.
      const [postSelf, postCombat, postMonsters] = await Promise.all([
        ctx.client.getSelf(ctx.signal).catch(() => null),
        ctx.client.getCombat(ctx.signal).catch(() => null),
        ctx.client
          .getEntities(
            { category: "monster", maxDistance: 18, limit: 40, worldOnly: true },
            ctx.signal,
          )
          .catch(() => []),
      ]);
      const indoor = postSelf?.position ? isIndoorLandblock(postSelf.position.landblockId) : false;
      const selfZ = postSelf?.position?.coords.z ?? 0;
      const recentSet = new Set(postCombat?.recentAttackers ?? []);
      const activeAttackers = postMonsters.filter(
        (m) =>
          m.isHostile &&
          !m.isDead &&
          (m.isTargetingSelf || recentSet.has(m.guid)) &&
          (!indoor ||
            m.position == null ||
            Math.abs(m.position.coords.z - selfZ) <= SAME_FLOOR_MAX_DZ),
      ).length;
      const hpFrac = postSelf && postSelf.healthMax > 0 ? postSelf.health / postSelf.healthMax : 1;
      if (
        postSelf &&
        postSelf.health > 0 &&
        (activeAttackers >= POST_EXIT_SWARM_ATTACKERS ||
          (activeAttackers > 0 && hpFrac < POST_EXIT_LOW_HP_FRAC))
      ) {
        return fleeAndReport(ctx, {
          kills: result.kills,
          style: result.style,
          reason: "post-exit-flee",
          formatEscaped: (dist) =>
            `Cleared ${result.kills} hostile(s), then fled ${dist}m from ${activeAttackers} remaining attacker(s).`,
          formatIncomplete: (rem) =>
            `Cleared ${result.kills} hostile(s), but ${rem} hostile(s) remain nearby after incomplete flee.`,
        });
      }
    }

    const summary =
      result.kills > 0
        ? `Combat complete (${result.kills} hostile${result.kills === 1 ? "" : "s"} cleared).`
        : "No hostiles in range.";
    await ctx.sayLocal(
      result.lastTargetGuid
        ? `${summary} Last: ${formatEntityTag("target", result.lastTargetGuid)}`
        : summary,
    );
    return { summary, data: { kills: result.kills, style: result.style } };
  },
});
