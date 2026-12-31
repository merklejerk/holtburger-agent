import type { LiveApiSchemas } from "../protocol/types.js";
import {
  BotPausedError,
  defineTask,
  ensureCombatMode,
  evaluateBurdenGuard,
  getOwnedInventoryItems,
  OVERBURDENED_THRESHOLD,
  PausedInterruptedError,
  parseNumberArg,
  parseUint32Id,
  type TaskContext,
  type TaskResult,
} from "../sdk/index.js";

function findOwnedItem(
  items: LiveApiSchemas["InventoryItemView"][],
  query: string,
): LiveApiSchemas["InventoryItemView"] | null {
  const guid = parseUint32Id(query);
  if (guid !== null) {
    return items.find((i) => i.guid === guid) ?? null;
  }
  const needle = query.toLowerCase();
  return items.find((i) => i.name.toLowerCase().includes(needle)) ?? null;
}

async function runVendorRestock(
  ctx: TaskContext,
  options: {
    budget?: number;
    category?: LiveApiSchemas["SpellComponentCategory"];
    dryRun: boolean;
  },
) {
  const vendorView = await ctx.client.getVendor(ctx.signal);
  const vendorGuid = vendorView.vendorGuid;
  if (vendorGuid === null || vendorGuid === undefined) {
    ctx.escalate("No open vendor session for restocking. Open a vendor first.");
    return { summary: "Aborted: no open vendor" };
  }

  const fill: LiveApiSchemas["VendorFillOptions"] = {
    ...(options.budget !== undefined ? { budget: options.budget } : {}),
    ...(options.category !== undefined ? { category: options.category } : {}),
  };

  const preview = await ctx.client.preview(
    {
      kind: "vendor",
      vendor: vendorGuid,
      buys: [],
      sells: [],
      fill,
    },
    ctx.signal,
  );

  if (preview.kind !== "vendor" || preview.outcome.kind !== "ready") {
    const reason =
      preview.kind === "vendor" && preview.outcome.kind === "rejected"
        ? preview.outcome.reason
        : "vendor preview failed";
    return { summary: `Vendor restock rejected: ${reason}` };
  }

  const fillView = preview.outcome.fill;
  if (!fillView || fillView.draft.buys.length === 0) {
    return {
      summary: "All saved component targets are already stocked.",
      data: { shortfalls: fillView?.shortfalls ?? [] },
    };
  }

  const totalBuyCost = preview.outcome.quote.buys.reduce((sum, line) => sum + line.total, 0);

  if (options.dryRun) {
    return {
      summary: `Dry run: would buy ${fillView.draft.buys.length} line(s) for ${totalBuyCost} pyreals`,
      data: { quote: preview.outcome.quote, shortfalls: fillView.shortfalls },
    };
  }

  ctx.hud.setProgress([
    `Restocking ${fillView.draft.buys.length} component line(s)...`,
    `Estimated cost: ${totalBuyCost} pyreals`,
  ]);

  const res = await ctx.client.command(
    {
      kind: "vendor-trade",
      vendor: fillView.draft.vendor,
      buys: fillView.draft.buys,
      sells: fillView.draft.sells,
    },
    { until: "settled", timeoutMs: 12_000 },
    ctx.signal,
  );

  const summary = res.accepted
    ? `Vendor restock submitted (${fillView.draft.buys.length} lines, ~${totalBuyCost} pyreals).`
    : "Vendor restock rejected.";
  await ctx.sayLocal(summary);
  return { summary, data: { shortfalls: fillView.shortfalls, settled: res.settled } };
}

async function runSalvage(ctx: TaskContext, match: string | null, dryRun: boolean) {
  const inventory = await ctx.client.getInventory(ctx.signal);
  const owned = getOwnedInventoryItems(inventory);
  const ust = owned.find((i) => /\bust\b/i.test(i.name));
  if (!ust) {
    ctx.escalate("No Ust found in carried inventory for salvaging.");
    return { summary: "Aborted: no Ust in inventory" };
  }

  const candidates = owned.filter((i) => {
    if (i.guid === ust.guid) return false;
    if (!match) return false;
    return i.name.toLowerCase().includes(match.toLowerCase());
  });

  if (candidates.length === 0) {
    return { summary: `No carried items matched "${match ?? ""}" for salvage.` };
  }

  const itemGuids = candidates.map((i) => i.guid);
  const preview = await ctx.client.preview(
    { kind: "salvage", items: itemGuids, tool: ust.guid },
    ctx.signal,
  );

  if (preview.kind !== "salvage" || preview.outcome.kind !== "ready") {
    return {
      summary: `Salvage preview not ready (${preview.kind === "salvage" ? preview.outcome.kind : preview.kind}).`,
    };
  }

  if (dryRun) {
    return {
      summary: `Dry run: ${candidates.length} item(s) -> ${preview.outcome.bags.length} salvage bag(s)`,
      data: { bags: preview.outcome.bags },
    };
  }

  const res = await ctx.client.command(
    { kind: "salvage", items: itemGuids, tool: ust.guid },
    { until: "settled", timeoutMs: 10_000 },
    ctx.signal,
  );

  const summary = res.accepted
    ? `Salvaged ${candidates.length} item(s) into ${preview.outcome.bags.length} bag(s).`
    : "Salvage command rejected.";
  await ctx.sayLocal(summary);
  return { summary, data: { count: candidates.length, bags: preview.outcome.bags } };
}

