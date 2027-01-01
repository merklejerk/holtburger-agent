import { vi } from "vitest";
import type { LiveApiSchemas } from "../src/protocol/types.js";
import { LiveApiError } from "../src/sdk/client.js";
import {
  type ClientProfile,
  DEFAULT_NOCLIP_PROFILE,
  DEFAULT_PHYSICAL_PROFILE,
} from "../src/sdk/client-profile.js";
import {
  assertValidNamespace,
  type StateIdentity,
  type StateScope,
  type StateStore,
} from "../src/sdk/state.js";
import type { TaskContext } from "../src/sdk/task-runtime.js";

export type ClientProfilePreset = "h3d" | "tui";

/** Return the canonical `ClientProfile` matching a `"h3d"` or `"tui"` test preset. */
export function profileForPreset(preset: ClientProfilePreset): ClientProfile {
  return preset === "tui" ? DEFAULT_NOCLIP_PROFILE : DEFAULT_PHYSICAL_PROFILE;
}

/**
 * Build a strict preset-aware mock `LiveApiClient` surface.
 * Under `"tui"`, any call to `h3d.hud` endpoints, `/v1/screenshot`, `jump-to`, or
 * `walkable-surfaces` with `checkJumpReachable: true` immediately throws `LiveApiError(400, "unsupported_capability")`.
 */
export function createStrictMockClient(
  preset: ClientProfilePreset,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  const isTui = preset === "tui";
  const unsupported = (capability: string) =>
    Promise.reject(
      new LiveApiError(
        400,
        "unsupported_capability",
        `client does not support capability '${capability}'`,
      ),
    );
  const baseCommand =
    typeof overrides.command === "function"
      ? (overrides.command as (...args: unknown[]) => Promise<unknown>)
      : vi.fn(async () => ({ accepted: true }));
  const basePreview =
    typeof overrides.preview === "function"
      ? (overrides.preview as (...args: unknown[]) => Promise<unknown>)
      : vi.fn(async () => ({ kind: "raycast", results: [] }));

  return {
    getInfo: vi.fn(async () => ({
      apiVersion: "3.1.0",
      client: isTui ? "holtburger-cli" : "holtburger-3d",
      movementPolicy: isTui ? "navigation" : "physical",
      capabilities: isTui
        ? [
            "core.movement",
            "world.spatial",
            "content.macro-terrain",
            "ui.selection",
            "ui.print",
            "movement.noclip",
          ]
        : [
            "core.movement",
            "world.spatial",
            "content.macro-terrain",
            "ui.selection",
            "ui.print",
            "h3d.hud",
            "movement.physical",
          ],
      lifecycle: "in-world",
      lifecycleDetail: { kind: "in-world" },
      worldGeneration: 1,
      worldName: "TestWorld",
      accountName: "test",
      characterGuid: 1,
      characterName: "TestChar",
      automationPaused: false,
      entityCollisionEnabled: !isTui,
      latestEventSeq: 0,
    })),
    getSelf: vi.fn(async () => makeSelfView()),
    getSelfSheet: vi.fn(async () => null),
    getEnchantments: vi.fn(async () => ({ instances: [] })),
    getSpells: vi.fn(async () => []),
    getWorldCells: vi.fn(async () => ({ cells: [] })),
    getCombat: vi.fn(async () => ({ recentAttackers: [] })),
    getEntities: vi.fn(async () => []),
    getEntityDetail: vi.fn(async () => null),
    getEquipment: vi.fn(async () => ({ items: [] })),
    getInventory: vi.fn(async () => ({
      containers: [],
      items: [],
      openWorldContainer: null,
    })),
    getEvents: vi.fn(async () => ({ events: [], nextSeq: 0, droppedBefore: null })),
    getHudBars: vi.fn(async () =>
      isTui ? unsupported("h3d.hud") : { actionBars: [], spellBars: [] },
    ),
    getHudMarkers: vi.fn(async () =>
      isTui ? unsupported("h3d.hud") : { capacity: 128, markers: [] },
    ),
    getScreenshot: vi.fn(async () =>
      isTui
        ? unsupported("h3d.hud")
        : { bytes: new Uint8Array(), contentType: "image/jpeg", camera: null },
    ),
    hudSetStatus: vi.fn(async () => (isTui ? unsupported("h3d.hud") : { accepted: true })),
    hudToast: vi.fn(async () => (isTui ? unsupported("h3d.hud") : { accepted: true })),
    hudUpsertMarkers: vi.fn(async () => (isTui ? unsupported("h3d.hud") : { accepted: true })),
    hudClearMarkers: vi.fn(async () => (isTui ? unsupported("h3d.hud") : { accepted: true })),
    hudSetWaypoint: vi.fn(async () => (isTui ? unsupported("h3d.hud") : { accepted: true })),
    hudPlayCue: vi.fn(async () => (isTui ? unsupported("h3d.hud") : { accepted: true })),
    ...overrides,
    command: vi.fn(async (...args: unknown[]) => {
      const cmd = args[0] as { kind?: string } | undefined;
      if (isTui && cmd?.kind === "jump-to") {
        return unsupported("movement.physical");
      }
      if (isTui && typeof cmd?.kind === "string" && cmd.kind.startsWith("hud-")) {
        return unsupported("h3d.hud");
      }
      return baseCommand(...args);
    }),
    preview: vi.fn(async (...args: unknown[]) => {
      const req = args[0] as { kind?: string; checkJumpReachable?: boolean } | undefined;
      if (isTui && req?.kind === "jump-to") {
        return unsupported("movement.physical");
      }
      if (isTui && req?.kind === "walkable-surfaces" && req.checkJumpReachable === true) {
        return unsupported("movement.physical");
      }
      return basePreview(...args);
    }),
  };
}

