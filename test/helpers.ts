import { vi } from "vitest";
import type { LiveApiSchemas } from "../src/protocol/types.js";
import {
  assertValidNamespace,
  type StateIdentity,
  type StateScope,
  type StateStore,
} from "../src/sdk/state.js";
import type { TaskContext } from "../src/sdk/task-runtime.js";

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
  return {
    container: 100,
    category: "consumable",
    isRare: false,
    useCapability: "direct",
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
  return {
    name: "test",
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
    client: {
      getSelf: vi.fn(async () => makeSelfView()),
      getCombat: vi.fn(async () => ({ recentAttackers: [] })),
      getEntities: vi.fn(async () => []),
      getEquipment: vi.fn(async () => ({ items: [] })),
      getEvents: vi.fn(async () => ({ events: [], nextSeq: 0, droppedBefore: null })),
      command: vi.fn(async () => ({ accepted: true })),
      ...options?.client,
    },
    checkpoint: async () => ({ resumedFromPause: false }),
    sleep: async () => {},
  } as unknown as TaskContext & {
    escalate: ReturnType<typeof vi.fn>;
    hud: TaskContext["hud"] & { setProgress: ReturnType<typeof vi.fn> };
  };
}
