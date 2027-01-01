import { describe, expect, it, vi } from "vitest";
import {
  filterKnownVendorRejections,
  loadVendorRejections,
  parseVendorSellRejection,
  recordVendorRejection,
  sellItemsAtVendor,
} from "../src/sdk/vendor.js";
import { makeTaskContext } from "./helpers.js";

describe("vendor sell rejection helpers", () => {
  it("parses rejected item names from vendor-trade selling failure messages", () => {
    expect(parseVendorSellRejection("Carnelian: This vendor does not buy that item type")).toBe(
      "Carnelian",
    );
    expect(parseVendorSellRejection("Pathwarden Gauntlets: This item has no unit value")).toBe(
      "Pathwarden Gauntlets",
    );
    expect(parseVendorSellRejection("A Note From Ciandra: Item value is not available")).toBe(
      "A Note From Ciandra",
    );
    expect(parseVendorSellRejection("Academy Wand: This item cannot be sold")).toBe("Academy Wand");
    expect(parseVendorSellRejection("The vendor refused the transaction")).toBeNull();
  });

  it("strips refused items, remembers per-vendor rejections in world state, and completes the rest of the batch", async () => {
    const sentBatches: number[][] = [];
    const ctx = makeTaskContext({
      client: {
        command: vi.fn(async (cmd: { kind: string; sells?: number[]; vendor?: number }) => {
          const sells = cmd.sells ?? [];
          sentBatches.push([...sells]);
          // Reject Carnelian (guid 2) and Empty Flask (guid 3, 4) across passes.
          if (sells.includes(2)) {
            return {
              accepted: true,
              outcome: {
                kind: "vendor-trade",
                sequence: 1,
                vendor: cmd.vendor ?? 0,
                sold: [],
                outcome: {
                  kind: "failed",
                  phase: "selling",
                  message: "Carnelian: This vendor does not buy that item type",
                },
              },
            };
          }
          if (sells.includes(6)) {
            return {
              accepted: true,
              outcome: {
                kind: "vendor-trade",
                sequence: 1,
                vendor: cmd.vendor ?? 0,
                sold: [],
                outcome: {
                  kind: "failed",
                  phase: "selling",
                  message: "A Note From Ciandra: Item value is not available",
                },
              },
            };
          }
          if (sells.includes(7)) {
            return {
              accepted: true,
              outcome: {
                kind: "vendor-trade",
                sequence: 1,
                vendor: cmd.vendor ?? 0,
                sold: [],
                outcome: {
                  kind: "failed",
                  phase: "selling",
                  message: "Academy Wand: This item cannot be sold",
                },
              },
            };
          }
          if (sells.includes(3) || sells.includes(4)) {
            return {
              accepted: true,
              outcome: {
                kind: "vendor-trade",
                sequence: 2,
                vendor: cmd.vendor ?? 0,
                sold: [],
                outcome: {
                  kind: "failed",
                  phase: "selling",
                  message: "Empty Flask: This vendor does not buy that item type",
                },
              },
            };
          }
          return {
            accepted: true,
            outcome: {
              kind: "vendor-trade",
              sequence: 3,
              vendor: cmd.vendor ?? 0,
              sold: sells,
              outcome: { kind: "completed" },
            },
          };
        }),
      },
    });

    const items = [
      { guid: 1, name: "Qafiya" },
      { guid: 2, name: "Carnelian" },
      { guid: 3, name: "Empty Flask" },
      { guid: 4, name: "Empty Flask" },
      { guid: 5, name: "Tunic" },
      { guid: 6, name: "A Note From Ciandra" },
      { guid: 7, name: "Academy Wand" },
    ];
    const first = await sellItemsAtVendor(ctx, 2056994849, "Shopkeeper Renald the Elder", items);
    expect(first.soldGuids).toEqual([1, 5]);
    expect(first.newlyRejected).toEqual([
      "Carnelian",
      "A Note From Ciandra",
      "Academy Wand",
      "Empty Flask",
    ]);
    expect(first.skipped.map((i) => i.guid)).toEqual([2, 6, 7, 3, 4]);
    expect(first.error).toBeNull();
    expect(sentBatches).toEqual([
      [1, 2, 3, 4, 5, 6, 7],
      [1, 3, 4, 5, 6, 7],
      [1, 3, 4, 5, 7],
      [1, 3, 4, 5],
      [1, 5],
    ]);

    // Second pass at the same vendor pre-filters permanent rejections before sending any command,
    // while keeping transient "Item value is not available" item #6 eligible once appraised.
    const doc = loadVendorRejections(ctx.state);
    const filtered = filterKnownVendorRejections(items, doc, "Shopkeeper Renald the Elder");
    expect(filtered.allowed.map((i) => i.guid)).toEqual([1, 5, 6]);
    expect(filtered.skipped.map((i) => i.guid)).toEqual([2, 3, 4, 7]);

    // A different vendor still allows those items independently.
    const otherVendor = filterKnownVendorRejections(items, doc, "Novedion");
    expect(otherVendor.allowed).toHaveLength(7);
    recordVendorRejection(ctx.state, "Novedion", "Empty Flask");
    expect(
      filterKnownVendorRejections(items, loadVendorRejections(ctx.state), "Novedion").skipped.map(
        (i) => i.guid,
      ),
    ).toEqual([3, 4]);
  });

  it("parses item names containing colons, guards unscoped world state, and surfaces timeout errors", async () => {
    expect(
      parseVendorSellRejection(
        "Scroll: Aura of Hermetic Link: This vendor does not buy that item type.",
      ),
    ).toBe("Scroll: Aura of Hermetic Link");

    const unscopedState = {
      hasScope: () => false,
      get: () => {
        throw new Error("should not read unscoped world state");
      },
      set: () => {
        throw new Error("should not write unscoped world state");
      },
    } as unknown as Parameters<typeof loadVendorRejections>[0];
    expect(loadVendorRejections(unscopedState)).toEqual({ version: 1, byVendor: {} });
    expect(() => recordVendorRejection(unscopedState, "Renald", "Carnelian")).not.toThrow();

    const ctx = makeTaskContext({
      client: {
        command: vi.fn(async () => ({
          accepted: true,
          settled: false,
          timedOut: true,
          outcome: null,
        })),
      },
    });
    const res = await sellItemsAtVendor(ctx, 123, "Renald", [{ guid: 1, name: "Tunic" }]);
    expect(res.soldGuids).toEqual([]);
    expect(res.error).toMatch(/timed out/i);
  });
});