export const IDENTITY_ROT = { w: 1, x: 0, y: 0, z: 0 } as const;

export function makeWorldPos(
  landblockId: number,
  x: number,
  y = 0,
  z = 0,
): LiveApiSchemas["WorldPosition"] {
  return { landblockId, coords: { x, y, z }, rotation: IDENTITY_ROT };
}

export function makeEntityFacts(
  overrides: Partial<NonNullable<LiveApiSchemas["EntitySummary"]["facts"]>> = {},
): NonNullable<LiveApiSchemas["EntitySummary"]["facts"]> {
  return {
    useCapability: "direct",
    isLocked: null,
    isOpen: null,
    blocksMovement: false,
    lockTool: null,
    ownedByPlayer: false,
    reportsCollisions: false,
    canPickUp: false,
    worldContainerContent: false,
    canReceiveGive: false,
    canTrade: false,
    canOfferTrade: false,
    isHostile: false,
    isCorpse: false,
    corpseOpen: false,
    itemCapacity: null,
    packCapacity: null,
    summonOwner: null,
    ...overrides,
  };
}

export function makeEntity(
  overrides: Partial<LiveApiSchemas["EntitySummary"]> & { guid: number },
): LiveApiSchemas["EntitySummary"] {
  return {
    name: `Entity ${overrides.guid}`,
    category: "monster",
    distanceToSelf: 10,
    isHostile: true,
    isTargetingSelf: false,
    isDead: false,
    isRare: false,
    isVendor: false,
    container: null,
    wielder: null,
    position: makeWorldPos(0x01f50101, 0, 0, 0),
    ...overrides,
  };
}

export function makeInventoryItem(
  overrides: Partial<LiveApiSchemas["InventoryItemView"]> & { guid: number; name: string },
): LiveApiSchemas["InventoryItemView"] {
  const category = overrides.category ?? "consumable";
  const defaultSlotKind: LiveApiSchemas["InventorySlotKind"] =
    category === "container" ? "container" : "item";
  return {
    container: 100,
    slotKind: defaultSlotKind,
    category,
    isRare: false,
    useCapability: "direct",
    ...overrides,
  };
}

export function makeContainer(
  overrides: Partial<LiveApiSchemas["ContainerView"]> & { guid: number },
): LiveApiSchemas["ContainerView"] {
  const items = overrides.items ?? [];
  const pendingItemCount = overrides.pendingItemCount ?? 0;
  const usedItemSlots =
    overrides.usedItemSlots ??
    items.filter((i) => i.slotKind === "item" || i.slotKind === "pending").length +
      pendingItemCount;
  const usedPackSlots =
    overrides.usedPackSlots ??
    items.filter((i) => i.slotKind === "container" || i.slotKind === "foci").length;
  return {
    name: "Pack",
    itemCapacity: 24,
    packCapacity: null,
    usedItemSlots,
    usedPackSlots,
    items,
    pendingItemCount,
    ...overrides,
  };
}

export function makeSpellDef(
  overrides: Partial<LiveApiSchemas["SpellDefinitionView"]> & { id: number; name: string },
): LiveApiSchemas["SpellDefinitionView"] {
  return {
    school: "Life Magic",
    category: overrides.id,
    power: 300,
    baseMana: 30,
    baseRangeConstant: 0,
    baseRangeMod: 0,
    bitfield: 0,
    castingRoute: "self-target",
    components: [],
    description: "",
    duration: null,
    iconId: 0,
    isBeneficial: true,
    ...overrides,
  };
}

export function makeSelfView(
  overrides: Partial<LiveApiSchemas["SelfView"]> = {},
): LiveApiSchemas["SelfView"] {
  return {
    guid: 1,
    position: makeWorldPos(0x01f50111, 10, 0, 0),
    outdoorCoords: null,
    combatMode: "peace",
    health: 300,
    healthMax: 300,
    stamina: 300,
    staminaMax: 300,
    mana: 300,
    manaMax: 300,
    busy: false,
    ...overrides,
  } as unknown as LiveApiSchemas["SelfView"];
}

