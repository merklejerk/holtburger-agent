import { describe, expect, it } from "vitest";
import {
  DEFAULT_NOCLIP_PROFILE,
  DEFAULT_PHYSICAL_PROFILE,
  formatMissingHudError,
  resolveClientProfile,
} from "../src/sdk/client-profile.js";

describe("ClientProfile capability resolution", () => {
  it("resolves physical h3d profile from movementPolicy and capabilities", () => {
    const profile = resolveClientProfile({
      client: "holtburger-3d",
      movementPolicy: "physical",
      capabilities: ["core.movement", "world.spatial", "h3d.hud", "movement.physical"],
      entityCollisionEnabled: true,
    });
    expect(profile).toEqual(DEFAULT_PHYSICAL_PROFILE);
  });

  it("resolves noclip TUI profile from movementPolicy without relying on client name", () => {
    const profile = resolveClientProfile({
      client: "custom-headless-bot",
      movementPolicy: "navigation",
      capabilities: ["core.movement", "world.spatial", "movement.noclip"],
      entityCollisionEnabled: false,
    });
    expect(profile).toEqual({
      client: "custom-headless-bot",
      hud: false,
      spatial: true,
      movement: "noclip",
      entityCollisionEnabled: false,
      canJump: false,
      useDirectNoclipNav: true,
    });
  });

  it("never confuses h3d with entityCollisionEnabled=false for noclip", () => {
    const profile = resolveClientProfile({
      client: "holtburger-3d",
      movementPolicy: "physical",
      capabilities: ["core.movement", "world.spatial", "h3d.hud", "movement.physical"],
      entityCollisionEnabled: false,
    });
    expect(profile.movement).toBe("physical");
    expect(profile.canJump).toBe(true);
    expect(profile.useDirectNoclipNav).toBe(false);
  });

  it("handles legacy binaries lacking movementPolicy cleanly inside client-profile.ts", () => {
    expect(
      resolveClientProfile({
        client: "holtburger-cli",
        capabilities: ["core.movement", "world.spatial"],
        entityCollisionEnabled: false,
      }),
    ).toEqual(DEFAULT_NOCLIP_PROFILE);
  });

  it("formats actionable missing-HUD errors", () => {
    const msg = formatMissingHudError(
      "`./bot loadout import-bars`",
      "Use `./bot loadout add-equipped` instead.",
    );
    expect(msg).toContain("h3d.hud");
    expect(msg).toContain("add-equipped");
  });
});
