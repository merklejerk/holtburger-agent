import {
  type CombatTactic,
  defineTask,
  engageCombat,
  fleeToSafety,
  formatEntityTag,
  parseNumberArg,
  parseUint32Id,
} from "../sdk/index.js";

function parseTacticArg(value: string | boolean | undefined): CombatTactic {
  if (value === "kite" || value === "pull" || value === "stand" || value === "auto") {
    return value;
  }
  return "auto";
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
      const fleeRes = await fleeToSafety(ctx);
      const summary = fleeRes.escaped
        ? `Disengaged (${result.fleeReason ?? "overwhelmed"}) after ${result.kills} kill(s) and fled ${fleeRes.distanceMoved}m to safety.`
        : `Disengaged (${result.fleeReason ?? "overwhelmed"}) after ${result.kills} kill(s); flee incomplete (${fleeRes.remainingHostiles} hostiles nearby).`;
      await ctx.sayLocal(summary);
      if (!fleeRes.escaped) {
        ctx.escalate(summary);
      }
      return {
        summary,
        data: {
          kills: result.kills,
          style: result.style,
          reason: result.reason,
          fleeReason: result.fleeReason,
          flee: fleeRes,
        },
      };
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
