import {
  BotPausedError,
  defineTask,
  ensureCombatMode,
  LiveApiError,
  navigateToEntity,
  PausedInterruptedError,
  parseNumberArg,
} from "../sdk/index.js";

export default defineTask({
  name: "loot",
  description:
    "Loot nearby corpses or recover own corpse (--range 18 --match <item> --rares --own)",
  async run(ctx, args) {
    const maxRange = parseNumberArg(args.range, 18, 3);
    const matchFilter = typeof args.match === "string" ? args.match.toLowerCase() : null;
    const raresOnly = args.rares === true;
    const ownOnly = args.own === true;

    const self = await ctx.client.getSelf(ctx.signal);
    const selfName = (self.name ?? "").toLowerCase();

    const entities = await ctx.client.getEntities(
      { maxDistance: maxRange, limit: 60, includeFacts: true, worldOnly: true },
      ctx.signal,
    );

    const corpses = entities.filter((e) => {
      if (!e.facts?.isCorpse) return false;
      if (ownOnly && selfName) {
        return e.name.toLowerCase().includes(selfName);
      }
      return true;
    });

    if (corpses.length === 0) {
      const msg = `No corpses found within ${maxRange}m.`;
      await ctx.sayLocal(msg);
      return { summary: msg, data: { corpsesLooted: 0, itemsLooted: 0 } };
    }

    let corpsesLooted = 0;
    let itemsLooted = 0;
    const raresLooted: string[] = [];

    for (let idx = 0; idx < corpses.length; idx++) {
      await ctx.checkpoint();
      const corpse = corpses[idx];
      if (!corpse) continue;

      ctx.hud.setProgress([
        `Looting corpse **${idx + 1}/${corpses.length}**: ${corpse.name}`,
        `Items looted: **${itemsLooted}**`,
      ]);

      try {
        if ((corpse.distanceToSelf ?? 0) > 3.5) {
          const nav = await navigateToEntity(ctx, corpse.guid, {
            arrivalDistance: 2.5,
            maxSteps: 10,
            doorPolicy: "open-only",
          });
          if (!nav.reached) {
            continue;
          }
        }

        const curSelf = await ctx.client.getSelf(ctx.signal);
        await ensureCombatMode(ctx, curSelf.combatMode, "peace", 3_000);
        let inv = await ctx.client.getInventory(ctx.signal);
        if (inv.openWorldContainer !== corpse.guid) {
          await ctx.client.command(
            { kind: "use-entity", guid: corpse.guid, unrestricted: false },
            { until: "settled", timeoutMs: 5_000 },
            ctx.signal,
          );
          inv = await ctx.client.getInventory(ctx.signal);
        }

        if (inv.openWorldContainer !== corpse.guid) {
          continue;
        }

        const container = inv.containers.find((c) => c.guid === corpse.guid);
        const toLoot = (container?.items ?? []).filter((item) => {
          if (raresOnly && !item.isRare) return false;
          if (matchFilter && !item.name.toLowerCase().includes(matchFilter)) return false;
          return true;
        });

        for (const item of toLoot) {
          await ctx.checkpoint();
          const pickRes = await ctx.client.command(
            { kind: "inventory", item: item.guid, target: { kind: "pickup", container: null } },
            { until: "settled", timeoutMs: 4_000 },
            ctx.signal,
          );
          if (pickRes.accepted) {
            itemsLooted++;
            if (item.isRare) {
              raresLooted.push(item.name);
              await ctx.hud.toast(`Looted RARE: ${item.name}!`, "success", "alert");
            }
          }
          await ctx.sleep(420);
        }

        await ctx.client
          .command(
            { kind: "close-container", guid: corpse.guid },
            { until: "accepted" },
            ctx.signal,
          )
          .catch(() => {});
        corpsesLooted++;
      } catch (err) {
        if (err instanceof PausedInterruptedError) {
          idx--;
          continue;
        }
        // Skip corpses that decayed or left PVS while iterating.
        if (
          err instanceof LiveApiError &&
          !(err instanceof BotPausedError) &&
          (err.status === 400 || err.status === 404)
        ) {
          continue;
        }
        throw err;
      }
    }

    const rareSuffix = raresLooted.length > 0 ? ` Rares: ${raresLooted.join(", ")}!` : "";
    const summary = `Looted ${itemsLooted} item(s) from ${corpsesLooted} corpse(s).${rareSuffix}`;
    await ctx.sayLocal(summary);
    return {
      summary,
      data: {
        corpsesLooted,
        itemsLooted,
        ...(raresLooted.length > 0 ? { raresLooted } : {}),
      },
    };
  },
});
