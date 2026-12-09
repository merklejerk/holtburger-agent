import { vi } from "vitest";
import type { LiveApiSchemas } from "../src/protocol/types.js";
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

export function makeTaskContext(options?: {
  signal?: AbortSignal;
  client?: Record<string, unknown>;
  escalate?: ReturnType<typeof vi.fn>;
  setProgress?: ReturnType<typeof vi.fn>;
}): TaskContext & {
  escalate: ReturnType<typeof vi.fn>;
  hud: TaskContext["hud"] & { setProgress: ReturnType<typeof vi.fn> };
} {
  const escalate = options?.escalate ?? vi.fn();
  const setProgress = options?.setProgress ?? vi.fn();
  return {
    name: "test",
    signal: options?.signal ?? new AbortController().signal,
    escalate,
    hud: {
      setProgress,
      toast: vi.fn(),
      markers: vi.fn(async () => {}),
      clearMarkers: vi.fn(async () => {}),
    },
    client: {
      getSelf: vi.fn(async () => makeSelfView()),
      getEntities: vi.fn(async () => []),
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
