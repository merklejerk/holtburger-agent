import type { InboxEvent, LocalControlCommand } from "../protocol/types.js";

const MAX_INBOX_HISTORY = 500;

/**
 * Parse instant local control commands typed via `/bot <cmd>`.
 * These are handled immediately by the daemon without waiting for an LLM turn.
 */
export function parseLocalControlCommand(text: string): LocalControlCommand | null {
  const normalized = text.trim().toLowerCase().replace(/\s+/g, " ");
  switch (normalized) {
    case "stop":
    case "cancel":
    case "abort":
      return "stop";
    case "pause":
    case "hold":
      return "pause";
    case "resume":
    case "continue":
    case "unpause":
      return "resume";
    case "mp on":
    case "multiplayer on":
      return "mp-on";
    case "mp off":
    case "multiplayer off":
      return "mp-off";
    default:
      return null;
  }
}

const FELLOWSHIP_BOT_PREFIX = /^\s*bot\s*[,:\s]\s*(.+)$/i;

/**
 * Extract the command text from a fellowship message addressed to the bot (e.g. `"bot, buff me"`).
 * Returns null if the message is not addressed to the bot or has an empty payload.
 */
export function parseFellowshipTrigger(text: string): string | null {
  const match = FELLOWSHIP_BOT_PREFIX.exec(text);
  if (!match) {
    return null;
  }
  const body = match[1]?.trim() ?? "";
  return body.length > 0 ? body : null;
}

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
type NewInboxEvent = DistributiveOmit<InboxEvent, "id" | "ts">;

interface PendingWaiter {
  after: number;
  advanceDefaultCursor: boolean;
  resolve: (result: { events: InboxEvent[]; cursor: number; timedOut: boolean }) => void;
  timer: NodeJS.Timeout | null;
}

/**
 * Monotonic inbox queue with cursor replay and blocking waiters.
 * Ensures zero missed events while the coding agent is busy thinking or editing code.
 */
export class InboxQueue {
  private events: InboxEvent[] = [];
  private nextId = 1;
  private deliveredCursor = 0;
  private waiters = new Set<PendingWaiter>();

  get cursor(): number {
    return this.deliveredCursor;
  }

  get latestId(): number {
    return this.nextId - 1;
  }

  get pendingCount(): number {
    return this.events.filter((e) => e.id > this.deliveredCursor).length;
  }

  get activeWaiterCount(): number {
    return this.waiters.size;
  }

  push(input: NewInboxEvent): InboxEvent {
    const event = {
      ...input,
      id: this.nextId++,
      ts: Date.now(),
    } as InboxEvent;

    this.events.push(event);
    if (this.events.length > MAX_INBOX_HISTORY) {
      this.events.splice(0, this.events.length - MAX_INBOX_HISTORY);
    }

    this.flushWaiters();
    return event;
  }

  /**
   * Wait until at least one event with `id > after` is available (or `timeoutMs` elapses).
   * When `after` is omitted, reads from the daemon's last delivered cursor and advances it on delivery.
   */
  wait(
    options: { after?: number; timeoutMs?: number; signal?: AbortSignal } = {},
  ): Promise<{ events: InboxEvent[]; cursor: number; timedOut: boolean }> {
    const advanceDefaultCursor = options.after === undefined;
    const after = options.after ?? this.deliveredCursor;

    const immediate = this.events.filter((e) => e.id > after);
    if (immediate.length > 0) {
      const lastEvent = immediate[immediate.length - 1];
      const newCursor = lastEvent ? lastEvent.id : after;
      if (advanceDefaultCursor && newCursor > this.deliveredCursor) {
        this.deliveredCursor = newCursor;
      }
      return Promise.resolve({ events: immediate, cursor: newCursor, timedOut: false });
    }

    return new Promise((resolve) => {
      const waiter: PendingWaiter = {
        after,
        advanceDefaultCursor,
        resolve,
        timer: null,
      };

      const finish = (timedOut: boolean) => {
        if (!this.waiters.delete(waiter)) {
          return;
        }
        if (waiter.timer) {
          clearTimeout(waiter.timer);
          waiter.timer = null;
        }
        resolve({ events: [], cursor: after, timedOut });
      };

      if (options.timeoutMs !== undefined && options.timeoutMs > 0) {
        waiter.timer = setTimeout(() => finish(true), options.timeoutMs);
      }

      if (options.signal) {
        if (options.signal.aborted) {
          finish(true);
          return;
        }
        options.signal.addEventListener("abort", () => finish(true), { once: true });
      }

      this.waiters.add(waiter);
    });
  }

  /** Unblock all active wait callers during daemon shutdown. */
  closeAllWaiters(): void {
    for (const waiter of Array.from(this.waiters)) {
      if (waiter.timer) {
        clearTimeout(waiter.timer);
      }
      this.waiters.delete(waiter);
      waiter.resolve({ events: [], cursor: waiter.after, timedOut: true });
    }
  }

  private flushWaiters(): void {
    for (const waiter of Array.from(this.waiters)) {
      const matching = this.events.filter((e) => e.id > waiter.after);
      if (matching.length === 0) {
        continue;
      }
      this.waiters.delete(waiter);
      if (waiter.timer) {
        clearTimeout(waiter.timer);
        waiter.timer = null;
      }
      const lastEvent = matching[matching.length - 1];
      const newCursor = lastEvent ? lastEvent.id : waiter.after;
      if (waiter.advanceDefaultCursor && newCursor > this.deliveredCursor) {
        this.deliveredCursor = newCursor;
      }
      waiter.resolve({ events: matching, cursor: newCursor, timedOut: false });
    }
  }
}
