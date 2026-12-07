// SPDX-License-Identifier: AGPL-3.0-only

// Provider rows and their commands (with base URL checks), the vendor model adapters and the provider test endpoint.
// This folder's part of the `ai` module (see ../contribution.ts); add commands, entities, jobs
// and routes here, not in module.ts.
import type { AiPart } from '../contribution.ts';
import { providerCommands } from './commands.ts';
import { providerEntity } from './entity.ts';
import { providerTestRoutes } from './test-route.ts';

export const providersPart: AiPart = (deps) => ({
  commands: providerCommands(deps),
  entities: [providerEntity],
  routes: providerTestRoutes(deps),
});

export {
  checkBaseUrl,
  parseBaseUrl,
  pinnedAgentCount,
  pinnedFetch,
  systemHostResolver,
  webhookUrlPolicy,
  type BaseUrlCheck,
  type BaseUrlPolicy,
  type BaseUrlRefusal,
  type HostResolver,
} from './base-url.ts';
export {
  PROVIDER_SECRET_KIND,
  resolveProvider,
  toAiProvider,
  type ProviderRow,
} from './repository.ts';
export { MissingKeyError, vendorAdapters, vendorModelAdapter } from './vendors.ts';