export function createMemoryStateStore(identity: StateIdentity = {}): StateStore {
  const resolvedIdentity: StateIdentity = {
    worldName: identity.worldName === undefined ? "TestWorld" : identity.worldName,
    characterName: identity.characterName === undefined ? "TestChar" : identity.characterName,
    characterGuid: identity.characterGuid === undefined ? 0x50000001 : identity.characterGuid,
  };
  const buckets = new Map<StateScope, Map<string, unknown>>([
    ["global", new Map()],
    ["world", new Map()],
    ["character", new Map()],
  ]);
  const getBucket = (scope: StateScope): Map<string, unknown> => {
    const bucket = buckets.get(scope);
    if (!bucket) throw new Error(`Unknown scope ${scope}`);
    return bucket;
  };
  const hasScope = (scope: StateScope): boolean => {
    if (scope === "global") return true;
    const hasWorld = Boolean(resolvedIdentity.worldName?.trim());
    if (scope === "world") return hasWorld;
    return (
      hasWorld &&
      (Boolean(resolvedIdentity.characterName?.trim()) ||
        (resolvedIdentity.characterGuid !== undefined && resolvedIdentity.characterGuid !== null))
    );
  };
  return {
    rootDir: "/memory",
    identity: resolvedIdentity,
    hasScope,
    resolvePath: (scope, ns) => `/memory/${scope}/${assertValidNamespace(ns)}.json`,
    get: <T = unknown>(scope: StateScope, ns: string): T | null => {
      const key = assertValidNamespace(ns);
      const bucket = getBucket(scope);
      return bucket.has(key) ? (structuredClone(bucket.get(key)) as T) : null;
    },
    set: <T>(scope: StateScope, ns: string, value: T): void => {
      const key = assertValidNamespace(ns);
      getBucket(scope).set(key, structuredClone(value));
    },
    update: <T>(scope: StateScope, ns: string, updater: (current: T | null) => T): T => {
      const key = assertValidNamespace(ns);
      const bucket = getBucket(scope);
      const cur = bucket.has(key) ? (structuredClone(bucket.get(key)) as T) : null;
      const next = updater(cur);
      bucket.set(key, structuredClone(next));
      return next;
    },
    delete: (scope: StateScope, ns: string): boolean => {
      return getBucket(scope).delete(assertValidNamespace(ns));
    },
    list: (scope: StateScope): string[] => Array.from(getBucket(scope).keys()).sort(),
  };
}

export function makeTaskContext(options?: {
  signal?: AbortSignal;
  client?: Record<string, unknown>;
  profile?: ClientProfile;
  preset?: ClientProfilePreset;
  state?: StateStore;
  escalate?: ReturnType<typeof vi.fn>;
  setProgress?: ReturnType<typeof vi.fn>;
}): TaskContext & {
  escalate: ReturnType<typeof vi.fn>;
  hud: TaskContext["hud"] & { setProgress: ReturnType<typeof vi.fn> };
} {
  const escalate = options?.escalate ?? vi.fn();
  const setProgress = options?.setProgress ?? vi.fn();
  const state = options?.state ?? createMemoryStateStore();
  const profile =
    options?.profile ??
    (options?.preset ? profileForPreset(options.preset) : DEFAULT_PHYSICAL_PROFILE);
  const client = options?.preset
    ? createStrictMockClient(options.preset, options.client)
    : {
        getSelf: vi.fn(async () => makeSelfView()),
        getCombat: vi.fn(async () => ({ recentAttackers: [] })),
        getEntities: vi.fn(async () => []),
        getEquipment: vi.fn(async () => ({ items: [] })),
        getInventory: vi.fn(async () => ({
          containers: [],
          items: [],
          openWorldContainer: null,
        })),
        getEvents: vi.fn(async () => ({ events: [], nextSeq: 0, droppedBefore: null })),
        command: vi.fn(async () => ({ accepted: true })),
        ...options?.client,
      };
  return {
    name: "test",
    profile,
    signal: options?.signal ?? new AbortController().signal,
    state,
    escalate,
    hud: {
      setProgress,
      toast: vi.fn(async () => {}),
      markers: vi.fn(async () => {}),
      clearMarkers: vi.fn(async () => {}),
    },
    sayLocal: vi.fn(async () => {}),
    sayFellowship: vi.fn(async () => {}),
    client,
    checkpoint: async () => ({ resumedFromPause: false }),
    sleep: async () => {},
  } as unknown as TaskContext & {
    escalate: ReturnType<typeof vi.fn>;
    hud: TaskContext["hud"] & { setProgress: ReturnType<typeof vi.fn> };
  };
}
