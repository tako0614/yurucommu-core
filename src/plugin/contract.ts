import type { Hono } from "hono";
import type { Env, Variables } from "../backend/types.ts";

export type YurucommuApp = Hono<{ Bindings: Env; Variables: Variables }>;

export const YURUCOMMU_BACKEND_PLUGIN_API_VERSION = 1 as const;

export interface BackendPluginContextV1 {
  app: YurucommuApp;
}

export interface YurucommuBackendPluginV1 {
  apiVersion: typeof YURUCOMMU_BACKEND_PLUGIN_API_VERSION;
  name: string;
  setup?: (ctx: BackendPluginContextV1) => void;
  beforeRoutes?: (ctx: BackendPluginContextV1) => void;
  afterRoutes?: (ctx: BackendPluginContextV1) => void;
}

export interface YurucommuBackendDiscoveryClientV1 {
  id: string;
  name: string;
  defaultEntry: string;
}

export interface YurucommuBackendDiscoveryOptionsV1 {
  product?: string;
  name?: string;
  serverId?: string;
  serverName?: string;
  clients?: YurucommuBackendDiscoveryClientV1[];
  capabilities?: string[];
}

export interface CreateYurucommuBackendAppOptionsV1 {
  /** Atomically fence new live instance-owner claims. Default: false. */
  singleOwner?: boolean;
  plugins?: YurucommuBackendPluginV1[];
  discovery?: YurucommuBackendDiscoveryOptionsV1;
  /**
   * Browser capture capabilities required by this product shell. Both default
   * to denied; a product must opt in to each capability it actually uses.
   */
  browserMedia?: {
    camera?: boolean;
    microphone?: boolean;
  };
}
