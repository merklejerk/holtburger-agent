import type { LiveApiSchemas } from "../protocol/types.js";

/** Coarse locomotion semantics advertised by the attached Holtburger client. */
export type MovementProfile = "physical" | "noclip";

/**
 * Canonical client capability contract derived ONCE from `GET /v1/info`.
 * Consumers read these flags directly and never sniff client name strings.
 */
export interface ClientProfile {
  /** Raw client identifier from `/v1/info` (e.g. `"holtburger-3d"` or `"holtburger-cli"`). */
  readonly client: string;
  /** True when `h3d.hud` is mounted (3D markers, status panel, toasts, bars, screenshots). */
  readonly hud: boolean;
  /** True when `world.spatial` (`CollisionScene`) is mounted (`raycast`, `path`, `walkable-surfaces`). */
  readonly spatial: boolean;
  /** Physical 3D collision/jumps (`"physical"`) vs. reduced point-containment noclip (`"noclip"`). */
  readonly movement: MovementProfile;
  /** Whether dynamic-entity collision is currently enabled in the client. */
  readonly entityCollisionEnabled: boolean;
  /** True when targeted jumps (`jump-to`, `walkable-surfaces` jump reachability) are supported. */
  readonly canJump: boolean;
  /** True when navigation should use direct `MoveTo` noclip steering instead of NavMesh `preview path`. */
  readonly useDirectNoclipNav: boolean;
}

/** Default physical (`h3d`) profile used when `/v1/info` is unavailable or in physical unit tests. */
export const DEFAULT_PHYSICAL_PROFILE: ClientProfile = {
  client: "holtburger-3d",
  hud: true,
  spatial: true,
  movement: "physical",
  entityCollisionEnabled: true,
  canJump: true,
  useDirectNoclipNav: false,
};

/** Canonical TUI (`holtburger-cli`) noclip profile without `h3d.hud` or physical jumps. */
export const DEFAULT_NOCLIP_PROFILE: ClientProfile = {
  client: "holtburger-cli",
  hud: false,
  spatial: true,
  movement: "noclip",
  entityCollisionEnabled: false,
  canJump: false,
  useDirectNoclipNav: true,
};

export type ClientProfileInfoInput = Pick<
  LiveApiSchemas["ApiInfo"],
  "client" | "capabilities" | "entityCollisionEnabled"
> & {
  movementPolicy?: LiveApiSchemas["ApiInfo"]["movementPolicy"] | null;
};

/**
 * Derive the canonical `ClientProfile` once from `/v1/info`.
 * Prefers explicit `movementPolicy` and `movement.*` capabilities; falls back to client kind
 * ONLY inside this module when attached to an older client binary predating `movementPolicy`.
 */
export function resolveClientProfile(
  info: ClientProfileInfoInput | null | undefined,
): ClientProfile {
  if (!info) {
    return DEFAULT_PHYSICAL_PROFILE;
  }
  const caps = new Set(info.capabilities ?? []);
  const hud = caps.has("h3d.hud");
  const spatial = caps.has("world.spatial");

  let movement: MovementProfile;
  if (info.movementPolicy === "navigation" || caps.has("movement.noclip")) {
    movement = "noclip";
  } else if (info.movementPolicy === "physical" || caps.has("movement.physical")) {
    movement = "physical";
  } else {
    movement = info.client === "holtburger-cli" ? "noclip" : "physical";
  }

  return {
    client: info.client,
    hud,
    spatial,
    movement,
    entityCollisionEnabled: info.entityCollisionEnabled,
    canJump: movement === "physical",
    useDirectNoclipNav: movement === "noclip",
  };
}

/** Build a clear, actionable error when a CLI command requires `h3d.hud` on a TUI client. */
export function formatMissingHudError(action: string, hint?: string): string {
  const suffix = hint ? ` ${hint}` : "";
  return `${action} requires capability "h3d.hud", which is unavailable on this client (TUI).${suffix}`;
}
