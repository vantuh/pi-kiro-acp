# Kiro ACP

Pay for Kiro, work in Pi. Kiro's models stand in Pi's model picker beside the others, on your own Kiro account.

Pi stays Pi: it keeps the conversation and the tools, and Kiro gets the session's tools instead of its own.

## What it needs

- **[Kiro CLI](https://kiro.dev/cli/)** on the machine Pi runs on, as `kiro-cli` on its `PATH`.
- **A Kiro account**, signed in there with `kiro-cli login`. There is no key to paste.

Check both first: without them the provider still says it is signed in and lists models, and only a message to one
fails.

## Use

1. **Plugins → Add plugin**, and give it the full path of this repository's checkout (run `npm install` in it first).
   After a `git pull`, run `npm install` again and press **Apply**.
2. In Global's Settings (or a project's): **New here → Model provider → Kiro → Make**.
3. Pick one of its models in a session.

**Refresh models** in the provider's settings asks Kiro for its models again. Pi's thinking level sets Kiro's effort.

## Limits

- **It changes a setting of your Kiro CLI for good:** at the first message, `mcp.noInteractiveTimeout` becomes
  120000 ms, also for Kiro outside Pi. It gives Pi's tools time to start. Kiro's v3 engine doesn't need it.
- **It starts Kiro even if you never add the provider:** as Pi's server starts, when its list of models is missing or
  older than a day. If you don't use Kiro, turn the plugin off.
- Thinking level `off` only drops the effort to Kiro's default, unless you chose Kiro's v3 engine.
- After a day without a message a conversation starts a new Kiro session and sends its history again.
- Kiro doesn't tell Pi about prompt caching, so the cache figure stays empty. The credits you used show in
  [limits](https://github.com/vantuh/pi-roam-plugins/tree/main/limits).
