// Kiro's model catalog on the server (`KiroCatalog`, one per Pi, every Kiro model provider's): the models the local
// `kiro-cli` lists, discovered by the package's provider (`src/provider.ts`: `refreshModels` starts a `kiro-cli acp` and
// asks a new session for its models) and kept in the plugin's table, so a restart lists them at once, offline too. Until the
// first discovery the package's built-in list stands in (`never` refreshed). A list older than a day is discovered
// again once the object is live; Refresh models discovers now. A failed discovery keeps the list it had.

import {
  type Api,
  arr,
  BACKGROUND_CONTEXT,
  EpochMs,
  type FacetHost,
  type JsonValue,
  json,
  type Model,
  method,
  obj,
  type PiRoamPrincipal,
  PluginError,
  str,
  unknown,
} from '@earendil-works/pi-roam/v1';
import {
  ModelId,
  type ModelInfo,
  ModelsRefreshedAt,
  messages as providersMessages,
} from '@earendil-works/pi-roam/v1/providers';
import {
  createAssistantMessageEventStream,
  getCurrentSystemPrompt,
  getCurrentTools,
  getSupportedThinkingLevels,
} from '@earendil-works/pi-roam/v1/server';
import {
  ModelRows,
  modelRows,
} from '@earendil-works/pi-roam/v1/server/providers';

import { usePiAi } from '../src/pi-ai.ts';
import { createKiroAcpProvider } from '../src/provider.ts';
import { kiroPlugin } from './plugin.ts';

usePiAi({
  createAssistantMessageEventStream,
  getCurrentSystemPrompt,
  getCurrentTools,
});

/** The catalog's one row: the models as pi-ai defines them (plain JSON) and when `kiro-cli` listed them. */
const Catalog = kiroPlugin.table('catalog', {
  version: 1,
  columns: {
    key: str(),
    models: json(arr(unknown()), { version: 1 }),
    at: EpochMs,
  },
  key: ['key'],
});

/** The catalog row's key. */
const ROW = 'kiro-cli';

/** How old a discovered list may get before the object discovers again when it goes live. */
const STALE_MS = 24 * 60 * 60 * 1000;

/**
 * Kiro's models: their summaries (`rows`), when `kiro-cli` last listed them (`refreshedAt`), one of them as pi-ai's
 * definition (`definition`, plain JSON; `null`: not offered), and a discovery now (`refresh`). Server code of this
 * plugin only.
 */
export const KiroCatalog = kiroPlugin.local('catalog', {
  version: 1,
  params: {},
  members: {
    rows: ModelRows,
    refreshedAt: ModelsRefreshedAt,
    definition: method(obj({ model: ModelId }), unknown()),
    refresh: method(obj({})),
  },
});

/** The models offered and when they were listed (`undefined`: the built-in list, never discovered). */
type Listing = {
  readonly models: readonly Model<Api>[];
  readonly at: EpochMs | undefined;
};

/** Serves `KiroCatalog` on `host`. */
export function serveKiroCatalog(host: FacetHost<PiRoamPrincipal>): void {
  host.serve(KiroCatalog, (_params, self) => {
    const table = self.table(Catalog);
    const listing = self.writable<Listing>({
      models: builtInModels(),
      at: undefined,
    });
    let running: Promise<void> | undefined;
    /** One discovery at a time: a second ask waits for the one under way. */
    const discover = () => {
      running ??= (async () => {
        try {
          const models = await discoverModels();
          const at = Date.now() as EpochMs;
          // Discovery runs to its end whether or not its caller still waits.
          await self.tx(async (tx) => {
            tx.put(table, {
              key: ROW,
              models: models as unknown as JsonValue[],
              at,
            });
          }, BACKGROUND_CONTEXT);
          listing.set({ models, at });
        } finally {
          running = undefined;
        }
      })();
      return running;
    };
    self.onLive(async (ctx) => {
      const row = await self.tx(async (tx) => tx.get(table, { key: ROW }), ctx);
      // The row's models are what `discover` wrote: pi-ai's definitions.
      if (row !== undefined)
        listing.set({
          models: row.models as unknown as Model<Api>[],
          at: row.at,
        });
      if (row !== undefined && Date.now() - row.at < STALE_MS) return;
      // A failure keeps the list (built in, or the last one) and is tried again at the next start or Refresh.
      await discover().catch(() => {});
    });
    return {
      rows: modelRows(
        self,
        self.derive([listing], ([now]) => now.models.map(infoOf)),
      ),
      refreshedAt: self.derive([listing], ([now]): ModelsRefreshedAt =>
        now.at === undefined
          ? { kind: 'never' }
          : { kind: 'refreshed', at: now.at },
      ),
      definition: async ({ model }) =>
        (listing.value.models.find(({ id }) => id === model) as unknown as
          | JsonValue
          | undefined) ?? null,
      refresh: async () => {
        try {
          await discover();
        } catch (error) {
          const details =
            error instanceof Error ? error.message : String(error);
          throw new PluginError(
            kiroPlugin.id('refresh-failed'),
            `kiro-acp: discovery failed: ${details}`,
            {
              message: providersMessages.message('refreshFailed'),
              details,
            },
          );
        }
        return null;
      },
    };
  });
}

/** The package's built-in models, as its provider lists them before a discovery. */
function builtInModels(): readonly Model<Api>[] {
  return createKiroAcpProvider().getModels();
}

/** The models the local `kiro-cli` lists now (the built-in list when it lists none); rejects when it can't be asked. */
async function discoverModels(): Promise<readonly Model<Api>[]> {
  const provider = createKiroAcpProvider();
  try {
    await provider.refreshModels!({
      allowNetwork: true,
      force: true,
      signal: AbortSignal.timeout(90_000),
      publish: async ({ update }) => {
        update?.();
        return true;
      },
    });
    // Plain JSON: the table and `definition` keep and send them as is.
    return JSON.parse(JSON.stringify(provider.getModels())) as Model<Api>[];
  } finally {
    await provider.close();
  }
}

/** A model's summary, as a model provider's `models` list shows it. */
function infoOf(model: Model<Api>): ModelInfo {
  return {
    model: model.id as ModelId,
    name: model.name,
    reasoning: model.reasoning,
    thinkingLevels: getSupportedThinkingLevels(model),
    contextWindow: model.contextWindow,
    cost: model.cost,
  };
}
