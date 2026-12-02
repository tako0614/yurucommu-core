// Compile-only witness for public bindings and Worker adapter return types.
import type {
  D1Database,
  DurableObjectNamespace,
  Fetcher,
  KVNamespace,
  Queue,
  R2Bucket,
} from "@cloudflare/workers-types";
import type { CloudflareWorkerBindings as RootBindings } from "@takosjp/yurucommu-core";
import type {
  default as core,
  CloudflareWorkerBindings as ServerBindings,
  Database,
  DeliveryDlqMessageV1,
  DeliveryQueueMessageV1,
  EdgeKvBinding,
  EdgeObjectsBinding,
  EdgeQueueBinding,
  EdgeSqlBinding,
  Env,
  EnvVars,
  IKeyValueStore,
  IQueueProducer,
  ObjectStore,
  PortableWorkerBindings,
  getDb,
  wrapCloudflareBindings,
  wrapPortableBindings,
  wrapRuntimeBindings,
} from "@takosjp/yurucommu-core/server";

type Require<T extends true> = T;
type Equal<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2
    ? true
    : false;
type Equivalent<A, B> = [A] extends [B]
  ? [B] extends [A]
    ? true
    : false
  : false;
type LegacyPortableAssets = { fetch(request: Request): Promise<Response> };

interface LegacyNative {
  DB: D1Database;
  KV: KVNamespace;
  MEDIA?: R2Bucket;
  ASSETS?: Fetcher;
  DELIVERY_QUEUE?: Queue<unknown>;
  DELIVERY_DLQ?: Queue<unknown>;
}
interface LegacyPortable {
  DB: EdgeSqlBinding;
  KV: EdgeKvBinding;
  MEDIA?: EdgeObjectsBinding;
  ASSETS?: LegacyPortableAssets;
  DELIVERY_QUEUE?: EdgeQueueBinding;
  DELIVERY_DLQ?: EdgeQueueBinding;
}
type LegacyPassthrough = EnvVars & {
  ASSETS?: Fetcher;
  CALL_SIGNALING?: DurableObjectNamespace;
  REALTIME_STREAM?: DurableObjectNamespace;
};
type LegacyTypedWorker = LegacyPassthrough &
  (
    | (Omit<LegacyNative, "ASSETS" | "DELIVERY_QUEUE" | "DELIVERY_DLQ"> & {
        DELIVERY_QUEUE?: Queue<DeliveryQueueMessageV1>;
        DELIVERY_DLQ?: Queue<DeliveryDlqMessageV1>;
      })
    | LegacyPortable
  );

type WorkerBindings = Parameters<typeof core.fetch>[1];
type NativeWorkerBindings = Extract<WorkerBindings, { DB: D1Database }>;
type QueueMessage = Parameters<
  NonNullable<NativeWorkerBindings["DELIVERY_QUEUE"]>["send"]
>[0];
type DlqMessage = Parameters<
  NonNullable<NativeWorkerBindings["DELIVERY_DLQ"]>["send"]
>[0];

type ProductVariables = { PRODUCT_NAME: "preserved"; CUSTOM?: 47 };
type NativeInput = LegacyNative & ProductVariables;
type PortableInput = LegacyPortable & ProductVariables;
type CloudflareResult = ReturnType<typeof wrapCloudflareBindings<NativeInput>>;
type PortableResult = ReturnType<typeof wrapPortableBindings<PortableInput>>;
type NativeLaneResult = ReturnType<typeof wrapRuntimeBindings<NativeInput>>;
type PortableLaneResult = ReturnType<typeof wrapRuntimeBindings<PortableInput>>;

type RuntimePorts<Db> = {
  DB_INSTANCE: Db;
  MEDIA?: ObjectStore;
  KV: IKeyValueStore;
  ASSETS?: LegacyPortableAssets;
  DELIVERY_QUEUE?: IQueueProducer<unknown>;
  DELIVERY_DLQ?: IQueueProducer<unknown>;
  PRODUCT_NAME: "preserved";
  CUSTOM?: 47;
};

export type Contracts = [
  Require<Equivalent<RootBindings, LegacyNative>>,
  Require<Equivalent<ServerBindings, LegacyNative>>,
  Require<Equal<keyof RootBindings, keyof LegacyNative>>,
  Require<Equal<keyof ServerBindings, keyof LegacyNative>>,
  Require<Equivalent<PortableWorkerBindings, LegacyPortable>>,
  Require<Equal<keyof PortableWorkerBindings, keyof LegacyPortable>>,
  Require<Equivalent<WorkerBindings, LegacyTypedWorker>>,
  Require<Equal<QueueMessage, DeliveryQueueMessageV1>>,
  Require<Equal<DlqMessage, DeliveryDlqMessageV1>>,
  Require<Equal<Parameters<typeof core.queue>[1], WorkerBindings>>,
  Require<Equal<Parameters<typeof core.scheduled>[1], WorkerBindings | Env>>,
  Require<Equal<CloudflareResult["DB_INSTANCE"], ReturnType<typeof getDb>>>,
  Require<Equal<NativeLaneResult["DB_INSTANCE"], Database>>,
  Require<Equal<PortableLaneResult["DB_INSTANCE"], Database>>,
  Require<Equivalent<CloudflareResult, RuntimePorts<ReturnType<typeof getDb>>>>,
  Require<Equivalent<PortableResult, RuntimePorts<Database>>>,
  Require<Equivalent<NativeLaneResult, RuntimePorts<Database>>>,
  Require<Equivalent<PortableLaneResult, RuntimePorts<Database>>>,
  Require<Equal<keyof CloudflareResult, keyof RuntimePorts<Database>>>,
  Require<Equal<keyof NativeLaneResult, keyof RuntimePorts<Database>>>,
];
