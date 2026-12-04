import {
  managedRuntimeGatewayFailure,
  managedRuntimeQueueBatchSendGatewayRequest,
  managedRuntimeQueueSendGatewayRequest,
  parseManagedRuntimeQueueSendResponse,
  type ManagedRuntimeConnectionMaterialization,
} from "@takosjp/takosumi-contract/managed-runtime-connections";
import {
  ManagedRuntimeGatewayError,
  readBoundedGatewayResponse,
  type ManagedRuntimeGateway,
} from "./managed-gateway.ts";
import type {
  IQueueProducer,
  QueueBatchItem,
  QueueSendOptions,
} from "./queue.ts";

export class ManagedRuntimeQueueProducer<T> implements IQueueProducer<T> {
  constructor(
    private readonly options: {
      readonly materialization: ManagedRuntimeConnectionMaterialization;
      readonly authority: ManagedRuntimeConnectionMaterialization["connections"][number]["authority"];
      readonly gateway: ManagedRuntimeGateway;
      readonly idempotencyKey: () => string;
      readonly maxResponseBytes: number;
    },
  ) {
    if (
      !Number.isSafeInteger(options.maxResponseBytes) ||
      options.maxResponseBytes < 1
    ) {
      throw new TypeError("managed_runtime_response_limit_invalid");
    }
  }

  async send(body: T, options?: QueueSendOptions): Promise<void> {
    const request = managedRuntimeQueueSendGatewayRequest(
      this.options.authority,
      {
        message: { type: "json", body },
        ...(options?.delaySeconds === undefined
          ? {}
          : { delaySeconds: options.delaySeconds }),
      },
      this.options.idempotencyKey(),
    );
    await this.sendRequest(request);
  }

  async sendBatch(
    messages: readonly QueueBatchItem<T>[],
    options?: QueueSendOptions,
  ): Promise<void> {
    const request = managedRuntimeQueueBatchSendGatewayRequest(
      this.options.authority,
      {
        messages: messages.map(({ body, delaySeconds }) => ({
          message: { type: "json" as const, body },
          ...(delaySeconds === undefined ? {} : { delaySeconds }),
        })),
        ...(options?.delaySeconds === undefined
          ? {}
          : { defaultDelaySeconds: options.delaySeconds }),
      },
      this.options.idempotencyKey(),
    );
    await this.sendRequest(request);
  }

  private async sendRequest(request: Request): Promise<void> {
    const response = await readBoundedGatewayResponse(
      await this.options.gateway.fetch(request),
      this.options.maxResponseBytes,
      "managed_runtime_response_too_large",
    );
    const failure = await managedRuntimeGatewayFailure(response.clone());
    if (failure) {
      throw new ManagedRuntimeGatewayError(
        failure.code,
        failure.status,
        failure.retryable,
      );
    }
    parseManagedRuntimeQueueSendResponse(await response.json());
  }
}
