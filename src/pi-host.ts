// Gives the package pi's own pi-ai. The one file of `src/` that imports it at
// runtime: Pi Roam's build, which refuses that import, never reaches it.

import {
  createAssistantMessageEventStream,
  getCurrentSystemPrompt,
  getCurrentTools,
} from '@earendil-works/pi-ai';

import { usePiAi } from './pi-ai.ts';

usePiAi({
  createAssistantMessageEventStream,
  getCurrentSystemPrompt,
  getCurrentTools,
});
