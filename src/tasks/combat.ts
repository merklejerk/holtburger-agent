import {
  type CombatTactic,
  defineTask,
  engageCombat,
  formatEntityTag,
  parseNumberArg,
  toUint32,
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
    "Fight selected target or nearby hostiles with concurrent move-while-casting (--mode melee|missile|magic --tactic auto|kite|pull|stand --target <name|guid> --range 30 --spell <name> --single --defensive --no-swap --no-summon)",
  async run(ctx, args) {
    const targetArg = typeof args.target === "string" ? args.target : null;
    const explicitGuid = targetArg && /^\d+$/.test(targetArg) ? toUint32(Number(targetArg)) : null;
    const explicitName = targetArg && explicitGuid === null ? targetArg : null;

    const result = await engageCombat(ctx, {
      maxRange: parseNumberArg(args.range, 30, 1),
      singleOnly: args.single === true,
      defensiveOnly: args.defensive === true,
      disableLoadoutSwap: args["no-swap"] === true,
      disableSummon: args["no-summon"] === true,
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
