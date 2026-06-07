import { createGateway } from "../gateway/server.js";
import { Router } from "../router/router.js";
import { buildRegistry } from "./registry.js";
import { makeDashboardRoutes } from "../dashboard/routes.js";
import { loadConfig, type Config } from "../config/config.js";

/**
 * Compose the running server: build adapters from config, wire the router and
 * dashboard, and start listening. Returns handles for the CLI.
 */

export interface StartedServer {
  endpoint: string;
  port: number;
  config: Config;
  close(): Promise<void>;
}

export async function startServer(config: Config = loadConfig()): Promise<StartedServer> {
  const { adapters, unimplemented } = buildRegistry(config);
  const router = new Router({
    adapters,
    providerOrder: config.providerOrder,
    ...(config.modelAliases ? { modelAliases: config.modelAliases } : {}),
  });

  // The dashboard needs the bound endpoint, which we only know after listen()
  // (port 0 -> ephemeral). Share it via a mutable holder the route closure
  // reads at request time.
  const endpointRef = { value: `http://${config.bindAddress}:${config.port}` };
  const dashboard = makeDashboardRoutes({
    config,
    adapters,
    unimplemented,
    endpointRef,
    onCredentialChange: (providerId) => router.invalidateCatalog(providerId),
  });

  const gateway = createGateway({
    router,
    extraRoutes: dashboard,
  });

  const port = await gateway.listen(config.port, config.bindAddress);
  endpointRef.value = `http://${config.bindAddress}:${port}`;

  return {
    endpoint: endpointRef.value,
    port,
    config,
    close: () => gateway.close(),
  };
}
