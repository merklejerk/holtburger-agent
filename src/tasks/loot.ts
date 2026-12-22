import type { LiveApiSchemas } from "../protocol/types.js";
import {
  BotPausedError,
  DEFAULT_SURVIVAL_CONFIG,
  defineTask,
  ensureCombatMode,
  evaluateSurvivalReflex,
  LiveApiError,
  loadSurvivalResources,
  navigateToEntity,
  PausedInterruptedError,
  parseNumberArg,
  runSurvivalReflex,
  type SurvivalResources,
  type TaskContext,
} from "../sdk/index.js";

/** Minimum time a corpse loot window stays open so viewers can see it without delaying multi-item loots. */
const MIN_LOOT_WINDOW_VISIBLE_MS = 450;
/**
 * Grace window to wait for a freshly killed mob's death animation to spawn its corpse entity
 * when `loot` is invoked immediately after `combat` finishes. Zero delay when a corpse is already present.
 */
export const CORPSE_SPAWN_GRACE_MS = 1_500;
/** Poll cadence during `CORPSE_SPAWN_GRACE_MS`. */
export const CORPSE_SPAWN_POLL_INTERVAL_MS = 250;

/** Scan nearby corpses, polling briefly if none are present yet so post-combat death animations can settle. */
export async function findNearbyCorpses(
  ctx: TaskContext,
  options: {
    maxRange: number;
    ownOnly: boolean;
    selfName: string;
    graceMs?: number;
    pollIntervalMs?: number;
  },
): Promise<LiveApiSchemas["EntitySummary"][]> {
  const graceMs = options.graceMs ?? CORPSE_SPAWN_GRACE_MS;
  const pollIntervalMs = options.pollIntervalMs ?? CORPSE_SPAWN_POLL_INTERVAL_MS;
  const deadline = Date.now() + Math.max(0, graceMs);

  while (!ctx.signal.aborted) {
    await ctx.checkpoint();
    const entities = await ctx.client.getEntities(
      { category: "corpse", maxDistance: options.maxRange, limit: 60, worldOnly: true },
      ctx.signal,
    );
    const corpses = entities.filter((e) => {
      if (e.category !== "corpse") return false;
      if (options.ownOnly && options.selfName) {
        return e.name.toLowerCase().includes(options.selfName);
      }
      return true;
    });
    if (corpses.length > 0) return corpses;

    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) return [];
    await ctx.sleep(Math.min(pollIntervalMs, remainingMs));
  }
  return [];
}

/**
 * Run survival reflexes if vitals are low while looting a corpse, closing the world container
 * beforehand (ACE rejects casts with "You're too busy!" while a container is open) and restoring
 * peace mode + reopening the corpse afterward so pickup continues cleanly.
 */
async function healAndReopenCorpseIfNeeded(
  ctx: TaskContext,
  resources: SurvivalResources,
  corpseGuid: number,
): Promise<void> {
  const curSelf = await ctx.client.getSelf(ctx.signal);
  const decision = evaluateSurvivalReflex(curSelf, resources, DEFAULT_SURVIVAL_CONFIG);
  if (decision.kind === "none") {
    return;
  }
  await ctx.client
    .command(
      { kind: "close-container", guid: corpseGuid },
      { until: "settled", timeoutMs: 3_000 },
      ctx.signal,
    )
    .catch(() => {});
  await runSurvivalReflex(ctx, curSelf, resources, DEFAULT_SURVIVAL_CONFIG);
  const postSelf = await ctx.client.getSelf(ctx.signal);
  await ensureCombatMode(ctx, postSelf.combatMode, "peace", 3_000);
  await ctx.client.command(
    { kind: "use-entity", guid: corpseGuid, unrestricted: false },
    { until: "settled", timeoutMs: 5_000 },
    ctx.signal,
  );
}

export default defineTask({
  name: "loot",
  description:
    "Loot nearby corpses or recover own corpse (--range 18 --match <item> --rares --own)",
  async run(ctx, args) {
    const maxRange = parseNumberArg(args.range, 18, 3);
    const matchFilter = typeof args.match === "string" ? args.match.toLowerCase() : null;
    const raresOnly = args.rares === true;
    const ownOnly = args.own === true;

    const [self, survivalResources] = await Promise.all([
      ctx.client.getSelf(ctx.signal),
      loadSurvivalResources(ctx),
    ]);
    const selfName = (self.name ?? "").toLowerCase();

    const corpses = await findNearbyCorpses(ctx, { maxRange, ownOnly, selfName });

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
        const openedAt = Date.now();

        const container = inv.containers.find((c) => c.guid === corpse.guid);
        const toLoot = (container?.items ?? []).filter((item) => {
          if (raresOnly && !item.isRare) return false;
          if (matchFilter && !item.name.toLowerCase().includes(matchFilter)) return false;
          return true;
        });

        const pickedNames: string[] = [];
        for (const item of toLoot) {
          await ctx.checkpoint();
          await healAndReopenCorpseIfNeeded(ctx, survivalResources, corpse.guid);
          const pickRes = await ctx.client.command(
            { kind: "inventory", item: item.guid, target: { kind: "pickup", container: null } },
            { until: "settled", timeoutMs: 4_000 },
            ctx.signal,
          );
          if (pickRes.accepted) {
            itemsLooted++;
            pickedNames.push(item.name);
            if (item.isRare) {
              raresLooted.push(item.name);
              await ctx.hud.toast(`Looted RARE: ${item.name}!`, "success", "alert");
            }
          }
        }
        if (pickedNames.length > 0) {
          const preview = pickedNames.slice(0, 4).join(", ");
          const extra = pickedNames.length > 4 ? ` +${pickedNames.length - 4} more` : "";
          ctx.beat?.(
            "loot",
            `Looted ${pickedNames.length} item(s) from ${corpse.name}: ${preview}${extra}`,
            {
              corpse: corpse.name,
              count: pickedNames.length,
              items: pickedNames.slice(0, 8),
            },
          );
        }

        const remainingVisibleMs = MIN_LOOT_WINDOW_VISIBLE_MS - (Date.now() - openedAt);
        if (remainingVisibleMs > 0) {
          await ctx.sleep(remainingVisibleMs);
        }

        await ctx.client
          .command(
            { kind: "close-container", guid: corpse.guid },
            { until: "settled", timeoutMs: 3_000 },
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
