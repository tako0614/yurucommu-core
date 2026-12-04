export type WaitUntilCarrier = {
  executionCtx?: { waitUntil?: (promise: Promise<unknown>) => void };
};

/** Register an existing promise when the request runtime accepts background work. */
export function tryRegisterWaitUntil(
  carrier: WaitUntilCarrier,
  promise: Promise<unknown>,
): boolean {
  try {
    const ctx = carrier.executionCtx;
    if (ctx && typeof ctx.waitUntil === "function") {
      ctx.waitUntil(promise);
      return true;
    }
  } catch {
    // A runtime may throw when accessing the context or registering work.
  }
  return false;
}
