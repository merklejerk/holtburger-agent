import {
  defineTask,
  ensureCombatMode,
  extractSkillLevels,
  formatEntityTag,
  loadSurvivalResources,
  PausedInterruptedError,
  parseNumberArg,
  pickBestSpell,
  runSurvivalReflex,
} from "../sdk/index.js";

export default defineTask({
  name: "follow",
  description: "Follow a player or fellowship leader (--target <name> --distance 8 --heal)",
  async run(ctx, args) {
    const followDistance = parseNumberArg(args.distance, 8, 2);
    const healAlly = args.heal === true;

    const [social, survivalResources, knownSpells, sheet] = await Promise.all([
      ctx.client.getSocial(ctx.signal),
      loadSurvivalResources(ctx),
      healAlly
        ? ctx.client.getSpells({ known: true, hasComponents: true }, ctx.signal).catch(() => [])
        : Promise.resolve([]),
      healAlly ? ctx.client.getSelfSheet(ctx.signal).catch(() => null) : Promise.resolve(null),
    ]);
    const skillLevels = sheet ? extractSkillLevels(sheet) : undefined;

    let targetName = typeof args.target === "string" ? args.target.trim() : "";
    if (!targetName && social.fellowship) {
      const leader = social.fellowship.members.find(
        (m) => m.guid === social.fellowship?.leaderGuid,
      );
      if (leader) {
        targetName = leader.name;
      }
    }

    if (!targetName) {
      ctx.escalate("No follow target specified and not in a fellowship with a visible leader.");
      return { summary: "Aborted: no follow target" };
    }

    const healOtherSpell = healAlly
      ? pickBestSpell(
          knownSpells,
          /^(heal other|incantation of heal other)/i,
          (s) => s.isBeneficial && s.castingRoute === "selected-target",
          skillLevels,
        )
      : null;

    ctx.hud.setProgress([`Following **${targetName}** (${followDistance}m)`]);

    let missingSince: number | null = null;
    let lastSteeredGuid: number | null = null;

    while (!ctx.signal.aborted) {
      await ctx.checkpoint();

      try {
        const [self, entities] = await Promise.all([
          ctx.client.getSelf(ctx.signal),
          ctx.client.getEntities(
            { category: "player", maxDistance: 80, worldOnly: true },
            ctx.signal,
          ),
        ]);

        const reflex = await runSurvivalReflex(ctx, self, survivalResources);
        if (reflex.acted) {
          lastSteeredGuid = null;
          continue;
        }

        const target = entities.find(
          (e) => e.guid !== self.guid && e.name.toLowerCase().includes(targetName.toLowerCase()),
        );

        if (!target) {
          if (missingSince === null) {
            missingSince = Date.now();
            ctx.hud.setProgress([`Searching for **${targetName}**...`]);
          } else if (Date.now() - missingSince > 15_000) {
            ctx.escalate(`Lost sight of follow target "${targetName}" for >15s.`);
            missingSince = Date.now();
          }
          lastSteeredGuid = null;
          await ctx.sleep(1_000);
          continue;
        }

        missingSince = null;
        const dist = target.distanceToSelf ?? 0;

        // Optional ally healing support when within spell range (~24m).
        if (
          healAlly &&
          healOtherSpell &&
          dist <= 24 &&
          target.healthFraction !== null &&
          target.healthFraction !== undefined &&
          target.healthFraction < 0.65 &&
          self.mana >= healOtherSpell.baseMana
        ) {
          await ensureCombatMode(ctx, self.combatMode, "magic");
          await ctx.client.command(
            { kind: "set-selection", guid: target.guid },
            { until: "accepted" },
            ctx.signal,
          );
          await ctx.client.command(
            {
              kind: "cast-spell",
              spellId: healOtherSpell.id,
              aim: { kind: "normal", selection: target.guid },
            },
            { until: "settled", timeoutMs: 6_000 },
            ctx.signal,
          );
          lastSteeredGuid = null;
          continue;
        }

        const isFollowingTarget =
          self.navigation !== null &&
          self.navigation !== undefined &&
          self.navigation.goal.kind === "follow" &&
          self.navigation.goal.target === target.guid;

        if (
          !isFollowingTarget &&
          (dist > followDistance + 1.5 || lastSteeredGuid !== target.guid)
        ) {
          await ctx.client.command(
            {
              kind: "steer",
              goal: {
                kind: "follow",
                target: target.guid,
                followDistance,
                gait: "run",
              },
              maxDurationMs: 30_000,
              stuckTimeoutMs: 4_000,
            },
            { until: "accepted" },
            ctx.signal,
          );
          lastSteeredGuid = target.guid;
        }

        ctx.hud.setProgress([
          `Following **${target.name}** (${dist.toFixed(1)}m / target ${followDistance}m)`,
          ...(healAlly ? [`Support heal: ${healOtherSpell ? "ON" : "no Heal Other spell"}`] : []),
        ]);

        await ctx.hud.markers([
          {
            id: "follow-target",
            namespace: "follow",
            ttlMs: 5_000,
            color: [0.2, 0.85, 1.0, 0.9],
            geometry: {
              shape: "entity",
              beacon: true,
              throughWall: true,
              guid: target.guid,
              label: `Follow (${dist.toFixed(0)}m)`,
            },
          },
        ]);

        await ctx.sleep(800);
      } catch (err) {
        if (err instanceof PausedInterruptedError) {
          lastSteeredGuid = null;
          continue;
        }
        throw err;
      }
    }

    await ctx.client
      .command({ kind: "stop-movement" }, { until: "accepted" }, ctx.signal)
      .catch(() => {});
    return {
      summary: `Stopped following ${formatEntityTag(targetName, lastSteeredGuid ?? 0)}.`,
    };
  },
});
