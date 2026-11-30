import type {
  D1Database,
  Fetcher,
  KVNamespace,
  MessageBatch,
  Queue,
  R2Bucket,
  ScheduledController,
} from "@cloudflare/workers-types";
import { backendApp } from "./index.ts";
import { handleYurucommuQueueBatch } from "./lib/delivery/queue-consumer.ts";
import type {
  DeliveryDlqMessageV1,
  DeliveryQueueMessageV1,
} from "./lib/delivery/types.ts";
import { runYurucommuRetention } from "./retention.ts";
import type { EdgeQueueBatch } from "./runtime/edge-facades.ts";
import {
  resolveRuntimeLane,
  wrapRuntimeBindings,
  wrapRuntimeMessageBatch,
  type PortableWorkerBindings,
} from "./runtime/lane.ts";
import { withRequiredBackgroundPublicOrigin } from "./runtime/public-origin.ts";
import type { Env, EnvVars } from "./types.ts";

/**
 * Bindings that are not the runtime ports, and so pass through whichever lane
 * wrapper runs. Durable Objects live here: Takoform's Worker Version form has
 * no Durable Object binding, so on the portable lane both are simply unbound
 * and the routes that need them answer 503, exactly as on a Cloudflare
 * deployment that did not declare them.
 */
type PassthroughBindings = EnvVars & {
  ASSETS?: Fetcher;
  // Signaling hub Durable Object namespace (call feature). The lane wrappers
  // spread it through untouched (it is not DB/MEDIA/KV/ASSETS) so app code and
  // the rtc routes read it as c.env.CALL_SIGNALING.
  CALL_SIGNALING?: DurableObjectNamespace;
  // Per-user realtime event stream Durable Object namespace. Same pass-through
  // as CALL_SIGNALING; optional — when unbound the realtime routes answer 503
  // and clients fall back to polling.
  REALTIME_STREAM?: DurableObjectNamespace;
};

/**
 * What this Worker may be handed.
 *
 * Raw Cloudflare bindings, or the portable facades a wrapper host projects.
 * `wrapRuntimeBindings` decides which by reading the deployment's declared
 * `YURUCOMMU_RUNTIME_LANE` and proving it against the bindings that actually
 * arrived; see runtime/lane.ts.
 */
type WorkerBindings = PassthroughBindings &
  (
    | {
        DB: D1Database;
        MEDIA?: R2Bucket;
        KV: KVNamespace;
        DELIVERY_QUEUE?: Queue<DeliveryQueueMessageV1>;
        DELIVERY_DLQ?: Queue<DeliveryDlqMessageV1>;
      }
    | PortableWorkerBindings
  );

function isMaterializedRuntimeEnv(
  bindings: WorkerBindings | Env,
): bindings is Env {
  return "DB_INSTANCE" in bindings && !!bindings.DB_INSTANCE;
}

export default {
  async fetch(
    request: Request,
    bindings: WorkerBindings,
    ctx: ExecutionContext,
  ): Promise<Response> {
    return backendApp.fetch(request, wrapRuntimeBindings(bindings), ctx);
  },

  async queue(
    batch:
      | MessageBatch<DeliveryQueueMessageV1 | DeliveryDlqMessageV1>
      | EdgeQueueBatch,
    bindings: WorkerBindings,
  ): Promise<void> {
    const lane = resolveRuntimeLane(bindings.YURUCOMMU_RUNTIME_LANE);
    // Federation delivery signs and addresses from this instance's own actor
    // ids, and a queue invocation has no request to learn the origin from. When
    // `APP_URL` is unset and no request has pinned one yet, this THROWS: the
    // batch is retried later, after traffic has established the origin, instead
    // of being delivered under `undefined/ap/users/…` to peers that would cache
    // it. See runtime/public-origin.ts.
    return handleYurucommuQueueBatch(
      wrapRuntimeMessageBatch(batch, lane),
      await withRequiredBackgroundPublicOrigin(wrapRuntimeBindings(bindings)),
    );
  },

  async scheduled(
    _controller: ScheduledController,
    bindings: WorkerBindings | Env,
    _ctx: ExecutionContext,
  ): Promise<void> {
    const env = isMaterializedRuntimeEnv(bindings)
      ? bindings
      : wrapRuntimeBindings(bindings);
    await runYurucommuRetention(env);
  },
};