/**
 * Check burden before each craft combine: emit a loud toast/warning once at >=85%, and stop with
 * an escalation at >=100% unless `--allow-overburdened` is explicitly set.
 */
export async function checkCraftBurdenGuard(
  ctx: TaskContext,
  options: {
    allowOverburdened: boolean;
    warnedHigh: boolean;
    completed: number;
    requested: number;
  },
): Promise<{ stop: TaskResult | null; warnedHigh: boolean }> {
  const self = await ctx.client.getSelf(ctx.signal).catch((err: unknown) => {
    if (
      err instanceof PausedInterruptedError ||
      err instanceof BotPausedError ||
      ctx.signal.aborted
    ) {
      throw err;
    }
    return null;
  });
  const guard = evaluateBurdenGuard(self?.burden);
  if (guard.level === "ok" || !guard.warning) {
    return { stop: null, warnedHigh: options.warnedHigh };
  }

  if (guard.level === "overburdened" && !options.allowOverburdened) {
    const msg = `${guard.warning} Stopped crafting after ${options.completed}/${options.requested} combine(s).`;
    ctx.hud.setProgress([`- [ ] Stopped: ${guard.warning}`]);
    await ctx.hud.toast(msg, "error").catch(() => {});
    await ctx.sayLocal(msg, "error").catch(() => {});
    ctx.escalate(msg, {
      burden: guard.burden,
      threshold: OVERBURDENED_THRESHOLD,
      completed: options.completed,
      requested: options.requested,
      overrideFlag: "--allow-overburdened",
    });
    return {
      stop: {
        summary: `Stopped crafting ${options.completed}/${options.requested}: ${guard.warning}`,
        data: {
          completed: options.completed,
          requested: options.requested,
          burden: guard.burden,
          overburdened: true,
        },
      },
      warnedHigh: true,
    };
  }

  if (!options.warnedHigh) {
    await ctx.hud.toast(guard.warning, "warn").catch(() => {});
    await ctx.sayLocal(guard.warning, "warn").catch(() => {});
    ctx.beat?.("craft", guard.warning, {
      burden: guard.burden,
      level: guard.level,
      ...(options.allowOverburdened ? { allowOverburdened: true } : {}),
    });
  }
  return { stop: null, warnedHigh: true };
}

/**
 * Execute one `use-item` combine with single retries for transient `"too busy"` locks and
 * `YouMustBeInPeaceModeToTrade` (auto-switching to peace mode instead of burning the batch).
 */
export async function executeCombineWithRetries(
  ctx: TaskContext,
  sourceGuid: number,
  targetGuid: number,
): Promise<{
  outcome: Awaited<ReturnType<TaskContext["client"]["command"]>>;
  peaceModeRetryFailed: boolean;
}> {
  const sendUse = () =>
    ctx.client.command(
      { kind: "use-item", source: sourceGuid, target: targetGuid },
      { until: "settled", timeoutMs: 8_000 },
      ctx.signal,
    );

  let res = await sendUse();
  let peaceModeRetried = false;

  // Retry once after switching to peace mode if ACE rejected the combine for combat stance.
  if (
    res.outcome?.kind === "item-use" &&
    res.outcome.completion.kind === "completed" &&
    res.outcome.completion.weenieError === "YouMustBeInPeaceModeToTrade"
  ) {
    peaceModeRetried = true;
    const switched = await ensureCombatMode(ctx, undefined, "peace", 3_000);
    if (!switched) {
      return { outcome: res, peaceModeRetryFailed: true };
    }
    ctx.beat?.("craft", "Switched to peace mode after YouMustBeInPeaceModeToTrade; retrying.");
    res = await sendUse();
  }

  // Retry once after brief pause if server reports transient busy animation lock.
  if (res.outcome?.kind === "item-use" && res.outcome.messages.some((m) => /too busy/i.test(m))) {
    await ctx.sleep(450);
    res = await sendUse();
  }

  const stillPeaceError =
    peaceModeRetried &&
    res.outcome?.kind === "item-use" &&
    res.outcome.completion.kind === "completed" &&
    res.outcome.completion.weenieError === "YouMustBeInPeaceModeToTrade";
  return { outcome: res, peaceModeRetryFailed: stillPeaceError };
}

