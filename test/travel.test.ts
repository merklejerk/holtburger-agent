import { describe, expect, it, vi } from "vitest";
import { resolveTravelEntityTarget } from "../src/tasks/travel.js";
import { makeEntity, makeTaskContext } from "./helpers.js";

describe("travel resolveTravelEntityTarget", () => {
  it("resolves numeric GUIDs directly via getEntityDetail without crowded-town truncation", async () => {
    const chest = makeEntity({ guid: 1880522762, name: "Chest", distanceToSelf: 45 });
    const getEntityDetail = vi.fn(async () => chest);
    const getEntities = vi.fn(async () => []);
    const ctx = makeTaskContext({ client: { getEntityDetail, getEntities } });

    const res = await resolveTravelEntityTarget(ctx, "1880522762");
    expect(res).toEqual({ ok: true, entity: chest });
    expect(getEntityDetail).toHaveBeenCalledWith(1880522762, undefined, ctx.signal);
    expect(getEntities).not.toHaveBeenCalled();
  });

  it("distinguishes contained/equipped GUIDs from out-of-PVS GUIDs", async () => {
    const key = makeEntity({ guid: 0x8133e003, name: "Key from Aleval", container: 12345 });
    const ctxContained = makeTaskContext({
      client: { getEntityDetail: vi.fn(async () => key) },
    });
    const contained = await resolveTravelEntityTarget(ctxContained, "0x8133E003");
    expect(contained.ok).toBe(false);
    if (!contained.ok) {
      expect(contained.reason).toContain("inventory or equipped");
    }

    const ctxMissing = makeTaskContext({
      client: {
        getEntityDetail: vi.fn(async () => {
          throw new Error("404");
        }),
        getEntities: vi.fn(async () => []),
      },
    });
    const missing = await resolveTravelEntityTarget(ctxMissing, "2160836220");
    expect(missing.ok).toBe(false);
    if (!missing.ok) {
      expect(missing.reason).toContain("not currently in PVS");
    }
  });

  it("uses server-side name filtering for string entity queries", async () => {
    const npc = makeEntity({ guid: 0x81001234, name: "Geomancer Asenala", distanceToSelf: 85 });
    const getEntities = vi.fn(async () => [npc]);
    const ctx = makeTaskContext({ client: { getEntities } });

    const res = await resolveTravelEntityTarget(ctx, "Asenala");
    expect(res).toEqual({ ok: true, entity: npc });
    expect(getEntities).toHaveBeenCalledWith(
      { name: "Asenala", limit: 50, worldOnly: true },
      ctx.signal,
    );
  });
});
