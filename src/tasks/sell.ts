import {
  defineTask,
  ensureCombatMode,
  formatHexId,
  parseUint32Id,
  sellItemsAtVendor,
} from "../sdk/index.js";

export default defineTask({
  name: "sell",
  description:
    "Sell carried item GUIDs to an open vendor, stripping and remembering per-vendor rejected item types (--vendor <guid> --items <guid1,guid2,...>)",
  async run(ctx, args) {
    const vendorRaw = typeof args.vendor === "string" ? args.vendor : "";
    const vendorGuid = parseUint32Id(vendorRaw);
    if (vendorGuid === null) {
      ctx.escalate("sell requires --vendor <guid>.");
      return { summary: "Missing --vendor <guid>" };
    }
    const itemsRaw = typeof args.items === "string" ? args.items : "";
    const itemGuids = itemsRaw
      .split(",")
      .map((s) => parseUint32Id(s.trim()))
      .filter((g): g is number => g !== null);
    if (itemGuids.length === 0) {
      ctx.escalate("sell requires --items <guid1,guid2,...>.");
      return { summary: "Missing --items" };
    }

    const [self, inv, vendorDetail] = await Promise.all([
      ctx.client.getSelf(ctx.signal),
      ctx.client.getInventory(ctx.signal),
      ctx.client.getEntityDetail(vendorGuid, undefined, ctx.signal).catch(() => null),
    ]);
    await ensureCombatMode(ctx, self.combatMode, "peace", 3_000);

    const byGuid = new Map<number, string>();
    for (const container of inv.containers) {
      if (inv.openWorldContainer !== null && inv.openWorldContainer === container.guid) continue;
      for (const item of container.items) {
        byGuid.set(item.guid, item.name);
      }
    }
    const missingGuids: number[] = [];
    const candidates: Array<{ guid: number; name: string }> = [];
    for (const guid of itemGuids) {
      const name = byGuid.get(guid);
      if (name === undefined) {
        missingGuids.push(guid);
      } else {
        candidates.push({ guid, name });
      }
    }
    if (candidates.length === 0) {
      const msg = `None of the requested --items were found in carried inventory (${missingGuids.map(formatHexId).join(", ")}).`;
      ctx.escalate(msg);
      return { summary: msg };
    }
    const vendorKey = vendorDetail?.name ?? formatHexId(vendorGuid);
    const result = await sellItemsAtVendor(ctx, vendorGuid, vendorKey, candidates);
    const rejectedNote =
      result.newlyRejected.length > 0
        ? ` (newly rejected: ${result.newlyRejected.join(", ")})`
        : "";
    const skipNote =
      result.skipped.length > 0 ? ` (skipped ${result.skipped.length} refused item(s))` : "";
    const missingNote =
      missingGuids.length > 0 ? ` (ignored ${missingGuids.length} non-inventory GUID(s))` : "";
    const summary = `Sold ${result.soldGuids.length}/${candidates.length} item(s) to ${vendorKey}${skipNote}${rejectedNote}${missingNote}.${result.error ? ` Error: ${result.error}` : ""}`;
    await ctx.sayLocal(summary);
    if (result.error) {
      ctx.escalate(summary, { vendorGuid, vendorKey, ...result });
    }
    return { summary, data: { ...result, vendorKey, missingGuids } };
  },
});
