// The Kiro model provider on the server: its models are the Pi's one Kiro catalog (`KiroCatalog`), its `authorize`
// gives nothing (kiro-cli keeps its own sign-in on this machine, the worker's requests run it), there is no sign-in to
// redo, and no prompt cache: Kiro reports none over ACP, so a warm-up request would only spend credits.

import {
  constant,
  defineFacet,
  invalid,
  type JsonValue,
} from '@earendil-works/pi-roam/v1';
import type {
  ModelProviderInfo,
  PromptCache,
} from '@earendil-works/pi-roam/v1/providers';
import { thingServer } from '@earendil-works/pi-roam/v1/server';
import { ModelDefinitions } from '@earendil-works/pi-roam/v1/server/providers';

import { KiroCatalog, serveKiroCatalog } from './catalog.ts';
import { KIRO_NAME, KIRO_PROVIDER, KiroModels } from './contract.ts';

/** Its login: always signed in (kiro-cli answers for its own), its models listed. */
const INFO: ModelProviderInfo = {
  providerType: KIRO_PROVIDER,
  providerName: KIRO_NAME,
  method: 'oauth',
  status: 'signedIn',
  catalog: { kind: 'listed' },
};

/** No cache warming: Kiro keeps its own context, and every request costs credits. */
const NO_CACHE: PromptCache = { retention: 'short', warm: false };

export default defineFacet((host, self) => {
  serveKiroCatalog(host);
  thingServer(host, KiroModels, {
    // Device policy may restrict making one: it runs a program on this machine.
    policy: { restrict: {} },
    implement: ({ self: object }) => {
      const catalog = object.get(KiroCatalog, {});
      return {
        info: constant(INFO),
        // Read whole: a model list shows every model of its provider.
        models: object.list('models', catalog.rows).value,
        authorize: async () => ({ auth: {}, source: 'kiro-cli' }),
        signInAgain: async () => {
          throw invalid(
            'args',
            'kiro-acp: Kiro signs in with `kiro-cli login` on this machine',
          );
        },
        // A member is a derive (the reference's member is the other object's).
        modelsRefreshedAt: object.derive([catalog.refreshedAt], ([at]) => at),
        refreshModels: (_args, ctx) => catalog.refresh({}, ctx),
        promptCache: constant(NO_CACHE),
        setPromptCache: async () => NO_CACHE,
      };
    },
  });
  self.contribute(ModelDefinitions, [
    {
      kind: KiroModels.name,
      definition: async (_thing, model, ctx) => {
        const catalog = await ctx.get(KiroCatalog, {});
        // The catalog's definitions are plain JSON (`unknown` in the schema).
        return ((await catalog.definition({ model }, ctx)) ?? undefined) as
          | JsonValue
          | undefined;
      },
    },
  ]);
});