export default defineTask({
  name: "craft",
  description:
    "Item crafting (--source <item> --target <item> --count 10 [--allow-overburdened]), salvage (--salvage --match <name>), or vendor restock (--restock --budget <pyreals>)",
  async run(ctx, args) {
    const dryRun = args["dry-run"] === true;
    const allowOverburdened = args["allow-overburdened"] === true;

    if (args.restock === true) {
      const parsedBudget = parseNumberArg(args.budget, -1);
      const budget = parsedBudget >= 0 ? parsedBudget : undefined;
      const category =
        typeof args.category === "string"
          ? (args.category as LiveApiSchemas["SpellComponentCategory"])
          : undefined;
      return runVendorRestock(ctx, {
        ...(budget !== undefined ? { budget } : {}),
        ...(category !== undefined ? { category } : {}),
        dryRun,
      });
    }

    if (args.salvage === true) {
      const match = typeof args.match === "string" ? args.match : null;
      return runSalvage(ctx, match, dryRun);
    }

    const sourceQuery = typeof args.source === "string" ? args.source : null;
    const targetQuery = typeof args.target === "string" ? args.target : null;
    const count = Math.max(1, Math.floor(parseNumberArg(args.count, 1)));

    if (!sourceQuery || !targetQuery) {
      ctx.escalate(
        "Craft requires --source <item> and --target <item> (or --salvage / --restock).",
      );
      return { summary: "Aborted: missing --source / --target" };
    }

    let completed = 0;
    let warnedHighBurden = false;
    const messages: string[] = [];

    for (let i = 0; i < count; i++) {
      await ctx.checkpoint();
      ctx.hud.setProgress([
        `Crafting: **${sourceQuery}** -> **${targetQuery}**`,
        `Progress: **${completed}/${count}**`,
      ]);

      try {
        const burdenCheck = await checkCraftBurdenGuard(ctx, {
          allowOverburdened,
          warnedHigh: warnedHighBurden,
          completed,
          requested: count,
        });
        warnedHighBurden = burdenCheck.warnedHigh;
        if (burdenCheck.stop) {
          return burdenCheck.stop;
        }

        const inv = await ctx.client.getInventory(ctx.signal);
        const owned = getOwnedInventoryItems(inv);
        const source = findOwnedItem(owned, sourceQuery);
        const target = findOwnedItem(owned, targetQuery);

        if (!source || !target) {
          break;
        }

        const preview = await ctx.client.preview(
          { kind: "item-use-target", source: source.guid, target: target.guid },
          ctx.signal,
        );
        if (preview.kind === "item-use-target" && !preview.eligible) {
          ctx.escalate(`Craft not eligible: ${preview.reason ?? "ineligible"}`);
          break;
        }
        if (dryRun) {
          return {
            summary: `Dry run: ${source.name} -> ${target.name} is eligible`,
            data: { source: source.name, target: target.name },
          };
        }

        const { outcome: res, peaceModeRetryFailed } = await executeCombineWithRetries(
          ctx,
          source.guid,
          target.guid,
        );
        if (peaceModeRetryFailed) {
          const errMsg =
            "Craft failed: could not switch to peace mode (YouMustBeInPeaceModeToTrade).";
          ctx.escalate(errMsg, { completed, requested: count });
          await ctx.hud.toast(errMsg, "error").catch(() => {});
          break;
        }

        if (res.outcome?.kind === "item-use") {
          messages.push(...res.outcome.messages.slice(-2));
          if (
            res.outcome.completion.kind === "completed" &&
            res.outcome.completion.weenieError !== null &&
            res.outcome.completion.weenieError !== undefined
          ) {
            break;
          }
        }
        completed++;
        await ctx.sleep(250);
      } catch (err) {
        if (err instanceof PausedInterruptedError) {
          i--;
          continue;
        }
        throw err;
      }
    }

    const summary = `Crafted ${completed}/${count} (${sourceQuery} -> ${targetQuery}).`;
    await ctx.sayLocal(summary);
    return { summary, data: { completed, requested: count, messages: messages.slice(-5) } };
  },
});
