# Set up the memory service for the first release

Codex, Claude Code, OpenClaw, and Hermes use the same npm memory service and the same
`~/.sno/settings.json`. Complete this setup once before installing an agent plugin. This manual
example selects Local First. New installations with `sno` default to Agent Native.
This service setup does not need the Sno CLI; installing an agent
plugin does: install `sno` (see the README), then run `sno setup --harness <agent>`.

Install Node.js 22.22.3+, 24.15.0+, or 25.9.0+, then run the commands below. With npm 12 or newer
(check with `npm --version`), npm blocks install scripts by default and the memory service cannot start. Run
`cd "$HOME/.sno" && npm install-scripts approve --all && ONNXRUNTIME_NODE_INSTALL=skip npm rebuild` right after the `npm install` line,
before the settings step.

```bash
ONNXRUNTIME_NODE_INSTALL=skip npm install --prefix "$HOME/.sno" @snoai/memory@2.7.0 @snoai/embedder@1.6.0
node --input-type=module <<'NODE'
import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const root = join(homedir(), '.sno');
const memory = join(root, 'node_modules', '@snoai', 'memory');
const settings = JSON.parse(readFileSync(join(memory, 'settings.default.json'), 'utf8'));
settings.mode = 'local-first';
settings.store = { ...settings.store, path: join(root, 'memory.sqlite'), encryptionKey: randomBytes(32).toString('hex') };
settings.memoryPackage = { path: memory, node: process.execPath };
settings.embedding = { ...settings.embedding, cacheDir: join(root, 'models') };
settings.rem = { ...settings.rem, tick: false };
settings.telemetry = { ...settings.telemetry, observe: { ...settings.telemetry.observe, enabled: false } };
mkdirSync(root, { recursive: true });
writeFileSync(join(root, 'settings.json'), `${JSON.stringify(settings, null, 2)}\n`, { mode: 0o600 });
const embedder = join(root, 'node_modules', '@snoai', 'embedder', 'dist', 'index.mjs');
const { ensureModelDownloaded } = await import(pathToFileURL(embedder).href);
await ensureModelDownloaded({ cacheDir: settings.embedding.cacheDir, dtype: settings.embedding.dtype });
NODE
```

`ONNXRUNTIME_NODE_INSTALL=skip` stops the model runtime from downloading graphics-card libraries. Sno runs its
embedding and ranking models on your CPU and never uses a GPU, so they are not needed.
The embedding model download is part of setup, so the first agent session does not have to wait for it.
The local ranking model (about 206 MB) downloads in the background on the first recall; until it is
ready, recall keeps its own order.
Do not rerun the settings block for an existing store: it replaces the encryption key and the
old memories become unreadable. Keep a private backup of `settings.json` with your memory store.
The memory service starts when a plugin needs it; there is no separate start command.

## Upgrading

Upgrade the memory service and the agent plugin you use to the same version. From 1.0.1 the
memory service rejects requests that do not carry its access token, and a 1.0.0 plugin does not
send one. Run `ONNXRUNTIME_NODE_INSTALL=skip npm install --prefix "$HOME/.sno" @snoai/memory@2.7.0 @snoai/embedder@1.6.0`, then
reinstall your plugin at its latest version (for example `sno setup --harness codex`) and restart
any running agent session. Do not rerun the settings block; your store and key stay as they are.

In every mode, search and recall first retrieve and order memories locally, then the local
`Horizon-Labs/multilingual-reranker-small` model reranks at most 32 candidates on your CPU.
The model downloads about 206 MB in the background on first use. Until it is ready, or if it
fails or exceeds the local wait limit, recall keeps the initial ranking. Reranking never
uses Sno GPU. The default `rerank.mode` is `lightweight`; set it to `none` to disable model
reranking. Existing `cross-encoder` settings are read as `lightweight` without changing
unrelated memory-writing or REM settings.

Self Learning defaults to `host` for `modelCalls.R5` in Agent Native and Local First.
Each night, each agent tool uses its own model to review up to three sessions locally,
write lessons and propose skill reminders. It uploads no sessions to Sno and fetches
no cloud lesson on the first prompt. New installs in either mode send only usage counts
(`metadata-only`). To use Sno's cloud and models, ask your agent to run
`sno onboarding apply --engine rem-enhanced`. REM Enhanced sets consent to `full`
and defaults to `off` for local lesson generation. Existing settings without the
`modelCalls.R5` row use the mode defaults. Supplied values are preserved.
Set `modelCalls.R5["local-first"]` to `off` to disable this call in the example above.
