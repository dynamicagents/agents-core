# AGENTS.md — working in `@dynamicagents/agents-core`

This package is the mandatory floor under every Dynamic Agent. It is
consumed by [`agents-plugins`](https://github.com/dynamicagents/agents-plugins)
(optional, composable capabilities), by the projects
[`create-dynamicagents`](https://github.com/dynamicagents/create-dynamicagents)
scaffolds, and by gates that host their built-in agents on it.

Because this is a **published npm package**, most mistakes are invisible in this
repo and only fail at a consumer's build. The constraints below exist for that
reason.

**Read this with the workspace's `AGENTS.md`.** This file is what is specific to
core. The rules that span the train live one level up, in
[`dev-agents`](https://github.com/dynamicagents/dev-agents/blob/main/AGENTS.md),
the workspace these repositories are submodules of: where a change goes, how a
release reaches npm, how a pull request and an issue are handled, and the house
rules for prose and comments. Consult it as the general reference rather than
assuming this file is all of it, because a session started inside this repository
may never be shown it: each submodule is its own repository root.

---

## The zero-trust constraints — non-negotiable

These arrived byte-identical from two independently-evolved predecessor agents.
They are the reason this package exists.

1. **Never weaken `src/a2a/verify.ts`.** The four checks — `jku` present → origin
   allowlist → `iss` origin equals `jku` origin → `jwtVerify` pinned to EdDSA —
   are the whole contract. Do not make any of them optional, do not reorder the
   allowlist check after the JWKS fetch, and **do not add a local-development
   bypass**; run a local gate instead. `verify.spec.ts` asserts each one
   negatively, including that an unlisted `jku` is rejected before any fetch.

2. **EdDSA (Ed25519) only.** Both the gate JWT and the AgentCard signature.
   Any other algorithm is rejected.

3. **Zero shared secrets, in either direction.** The agent verifies the gate
   against the gate's public JWKS; the gate verifies the agent against the
   agent's, pinned on first registration (Trust-On-First-Use). Nothing symmetric
   ever crosses the boundary. The only two secrets an agent carries are
   `A2A_SIGNING_KEY` (its own private JWK) and `GATE_ORIGINS`.

4. **`GATE_ORIGINS` is the allowlist boundary.** Normalized to exact origins,
   never matched by suffix or pattern. An empty or unparseable value fails loudly
   rather than degrading to an allowlist that rejects everything identically.

5. **The served AgentCard is a fixed point under repeated `fromJSON`.** A
   verifier re-encodes what it fetched before checking the signature, so a
   document that decodes differently the second time fails in production while
   every local round-trip looks fine. `card.spec.ts` pins this.

Generate a keypair with `npm run keys`.

---

## Publishing constraints

**Development lands on `main`, and a release is a PR that bumps the version.** npm is
the released line, not a branch: a merge without a bump ships nothing, so changes
batch on `main` until someone decides to release them, and a bump is a deliberate act
rather than something that rides every merge.

A version bump reaching `main` is what ships it: on the first green Test run for
a commit carrying that version, `.github/workflows/release.yml` calls the train's
release protocol, which publishes it to npm over OIDC and only then cuts the tag.
The bump is the decision to ship, and `prepack` and `prepublishOnly` are the last
gate a tarball passes before it is immutable on the registry. The protocol is
dev-agents' `.github/workflows/npm-release.yml`, and its comments hold the rest.

The release gate reads the **registry**, not the commit log — it asks whether
`name@version` is already published — so a merge of many commits and one bump
publishes once, and a merge with no bump does nothing. That is what makes batching a
release safe.

**A minor is for a break a consumer's build cannot see**, and everything else is a patch,
a break the build names included. The line, and the order the train releases in, are the
`releases` skill's, installed in the workspace. Core's own minors are a
`PLUGIN_CONTRACT_VERSION` bump, a renamed env var or binding (`GATE_ORIGINS`,
`A2A_SIGNING_KEY`), and a change to what is already persisted: the task and step-job
ledgers, the identity's Definition edits, memory and credential pool, a session's
snapshot of them, the workflow's event types and payloads, the identity's artifact
rows, a cassette's format.

`prepare` runs `build`, which is what lets a consumer depend on this package by git
ref while it is still unreleased: `dist/` is not committed, and npm runs `prepare`
when installing a git dependency. `husky || true` because husky exits non-zero
outside a git checkout, which is exactly the consumer-install case.

The root carries the plugin contract, the env slices, and the dependency-free
helpers a plugin's tools reach for — `withAbort`, `truncateOutput`, `sha256Hex`.
Those are here rather than in the plugins that use them because
`@dynamicagents/agents-plugins` fails any subpath whose module graph reaches a sibling's,
so this package is the only home two plugins can both import from; a helper with
one plugin's worth of use belongs in that plugin. Every other area is its own
subpath export. The rules below follow from that, and every one of them has
already been violated once:

- **Always write `.js` on relative imports.** `moduleResolution: "Bundler"`
  typechecks extensionless specifiers, but `tsc` emits them verbatim and Node ESM
  then throws `ERR_MODULE_NOT_FOUND` at the consumer.

- **Never mix realms in one module graph.** `@dynamicagents/agents-core/testing` is the
  workerd half (may reach `cloudflare:test`); `@dynamicagents/agents-core/testing/node` and
  `/testing/vcr-global-setup` are the Node half (may reach `node:fs`).
  `src/testing/vcr-shared.ts` is the only module both may load, and it must stay
  dependency-free. **No runtime subpath may reach any of them.**

  Specs follow the same split: `*.spec.ts` runs inside workerd, `*.node.spec.ts`
  runs in Node. `vitest.config.ts` is two projects for that reason.

- **Never name a consumer's ambient `Env`.** Core declares its own env slices in
  `src/env.ts` and takes bindings as parameters. The one exception is the
  namespaced `Cloudflare.Env`, which is a declaration-merging seam the Agents SDK
  itself constrains its base class to — see the note in `tsconfig.json`.

- **Never import a package this one does not declare.** npm hoists a transitive
  dependency into a flat `node_modules`, so an undeclared import resolves here
  and nowhere stricter — pnpm and Yarn PnP both refuse it, and so does npm the
  moment the intermediate package restructures. Two imports once reached a
  published subpath this way: `@ai-sdk/provider` into `/testing` (through `ai`'s
  copy) and `@typescript-eslint/utils` into `/eslint` (through
  `typescript-eslint`). Both were fixed, and between them they show the two
  remedies available. Prefer the re-export from a package already declared —
  `/testing` takes the mock model from `ai/test` rather than `@ai-sdk/provider`
  — and where the import is genuinely needed, declare it as an **optional
  peer**, as `/eslint` does. `verify:exports` fails on this.

Adding an export subpath means adding it to `package.json`'s `exports` **and**
confirming it emits: a subpath that resolves to a missing file is invisible until
someone imports it.

**A subpath names a domain a consumer builds with, never a package it is built
on.** Core's `think` harness lives in `/agent`, beside the step agent that drives
it, so a `/think` would name a package rather than a domain, grow into a bucket, and
turn an upstream rename into a breaking one here. What a plugin exports as data,
`SubAgentSpec`, and what it implements, the `Harness` contract, are contract, at the
root, so a plugin never imports the runtime that hosts it. `/mcp` passes that test the way `/a2a` does:
a wire protocol, not a library.

**`/mcp` wraps `@modelcontextprotocol/client` and re-exports none of it.** The
protocol is the SDK's; the subpath adds only what a tool needs on top — a failure
as a value, a connection kept per caller instance, the content-block reader. A
caller gets `McpAnswer` and `McpCall` and never names the SDK, which is what lets
a plugin build on this without declaring a dependency of its own. Widening that
surface makes the SDK every consumer's dependency, so it waits for a caller that
genuinely needs `tools/list` or elicitation. The SDK is a **required peer at an
open floor**: `agents` already requires it non-optionally, so it is never absent,
and an `agents` bump that moves its pin needs nothing here. `src/mcp/client.ts`
holds the rest — in particular why no `authProvider` is configured, and which
headers a caller may not set.

**`/harness` is what a session of any harness keeps its runs on**: the run ledger and
the push of its events, for a session another package hosts on a plain Durable Object,
such as a sandbox. It imports nothing of Think, so that session never loads it, and core's
`think` session runs on the same ledger, so what a run is has one home.

**`/mcp/server` is its own subpath** because it needs `@modelcontextprotocol/server`,
an **optional peer**: only a deployment with a CLI harness imports it, and `/mcp`'s
client, which plugins import, must never pull the server in. It serves core's tools
alone; a tenant's plugin tools reach a CLI when a tenant needs one there. **A call's
scope comes from the caller's routing, never from the request:** the deployment's
container intercept knows which conversation a container runs, and a body can name
any. `src/mcp/server.ts` holds the rest.

---

## Contract changes

`PLUGIN_CONTRACT_VERSION` in `src/contract/plugin.ts` is asserted at DO start, so
a plugin built against a different core fails with a readable message instead of
a structural-type error several frames away.

The contract is **additive-only within a minor**: new capabilities arrive as
optional fields on `AgentPlugin`, in a patch. Removing or re-typing an existing field
bumps `PLUGIN_CONTRACT_VERSION`, and that is a minor: a plugin already on the registry was
compiled against the old contract, so a consumer's build never sees the change, and the
skew surfaces at DO start. Remember that a contract change is a three-repo
publish train (agents-core → agents-plugins → the apps on them), so one repo is always briefly behind.

> **A contract version no plugin has been published against can still change
> without a bump.** The bump exists to stop a _published_ plugin failing with a
> structural-type error several frames from its cause; until one exists, there is
> nothing for it to protect. Check the registry, not `main`, before deciding.

---

## The line core does not cross

**Core owns the task around a harness. The words a tenant speaks in and the numbers
it runs to are the tenant's, and core ships no default for either.**

A harness runs one A2A context's work, against the contract in
`src/contract/harness.ts`. Core ships Think's: Think runs the turn (the loop,
recovery, compaction, agent tools, actions), and a plugin may ship a harness of its
own. Core wraps it in a task, split across these roles, each the only owner of its
state:

| role                                  | where                  | owns                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| ------------------------------------- | ---------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| task host (`TaskHost`)                | `src/task/`            | the A2A task: its guarded ledger (`src/task/tasks.ts`), the push channel, the delivery outbox, the cancel ordering, retention, the end-of-task notice                                                                                                                                                                                                                                                                                                                                                                       |
| task workflow (`TaskWorkflow`)        | `src/workflow/`        | the sequence of a task's steps and the state between them; the job ids and event types both sides derive (`src/workflow/keys.ts`)                                                                                                                                                                                                                                                                                                                                                                                           |
| step agent (`StepAgent`)              | `src/agent/`           | one caller's step jobs: their guarded ledger (`src/agent/step-jobs.ts`), each job's operations, the mapping from a run's events to its jobs' reports, the task a run works for now and the link to its transcript, the host's cancel of a stopped run's tasks; and what every session of the identity shares: the Definition's edits (`src/agent/definition.ts`), memory (`src/agent/memory.ts`), the credential pool (`src/agent/credentials.ts`), the artifacts it wrote and when each expires (`src/agent/artifacts.ts`) |
| harness session (`ThinkSessionAgent`) | `src/agent/session.ts` | one context's runs: the inbox a busy run is steered from, the numbered event log (`src/harness/session-runs.ts`, which another package's harness runs its sessions on) a run's transcript is read from, work that outlives a turn                                                                                                                                                                                                                                                                                           |

Every one of those is an ordering an agent cannot vary and still be correct: a cancel
decided by a probe instead of the guarded write's verdict is a canceled task that
still calls back `completed`.

**Where a change goes.**

- Anything the gate hears, or how a task is accepted, canceled, answered or
  settled → the host.
- How a pipeline's steps start, wait, ask, retry and report → the workflow.
- How a job's input reaches a session, and a run's events become reports → the
  step agent.
- What every harness of an identity shares, the Definition, memory and the
  credential pool, and the tools that edit them (`src/agent/identity-tools.ts`)
  → the step agent, through `HarnessIdentity` (`src/contract/identity.ts`).
  A session reads it once per run (`src/agent/session-snapshot.ts`).
- What an artifact is: one repository on the `ARTIFACTS` binding, its versions,
  its approvals on an append-only `approvals` branch (`src/artifacts/repo.ts`),
  the link that opens it (`src/artifacts/link.ts`) and the page it opens on
  (`src/artifacts/route.ts`) → `src/artifacts/`. Whose it is and when it goes →
  the step agent.
- How a session takes input, steers a run, delegates, stops and reports → the
  harness session.
- A tenant's steps — which agents, in what order, with what roles → the consumer's
  pipeline, never core.

What is genuinely per-agent is explicit and mandatory:

- **The words.** `TaskHost.copy` (the failed and empty messages), the soul (from
  `definitionDefaults()`), every block the model reads. Nothing there has a
  default.

  The text core's own tools carry is core's, not a tenant's. The notice the model
  reads when nobody answered a request before it expired is `expiredRequestText`
  in `src/agent/tools.ts`, which no barrel re-exports and no tenant can replace;
  it sits beside the tool descriptions in that file rather than in
  `TaskHost.copy` because it reports what a core tool did rather than what the
  task has to say. Giving it a seam adds a required member to an interface every
  consumer implements, so it is a decision of its own.

- **What the identity keeps.** `memory` and `auth`, abstract on `StepAgent`: a
  default either way would be a memory, or a pool, an agent never chose.

- **The numbers.** The model, compaction thresholds, an output ceiling. Core sets no
  budget: the gate cancels a task that has not settled within the hour, so a
  ceiling below that is arbitrary, and one above it is never reached.

So when adding to `/task`, `/workflow`, `/agent` or `/subagent`, the test is not
"does an agent vary here" but "**could an agent vary here and still be correct**". A
cancellation ordering cannot. A sentence the model reads always can.

**Build on Think's primitives in a shape Think could absorb.** Where core is ahead of
Think (a run spanning turns, a steer, the A2A edge) it is written on Think's own hooks
(`onSubmissionStatus`, `beforeToolCall`, `runAgentTool`'s `onFinish`, `schedule`,
`queue`) and on agents' `AgentWorkflow`, rather than around them, and named the way
Think names things, so the day Think grows the same feature the port is a deletion.

### Model providers

A provider is a function returning one `LanguageModel` for `getModel()`. `src/model/`
ships two, both over the `AI` binding and both through AI Gateway: `workersAIModel`
for a `@cf/...` Workers AI id, and `catalogModel` for a `"<provider>/<model>"` slug
from the gateway's provider catalog. Both are built with agents' own `createAI`, so
the gateway options, the log fields and the error shapes are one implementation rather
than two. There is no fallback model on either, and `createAI`'s `fallback` list is
deliberately left empty: a transient failure is retried by the AI SDK (`maxRetries`,
which `beforeTurn` can tune) and an interrupted turn is continued by Think's chat
recovery.

**A catalog slug takes one of two transports, and which one costs something.** A slug
that is not OpenAI's goes down the run path, whose streams carry a run id and resume
where a dropped connection left off. An `openai/*` slug is built as OpenAI's own
Responses model and routed provider-native, which is what its reasoning models need in
order to take function tools, and which carries no run id: a stream that dies there
ends its turn and fails its step job, and the work carries on through the workflow's
retry rather than through a continuation. `src/model/catalog.ts` is the home of that
trade, and of why no provider credential leaves the Worker on either path.

Nothing here classifies a disconnect into Think's bounded recovery, and that is the
line below rather than an omission: `classifyChatError` covers context overflow, and
`src/agent/session.ts` says what every other error costs and how a consumer widens it.

Everything deployment-specific stays out: which AI Gateway, which credential, how to
classify an error beyond the context-overflow classifier. Those are the agent's.

---

## Package Bumping

Read the changelog for every **non-patch bump** — any minor or any major. The
reason is not only compatibility: a minor often carries a new API that
simplifies a pattern already written here, and a major sometimes requires one.
A bump that typechecks and passes tests can still leave the better shape on the
table, so the changelog is where the refactor opportunity is found, not the
build.

Two dependencies are exempt:

- **wrangler** — minors go in without a changelog read. Run `npm run types` and
  commit the regenerated `worker-configuration.d.ts`: a wrangler bump moves the
  bundled workerd, so the committed runtime types go stale and `npm run check`
  fails on its `types:check` step until they are refreshed. That is the point —
  new platform types land in front of the typechecker rather than in front of a
  consumer.
- **eslint** — goes in without a deep changelog read.

Verify with `npm run check`, preceded by `npm run types` when wrangler moved.
Run `npm test` as well: `check` catches the type and lint fallout of a bump,
and only the suite catches a behavioural one.

A bump also moves what the peer ranges describe, and a peer range is the one
field in `package.json` that nothing else reads — npm resolves the root's peers
for _consumers_ and never turns them back on the root, so a range and the
devDependency beside it drift apart with a green build the whole way.
`npm run verify:peer-ranges` is in `check` for that. Its `--latest` mode is run
by hand, since `check` has no network, and reports the two ways a range and
reality come apart: a published release the range excludes, and a published
release the range admits that nothing here has ever run.

**Bound a peer ceiling only where the package has actually been breaking.** Open
is the default — the vitest plugin peer under _The VCR harness_ is the worked
example, and it says why. `agents` and `@cloudflare/think` have ceilings because both
have broken across most of their recent minors and core is coupled to them about
as deeply as a consumer can be — Think's base class and hooks, `Agent`, `Session`,
and every subpath core reaches past the root. That ceiling is not a number anyone has to remember to revisit:
`--latest` reports when a release lands outside it, so widening it becomes a
deliberate act after a green suite rather than a guess made in advance.

**`just-bash` is a peer this package never imports**, and it is declared for the
reason `@cloudflare/computer` is: a consumer should be told what it is
installing rather than receive it as a peer of a peer. Think imports
`agents/skills/runner`, which imports `just-bash`, so it is in the module graph
of anything that bundles this package, and `agents` declares it only as an
_optional_ peer. It used to arrive free as a real dependency of
`@cloudflare/computer`, which moved it to an optional peer of its own, and the
day that happened every consumer's build began failing on an unresolved import
with nothing in any manifest naming the cause. The range is the intersection of
what `agents` and `@cloudflare/computer` ask for. Nothing here calls it, so no
import will ever tell you it is missing: `verify:peer-ranges` is the only thing
holding it.

**`vitest` has a ceiling for a failure that is not core's**, and it is the one to
re-read on a dependency round. On vitest 5 the Workers pool crashes workerd
mid-suite: spec files die before reporting a test, and workerd's log names the
reason — `WebSocket protocol error; statusCode = 1009; description = Message is
too large`. A file that dies that way leaves the run red but its tests absent
from the count rather than failed, so what is lost shows up in the totals and
nowhere else.

**It takes this suite, measured.** On vitest 5.1.2 with
`@cloudflare/vitest-plugin` 1.9.2, against the same tree that passes 40 files and
612 tests on 4.1.12, the run reports 31 files passed and 1 failed of 40, and 438
passed and 1 failed of the 439 tests it counts at all: eight files report no
assertion whatever, taking 173 tests with them uncounted, and workerd logs the
1009 reason above once for each. Among them are
`src/a2a/cross-gate.spec.ts`, `src/agent/step-jobs.spec.ts`,
`src/alarm/index.spec.ts`, `src/artifacts/boot.spec.ts`,
`src/task/tasks.spec.ts` and `src/workflow/workflow.spec.ts`. **Why those, and
not others, is still not established**, though every one of them drives a
Durable Object through many round trips, which is the shape the reason suggests.

**The plugin's peer is not what holds this**, so a widened one is not permission:
`@cloudflare/vitest-plugin` already admits both majors, and the crash above is
the whole of the ceiling. Read the totals and not only the exit code when you
re-run it. The exit code does go red, and that is the trap rather than the
safeguard: it says the run failed without saying how much of the suite never
reported, so the tests lost to this are invisible to anything but the counts.

cloudflare/workers-sdk#16349 is the upstream bug whose mechanism matches this
measurement: the plugin answers vitest 5's `fetchWarmModules` by replacing every
cached module's path with that file's contents and sending the whole snapshot as
one WebSocket message with no size cap, so the message grows past workerd's
32 MiB frame limit as a project's module graph does. That needs no setup file, it
scales with the size of the graph rather than with the count of modules, and it
names what lifts the crash short of staying on 4: capping what the snapshot
inlines and leaving the rest to vitest's one-at-a-time fetch, which the reporter
measured against a suite of their own.

cloudflare/workers-sdk#16331 reports the same crash reason under a different
trigger, a `setupFiles` entry importing `cloudflare:test` with one worker running
several files, and that trigger is not this suite's: there is no setup file here,
and its reporter rules out module count and load time on their own.
cloudflare/workers-sdk#16523 was the proposed fix, chunking the oversized message
under the limit, and it was closed unmerged, so nothing upstream has landed. The
suite is still the measurement rather than any of those: **check
cloudflare/workers-sdk#16349 when bumping**, and re-run rather than take a closed
issue as proof this is fixed. When it is, agents-core, agents-plugins and the
toolchain `create-dynamicagents` writes into a new project move to vitest 5 in
one round and the ceiling lifts with them. They move together because the pin is
the train's rather than each suite's, not because every suite is in the same
state: plugins has measured its own on the vitest 5 line and lost no worker to
this crash, which that repository records and this one does not restate, and it
stays on 4 until the round that lifts this ceiling.

---

## Working here

```bash
npm run check     # peer ranges + comment paths + types:check + prettier + eslint + tsc x2 + build
npm test          # vitest, inside real workerd
npm run keys      # generate an Ed25519 A2A_SIGNING_KEY
npm run types     # regenerate worker-configuration.d.ts, then commit it
npm run verify:references   # every path a comment names is there
```

`worker-configuration.d.ts` is generated but **committed**: it is an input to
`tsc` and to eslint's type-aware pass, so a fresh clone must be able to
typecheck without running a script first. `npm run types:check` — part of
`check` — fails when the committed copy drifts from `wrangler.jsonc` or the
installed workerd, and the devkit's runtime-types checker beside it fails when
the file was regenerated without `--include-env=false` and so carries a global
`Env`.

Specs live next to the code they test (`src/**/*.spec.ts`) and run inside
workerd, because a Think agent drives `ctx.storage.sql`, alarms and facets, none
of which have a Node-side stand-in. `wrangler.jsonc` and `test/worker.ts` exist
only to give the pool something to bind — they are dev-only and excluded from the
published tarball. `src/agent/agent.spec.ts` and `src/workflow/workflow.spec.ts`
drive every lifecycle scenario through the real A2A edge — host, workflow, step
agent — and assert on the push callbacks.

Two things `npm test` alone will not catch, so run `npm run check` before
pushing: vitest transpiles specs without typechecking them, and formatting and
the type-aware `no-deprecated` rule only run under `check`.

---

## Comments

This repo comments heavily, and that is deliberate: a lot of what is here was
expensive to learn and invisible in the code. The cost is that comments rot, so
they are held to the same bar as the code.

A comment states a **constraint, a measurement, or a coupling** — something that
changes a decision. Not what changed, not when, not what a previous version said;
`git log` owns that. In particular:

- **No changelog.** "This used to…", "removed in 0.8.2", "the design plan called
  for…", "this is not a reversal of…" are all history. Write the rule that
  survives it. A measurement is worth keeping; the date it was taken is not.
- **No package versions or dates** in prose. They are stale on the next bump and
  nothing checks them.
- **One home per fact.** Put the explanation in the file somebody edits when they
  change that behaviour, and a pointer everywhere else — core's comments have
  `{@link file://../path/to.ts Name}` for exactly this. Four copies of the same
  paragraph in four files do not stay in step: they diverge, and then the reader
  cannot tell which one is current.
- **No counts.** "the three tables", "the four values below", module counts, spec
  counts. Every one of these was wrong within a release. Name the thing, not how
  many there are.
- **Cross-file references name a real path**, and a path in a comment is
  checkable — so `check` checks it, through `npm run verify:references`. Both
  classes: a relative one and one from the repository root. The checker comes
  from the `@dynamicagents/devkit` devDependency, whose README is the home of
  what it reads and why only comments count; what this package scans, and the
  paths that are deliberately somebody else's, are in the `references` section
  of `devkit.config.mjs`. Every repository of the train installs that one
  package, so a fix to a checker lands in dynamicagents/devkit and reaches the
  others with a version bump.

If a comment is longer than the code it explains, ask what decision it is
protecting. Usually one paragraph of that is doing the work.

---

## The VCR harness

Core publishes it, so core must run it. It shipped broken once — installed as
Miniflare's `fetchMock`, an option `@cloudflare/vitest-pool-workers` 0.20 had
removed — and nothing here noticed, because core had no recorded spec of its own.
An unknown key in the `miniflare` options is _ignored_, not rejected, so every
request escaped to the real network and died as `internal error; reference = …`,
naming nothing. It surfaced in a consumer.

Four rules follow, and the specs pin all of them:

- **The recorder is an `outboundService`, never `fetchMock`.** That is the hook
  `fetchMock` was one line of sugar over (`outboundService = (req) => fetch(req,
{ dispatcher: fetchMock })`), it is identical in Miniflare 4 and 5, and it has
  no `instanceof` check in either direction — which is why the plugin peer is
  left open and why core declares no `undici` at all. Do not reintroduce either
  pin. `setupRecording()` proves the recorder answered before any test runs, so
  the silent-no-op failure cannot recur.

- **Cassettes match on method + URL + body. Never on headers.** undici's
  `SnapshotAgent` hashed every non-excluded request header, so a cassette carried
  `cf-worker` and `user-agent: undici` in its key and stopped matching the moment
  miniflare or workerd changed what it sent. That made every committed cassette
  version-locked and is half the reason the pool could not be bumped.

- **Playback writes nothing.** `SnapshotAgent` re-saved on close, persisting the
  `callCount` it mutated on every replay, so a plain `npm test` left committed
  cassettes dirty in git. The sequence counter is in memory now; if `git status`
  is ever dirty after a playback run, that regressed.

- **The on-disk format owes `SnapshotAgent` nothing**, and there is no reader for
  what it wrote. That is a deliberate cut, not an oversight: its recorder keyed on
  `String(opts.body)`, and a Worker's POST body reaches a dispatcher as a
  `ReadableStream`, so every streamed request it captured stored the literal text
  `[object ReadableStream]` where the payload belonged. Those bodies are
  unrecoverable, so any reader for them would have to match such entries on
  method + URL alone — reintroducing exactly the ambiguity the second rule above
  removes. A cassette from before core 0.3.1 gets re-recorded, not migrated.

A cassette is a flat array of `{ request, responses }`. Two entries that key the
same are rejected on load rather than merged, because a request issued twice
belongs in one entry with two `responses` — merging would let a hand-edit slip
serve the wrong response on the second call, silently.

Cassettes under `test/snapshots/` are hand-written and committed, so core needs
no credentials and no network to test its own harness.

> **0.3.1 carries a breaking change, deliberately.** Dropping the reader would
> normally be a minor bump on 0.x. It was skipped for the same reason the v1
> amendment above was: 0.3.0 had been published hours earlier and nothing
> resolved it — both consumers were still on `^0.2.0` — so 0.3.0 and 0.3.1 are
> one change that happened to cross a publish. Treat the format as frozen from
> here; the next one that breaks it takes a minor.

---

## Copilot reviews a pull request once

Opening a pull request ready for review gets it one Copilot review, requested
automatically, and that is the only one it gets. A push asks for nothing, and a
second review happens only when a person requests one by hand.

So **never wait for a second review**: once Copilot's review has landed, answer
it and hand over, because polling for another waits on something that will not
come. Never request one either, since every review is billed. The workspace's
AGENTS.md, under "Pull requests", has how to tell a review has landed and how to
answer it.
