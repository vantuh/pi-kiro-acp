# Building kiro-acp

What it does for people is in `README.md`.

- **The work is in the package's provider** (`../src/provider.ts`), driven over `kiro-cli acp`. Kiro sees the session's
  own tools over the package's in-process MCP server, never its built-ins. The provider's id is `kiro-acp`.
- **It imports `../src/` by relative path**, so Pi Roam bundles the TypeScript source: no build step, and an Apply
  takes a change to `src/` too. For that the repository's `package.json` lists the plugin in `chord.plugins`.
- **pi-ai is the host's.** Roam's build refuses a runtime import of a package that isn't in `dependencies`, and pi warns
  about `@earendil-works/pi-ai` there. So `src/` takes its few functions from `../src/pi-ai.ts`, and each host sets them
  with `usePiAi`: `worker.ts` and `catalog.ts` from Roam's API, `../src/pi-host.ts` for pi. Another function is added
  in all four; type imports stay direct.
- **Check** with `npm run typecheck` (it covers `roam/`) and `npx pi-roam plugin check .` (Node 26.15.1 or newer).
  Neither builds the plugin: only a Pi loading it does.
- **The catalog** (`catalog.ts`) is one per Pi: the server starts a `kiro-cli acp`, asks a new session for its models and
  stops it. It is an eager object, so this happens at the server's start with or without a provider made, when there is
  no list or it is older than a day. A failed discovery keeps the list it had, or the package's built-in one, without a
  word.
- **The status** is the constant `signedIn` (`server.ts`): `kiro-cli` has its own sign-in.
- **Requests** run on the session's worker: one `kiro-cli acp` per conversation (Durable's provider session id). It
  resumes its Kiro session across worker restarts within 24 hours, while the history and the package's agent config
  match; else the history is replayed. Kiro runs in the session's folder when it is on this machine, else in the home
  folder.
- **Lifetime:** the worker stopping (idle for 5 minutes, archived, a plugin apply) closes the provider, which stops
  every `kiro-cli` it started.
- **The engine** is the package's: v2 unless `~/.pi/agent/kiro-acp.json` or `PI_KIRO_ACP_AGENT_ENGINE` says v3. Only
  v3 has the thinking toggle; only v2 sets `mcp.noInteractiveTimeout`, as a conversation starts its `kiro-cli`.
- **No prompt cache:** Kiro reports none over ACP, so the provider never warms one.
- The package's usage footer, `/kiro-usage` and its context breakdown are pi-coding-agent features, not here.
