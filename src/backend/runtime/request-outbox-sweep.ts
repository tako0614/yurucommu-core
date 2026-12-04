import type { YurucommuApp } from "../../plugin/contract.ts";
import type { Logger } from "../lib/logger.ts";
import type { Env } from "../types.ts";
import { runOutboxSweep } from "./outbox-sweep.ts";
import { sweepRealtimeNotifications } from "./realtime-hub.ts";
import { tryRegisterWaitUntil } from "./wait-until.ts";

let lastOutboxRecoverySweep = 0;

type OutboxSweepState = {
  rerun: boolean;
  promise: Promise<void>;
};

const outboxSweeps = new WeakMap<object, OutboxSweepState>();

function requestOutboxSweep(
  env: Env,
  log: Pick<Logger, "error">,
): Promise<void> {
  const key = env.DB_INSTANCE;
  const existing = outboxSweeps.get(key);
  if (existing) {
    // A completed mutation may have created rows after the current scan.
    // Share its lifetime, but request another pass before that lifetime ends.
    existing.rerun = true;
    return existing.promise;
  }

  const state: OutboxSweepState = {
    rerun: false,
    promise: Promise.resolve(),
  };
  outboxSweeps.set(key, state);
  state.promise = (async () => {
    try {
      do {
        state.rerun = false;
        await runOutboxSweep(env, log, sweepRealtimeNotifications);
      } while (state.rerun);
    } finally {
      // Release in the same continuation that decides to stop. A separate
      // Promise.finally would leave a window accepting an unconsumed rerun.
      if (outboxSweeps.get(key) === state) outboxSweeps.delete(key);
    }
  })();
  return state.promise;
}

export function mountRequestOutboxSweep(
  app: YurucommuApp,
  log: Pick<Logger, "error">,
): void {
  app.use("*", async (c, next) => {
    const baseEnv = c.env;
    c.set("db", c.env.DB_INSTANCE);
    await next();

    // Every unread inbox insert is captured by the DB outbox trigger. Flush it
    // after the request instead of wiring every follow/like/story/DM write path
    // separately (which is both leak- and duplicate-prone). Queue binding is
    // optional; when absent this is an immediate no-op and the durable rows stay
    // pending until a correctly configured runtime handles later traffic.
    const method = c.req.method.toUpperCase();
    const now = Date.now();
    const mutating = !["GET", "HEAD", "OPTIONS"].includes(method);
    const acceptedMutation =
      mutating && c.res.status >= 200 && c.res.status < 400;
    const recoveryDue = now - lastOutboxRecoverySweep >= 60_000;
    if (acceptedMutation || recoveryDue) {
      if (recoveryDue) lastOutboxRecoverySweep = now;
      const sweep = requestOutboxSweep(baseEnv, log);
      if (!tryRegisterWaitUntil(c, sweep)) await sweep;
    }
  });
}
