// The Kiro model provider kind, shared by every facet: a person makes one where its models should reach (Global for
// every session), with nothing to hand over: `kiro-cli` keeps its own sign-in on this machine.

import { editor, obj } from '@earendil-works/pi-roam/v1';
import {
  ModelProvider,
  type ProviderTypeId,
} from '@earendil-works/pi-roam/v1/providers';

import { kiroPlugin } from './plugin.ts';

/** Kiro's models through the local `kiro-cli` (a model provider). */
export const KiroModels = kiroPlugin.thing('models', {
  implements: ModelProvider,
  version: 1,
  make: { atLeast: editor, for: 'people' },
  ticks: {},
  input: obj({}),
});

/** pi-ai's provider id of its models: `@vantuh/pi-kiro-acp`'s own. */
export const KIRO_PROVIDER = 'kiro-acp' as ProviderTypeId;

/** The provider's name as people know it. */
export const KIRO_NAME = 'Kiro';
