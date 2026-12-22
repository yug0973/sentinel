/**
 * Runs a StreamConsumer: reads new messages while there is capacity, runs the
 * reaper on an interval, and drains in-flight work on shutdown.
 *
 * The handler decides each message's fate:
 *   "ack"                  work is durably committed → XACK
 *   { deadLetter: reason } the message can never succeed → DLQ
 *   throws                 transient failure → left pending; the reaper
 *                          retries it after the visibility timeout
 */
import type { Delivery, StreamConsumer } from "./stream.js";

export type HandlerResult = "ack" | { readonly deadLetter: string };

export type MessageHandler<T> = (delivery: Delivery<T>) => Promise<HandlerResult>;

export interface ConsumerLoopEvents {
  /** The handler threw; the message stays pending for redelivery. */
  readonly onHandlerError?: (error: unknown, id: string) => void;
  /** Redis or the loop itself failed; the loop backs off and continues. */
  readonly onLoopError?: (error: unknown, phase: "read" | "reap") => void;
  readonly onReaped?: (count: number) => void;
}

export interface ConsumerLoopOptions<T> extends ConsumerLoopEvents {
  readonly consumer: StreamConsumer<T>;
  readonly handler: MessageHandler<T>;
  /** Messages processed at once by this process. */
  readonly concurrency: number;
  /** §3.7: every 30 s. */
  readonly reapIntervalMs?: number;
  /** Pause after a Redis error before trying again. */
  readonly errorBackoffMs?: number;
}

export interface ConsumerLoop {
  /** Resolves once the loop has stopped reading and every in-flight handler has settled. */
  stop(): Promise<void>;
  /** Number of messages currently being handled. */
  inFlight(): number;
  /** Runs one reaper pass now (also used by tests). */
  reapNow(): Promise<number>;
}

function delay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    }
    signal.addEventListener("abort", done, { once: true });
  });
}

export function startConsumerLoop<T>(options: ConsumerLoopOptions<T>): ConsumerLoop {
  const { consumer, handler, concurrency } = options;
  if (!Number.isInteger(concurrency) || concurrency < 1) {
    throw new RangeError("concurrency must be a positive integer");
  }
  const reapIntervalMs = options.reapIntervalMs ?? 30_000;
  const errorBackoffMs = options.errorBackoffMs ?? 1_000;
  const controller = new AbortController();
  /** A call, not a property read: the flag changes across awaits. */
  const stopped = (): boolean => controller.signal.aborted;
  const active = new Set<Promise<void>>();
  let wakeReader: (() => void) | null = null;

  async function settle(delivery: Delivery<T>): Promise<void> {
    let result: HandlerResult;
    try {
      result = await handler(delivery);
    } catch (error) {
      options.onHandlerError?.(error, delivery.id);
      return;
    }
    try {
      if (result === "ack") await consumer.ack(delivery.id);
      else {
        await consumer.deadLetter(
          delivery.id,
          JSON.stringify(delivery.payload),
          result.deadLetter,
          1,
        );
      }
    } catch (error) {
      // Committed but not acknowledged: redelivered later, absorbed by idempotency.
      options.onHandlerError?.(error, delivery.id);
    }
  }

  function dispatch(deliveries: readonly Delivery<T>[]): void {
    for (const delivery of deliveries) {
      const task = settle(delivery).finally(() => {
        active.delete(task);
        wakeReader?.();
      });
      active.add(task);
    }
  }

  function waitForCapacity(): Promise<void> {
    if (active.size < concurrency || controller.signal.aborted) return Promise.resolve();
    return new Promise((resolve) => {
      wakeReader = () => {
        if (active.size < concurrency || controller.signal.aborted) {
          wakeReader = null;
          resolve();
        }
      };
      controller.signal.addEventListener("abort", () => wakeReader?.(), { once: true });
    });
  }

  async function reapOnce(): Promise<number> {
    const reclaimed = await consumer.reap();
    dispatch(reclaimed);
    options.onReaped?.(reclaimed.length);
    return reclaimed.length;
  }

  const reader = (async () => {
    while (!stopped()) {
      await waitForCapacity();
      if (stopped()) break;
      try {
        dispatch(await consumer.read(concurrency - active.size));
      } catch (error) {
        if (stopped()) break;
        options.onLoopError?.(error, "read");
        await delay(errorBackoffMs, controller.signal);
      }
    }
  })();

  const reaper = (async () => {
    while (!stopped()) {
      await delay(reapIntervalMs, controller.signal);
      if (stopped()) break;
      try {
        await reapOnce();
      } catch (error) {
        options.onLoopError?.(error, "reap");
      }
    }
  })();

  return {
    async stop() {
      controller.abort();
      // Unblocks a pending XREADGROUP BLOCK immediately.
      consumer.close();
      await Promise.all([reader, reaper]);
      await Promise.allSettled([...active]);
    },
    inFlight: () => active.size,
    reapNow: reapOnce,
  };
}
