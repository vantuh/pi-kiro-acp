// The pi-ai functions this package calls, given by the host it runs in: pi and
// Pi Roam each have their own pi-ai, and neither lets a package bring a copy in
// a way the other accepts. Types come from `@earendil-works/pi-ai` directly.

import type * as PiAi from '@earendil-works/pi-ai';

type HostPiAi = Pick<
  typeof PiAi,
  | 'createAssistantMessageEventStream'
  | 'getCurrentSystemPrompt'
  | 'getCurrentTools'
>;

let host: HostPiAi | undefined;

/** Sets the host's pi-ai; every entry point calls it as it loads. */
export function usePiAi(piAi: HostPiAi): void {
  host = piAi;
}

function piAi(): HostPiAi {
  if (!host) throw new Error('pi-kiro-acp: no host called usePiAi()');
  return host;
}

export const createAssistantMessageEventStream: HostPiAi['createAssistantMessageEventStream'] =
  (...args) => piAi().createAssistantMessageEventStream(...args);

export const getCurrentSystemPrompt: HostPiAi['getCurrentSystemPrompt'] = (
  ...args
) => piAi().getCurrentSystemPrompt(...args);

export const getCurrentTools: HostPiAi['getCurrentTools'] = (...args) =>
  piAi().getCurrentTools(...args);
