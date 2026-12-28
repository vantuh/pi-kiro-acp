// The Kiro model provider on a session's worker: the package's provider (`src/provider.ts`) makes the requests, one
// `kiro-cli acp` per conversation (Durable's provider session id), with the conversation's tools bridged to Kiro over its
// in-process MCP server. The provider lives as long as this part: the worker stopping (idle, archived, a plugin
// apply) closes it, which stops every `kiro-cli` it started. Kiro runs in the session's folder when that folder is on
// this machine, else in the home folder (the tools run where the session works either way: Kiro only calls them).

import { existsSync } from 'node:fs';
import { homedir } from 'node:os';

import {
  contribute,
  defineFacet,
  type Provider,
} from '@earendil-works/pi-roam/v1';
import {
  createAssistantMessageEventStream,
  getCurrentSystemPrompt,
  getCurrentTools,
} from '@earendil-works/pi-roam/v1/worker';
import {
  SessionSettings,
  thingHarness,
} from '@earendil-works/pi-roam/v1/worker/harness';
import { ModelProviderCode } from '@earendil-works/pi-roam/v1/worker/providers';

import { usePiAi } from '../src/pi-ai.ts';
import {
  createKiroAcpProvider,
  type KiroAcpProvider,
} from '../src/provider.ts';
import { KiroModels } from './contract.ts';
import { kiroPlugin } from './plugin.ts';

usePiAi({
  createAssistantMessageEventStream,
  getCurrentSystemPrompt,
  getCurrentTools,
});

export default defineFacet((host, self) => {
  thingHarness(self, KiroModels);
  contribute(host, kiroPlugin.id('requests'), (part) => {
    const settings = part.registry(SessionSettings);
    const kiro = part.open(
      async () => createKiroAcpProvider(),
      (provider) => provider.close(),
      // Its close waits for each kiro-cli to exit, then kills what is left.
      { closeTimeout: 15_000 },
    );
    /** Where Kiro runs: the session's folder when it is on this machine. */
    const folder = () => {
      const now = settings.value;
      const at = now?.known === true ? now.location?.folder : undefined;
      return at !== undefined && existsSync(at) ? at : homedir();
    };
    part.contribute(ModelProviderCode, [
      { kind: KiroModels.name, load: async () => inFolder(kiro.value, folder) },
    ]);
  });
});

/** `kiro` with each request run in `folder()` (pi-kiro-acp's `cwd` option). */
function inFolder(kiro: KiroAcpProvider, folder: () => string): Provider {
  const at = <O>(options: O | undefined): O =>
    ({ ...options, cwd: folder() }) as O;
  return {
    ...kiro,
    stream: (model, context, options) =>
      kiro.stream(model, context, at(options)),
    streamSimple: (model, context, options) =>
      kiro.streamSimple(model, context, at(options)),
  };
}
