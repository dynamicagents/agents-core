# @dynamicagents/agents-core

**The mandatory foundation for a Dynamic Agent on Cloudflare Workers.**

Zero-trust A2A (signed AgentCard, gate-JWT verification, no shared secrets), and
the durable task around every agent's work: a host that owns the A2A task, a workflow
that runs it as a pipeline of steps, and step agents whose jobs outlive the turns that
start them — accept, ask, cancel, delegate, deliver.

A harness runs the turn, and an agent runs exactly one: `think` on
[`@cloudflare/think`](https://www.npmjs.com/package/@cloudflare/think), or a CLI such as
Claude Code or Codex in a container, from
[`agents-harnesses`](https://github.com/dynamicagents/agents-harnesses). Core holds the
contract a harness implements, and everything you cannot choose not to have. An agent
installs core and the harnesses beside it, since core imports none:

```bash
npm install @dynamicagents/agents-core @dynamicagents/agents-harnesses
```

> The agent side of Dynamic Agents:
> **`@dynamicagents/agents-core`** (this) ·
> [`agents-harnesses`](https://github.com/dynamicagents/agents-harnesses) (the loop an agent runs on: one of them) ·
> [`agents-plugins`](https://github.com/dynamicagents/agents-plugins) (optional, composable capabilities) ·
> [`create-dynamicagents`](https://github.com/dynamicagents/create-dynamicagents) (scaffolds an agent that composes them: `npm create dynamicagents`).
>
> Coming from `@dynamicagents/core`: the subpaths are the same, so replace the dependency and
> every import specifier.

---

## Why this exists

An agent that talks to other agents has to answer one question before anything else:
_is the caller who they claim to be, and can they prove it without a shared secret?_
That answer — and the durable machinery for accepting a turn, running it, and
delivering a result out of band — is identical for every agent. It is also the part
that is easy to get subtly and silently wrong.

So it ships once, here, with the security-critical paths pinned by tests. The loop is
a harness. Anything optional is a plugin. Anything opinionated belongs to your app.

---

## Quick start

### 1. Generate a signing key

```bash
npx -p @dynamicagents/devkit devkit-keygen --secret A2A_SIGNING_KEY
```

Set the private JWK as `A2A_SIGNING_KEY` (`.env` locally; `wrangler deploy
--secrets-file .env` or `wrangler secret put` when deployed) and the origins you accept
calls from as `GATE_ORIGINS`:

```ini
# .env
A2A_SIGNING_KEY={"crv":"Ed25519","d":"…","x":"…","kty":"OKP","kid":"key-2026-08-01"}
GATE_ORIGINS=["https://gate.example.com"]
```

The public half is never configured anywhere — the Worker derives it from the private
key and serves it at the card's `jku`.

### 2. Put the A2A edge in front of your Durable Object

```ts
import {
  createA2AWorker,
  defineAgent
} from "@dynamicagents/agents-core/worker";

const manifest = {
  name: "my-agent",
  description: "Does a useful thing.",
  version: "1.0.0",
  capabilities: { streaming: false, pushNotifications: true, extensions: [] },
  defaultInputModes: ["text/plain"],
  defaultOutputModes: ["text/plain"],
  skills: []
};

// One task host per verified caller, named by the caller's scope: the origin
// that signed the call and the instance key it claimed, which together are what
// make a task unreachable from any other caller by construction. See "Callers
// are scopes" below.
const myAgent = defineAgent({
  tenant: "my-agent",
  manifest,
  agent: (env: Env) => env.MyAgentTasks
});

export default {
  // The stub card at /.well-known/agent-card.json describes the origin, not an
  // agent — see below.
  fetch: createA2AWorker<Env>({ manifest: hostManifest, agents: [myAgent] })
} satisfies ExportedHandler<Env>;
```

That handler serves three routes: the public JWKS, a **signed** stub AgentCard at
`/.well-known/agent-card.json`, and gate-authenticated JSON-RPC. Every POST is verified
before a Durable Object is ever addressed.

#### Agents are tenants

Agents are keyed by **tenant id**, and one is required on every request — there is no
default agent and no implicit routing. This is the A2A mechanism for exactly this case:
`AgentInterface.tenant` is _"an opaque string used for routing requests to a specific agent
or tenant when multiple agents are served behind a single A2A endpoint"_, and §8.3.2
requires a client to send the value the interface it selected declared.

So one origin serves any number of agents over **one endpoint, one signing key and one
card** at the well-known path. It works the same for one agent as for twenty; nothing about
the shape changes.

The card is the reason it has to be this way rather than a path prefix per agent. Its
location is a **well-known URI**, which RFC 8615 defines per-authority, so exactly one card
per origin is discoverable at the path A2A registered with IANA. A gate resolving
`/.well-known/agent-card.json` against the origin finds that one card whatever prefix an
agent is mounted behind — and pins its key for all of them.

Which is why the card served there is a **stub**: it describes the deployment, advertises
the endpoint and `extendedAgentCard`, and names no tenant. A tenant's real card — its name,
skills and signature — comes from `GetExtendedAgentCard`, the spec's own tenant-aware card
method:

```jsonc
// POST /a2a
{
  "jsonrpc": "2.0",
  "id": 1,
  "method": "GetExtendedAgentCard",
  "params": { "tenant": "my-agent" }
}
```

A card carries one interface entry and clients take the first, so the stub cannot list its
siblings — put their names in `description` for a human, and register them out of band.

Two independent checks keep one tenant's traffic out of another's:

| check        | proves                                       |
| ------------ | -------------------------------------------- |
| `aud`        | the token was minted for **this deployment** |
| tenant claim | …and for **this agent on it**                |

The second is load-bearing. Every tenant shares one endpoint and therefore one audience, so
the audience cannot distinguish them: without the claim, `tenant` would be an
unauthenticated field in the request body and a token minted for one agent could be replayed
against any sibling. A token carrying no tenant claim is rejected rather than treated as a
wildcard.

> **Breaking.** Requires a gate that mints both the endpoint audience and the tenant
> claim, and registers agents with a tenant id — slack-gate
> [#62](https://github.com/Looping-AI/slack-gate/pull/62). The two sides do not
> interoperate across this change in either direction, so they deploy together and
> registered agents are re-registered.

#### Callers are scopes

`GATE_ORIGINS` may list several gates, and each caller of each of them gets
its own Durable Object. The name those objects are served under composes two things: the
origin that **signed** the call, which verification established, and the instance key
that origin **claimed** in its identity token.

Both halves are needed, and only one of them is the issuer's to write. The allowlist
answers who may call, and every origin on it answers that identically, so it cannot also
say whom a caller may act as. Composing the name is what says it: a listed gate
naming another gate's caller key is served its own instance under that key and
never the other caller's tasks, questions or callbacks.

The same applies to tenants, and the decision is explicit: **a listed origin may address
every tenant the deployment mounts, and reaches only its own instances of each.**
Registration is one-directional (a gate pins the agent's card key, not the
reverse), so an agent holds no record of which gate was registered for which
tenant. A deployment needing that boundary has to carry a per-origin tenant
authorization of its own; nothing here reads one.

> **A deployment taking this re-keys its callers once.** Objects written before it are
> named by the bare claimed key, and the name a caller composes now is a different string
> (save for the collision the next note is about): tasks in flight finish and still call
> back, but a task parked on a person's answer at that moment can no longer be answered, an
> unsettled task can no longer be canceled and runs to its own end, and anything a plugin
> keyed by `callerKey` (a sandbox, a checkout) is created fresh on the next task. Deploy it
> when little is in flight. There is no fallback to the old name on purpose: where more
> than one origin is listed, nothing in such an object says which gate's caller wrote
> it, so no caller can be handed its contents.

> **The new names are not disjoint from the old ones, and that is the case to check before
> deploying.** The old name was the claimed key verbatim, and the protocol leaves that an
> arbitrary string, so a caller minted as `https://gate.example#remote:7:analytics`
> already named the object that caller `remote:7:analytics` of
> `https://gate.example` composes to afterwards. No naming scheme avoids it, since
> the old names were every string. What decides whether it matters is who wrote such an
> object. **Under a single listed origin it stays inside one gate's own callers:**
> both the historical caller that wrote the name and the one composing it now are callers
> that gate minted keys for, and telling two of its callers apart has always rested
> on it minting them distinct keys, which nothing on this side can check. A second listed
> origin is what lets such an object cross between gates, which is the boundary the
> composition draws. A deployment that has listed a second origin, and needs the isolation
> to hold over state already written, moves the affected objects to a Durable Object class
> the old names were never written to: a new class name and a migration of its own.

### 3. Write your host and your agent, on a harness

A task is a pipeline of steps, and these roles run it, each the only owner of its
state:

| role                | core's class                 | owns                                                                                                                                                                        |
| ------------------- | ---------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **task host**       | `TaskHost` (`/task`)         | the A2A task: its ledger, the push channel, the delivery outbox, cancellation                                                                                               |
| **task workflow**   | `TaskWorkflow` (`/workflow`) | the sequence of steps and the state between them, one Workflow instance per task, id = task id                                                                              |
| **step agent**      | `StepAgent` (`/agent`)       | one caller's agent: its step jobs, handed to the session of each job's A2A context and reported from its runs, and what every session of it shares (the Definition, memory) |
| **harness session** | `Harness` (the root)         | one A2A context's conversation, in the harness the step agent runs on: it runs the input it is given and reports each run                                                   |

The harness is the one role core does not implement: it is the contract
(`src/contract/harness.ts`), and
[`@dynamicagents/agents-harnesses`](https://github.com/dynamicagents/agents-harnesses)
holds the harnesses, installed beside core. The example below runs on `think`.

`SendMessage` reaches the host, which records the task and starts its workflow. Every
word the gate hears comes from the host; a step agent speaks no A2A. A tenant with one
agent binds core's `OneStepWorkflow` and writes no pipeline:

```ts
import { TaskHost } from "@dynamicagents/agents-core/task";
import { StepAgent } from "@dynamicagents/agents-core/agent";
import {
  ThinkSessionAgent,
  thinkHarness
} from "@dynamicagents/agents-harnesses/think";
import {
  gatewayLogFields,
  workersAIModel
} from "@dynamicagents/agents-harnesses/think/model";

export { OneStepWorkflow } from "@dynamicagents/agents-core/workflow";

export class MyAgentTasks extends TaskHost<Env> {
  protected readonly copy = {
    failed: "Something went wrong on my side.",
    emptyReply: "I finished, but had nothing to say."
  };
  protected readonly workflowBinding = "MY_AGENT_TASK";
  protected readonly hostBinding = "MyAgentTasks";
  // The step agent `OneStepWorkflow` runs the task on, and how long a wait for
  // its job's next event lasts before it pulls: your numbers.
  protected readonly stepAgentBinding = "MyAgent";
  protected readonly reconcile = {
    afterMs: 5 * 60_000,
    maxMs: 4 * 60 * 60_000
  };
}

export class MyAgent extends StepAgent<Env> {
  // Whether this agent's conversations share a memory.
  protected readonly memory = true;

  // What this agent is until someone edits it: read as each run starts.
  protected definitionDefaults() {
    return { soul: "You help the team plan its releases." };
  }

  protected harness() {
    return thinkHarness(this, MySession);
  }
}

export class MySession extends ThinkSessionAgent<Env> {
  protected readonly compactAfterTokens = 100_000;
  protected readonly keepRecentTokens = 20_000;

  getModel() {
    return workersAIModel(this.env, {
      modelId: "@cf/zai-org/glm-5.2",
      sessionAffinity: this.name,
      ...gatewayLogFields({ agent: "my-agent", taskId: this.turnTaskId() })
    });
  }
}
```

**A context is a session.** The step agent runs each A2A `contextId` in a session of
its own, so a thread's messages share one conversation. Where a session lives is its
harness's: a `think` session is a facet of the caller's step agent, whose turns take
turns on its job loop, and a CLI's is an object with a container of its own. Two
callers never wait on each other. A gate that sends no `contextId` gets a new one per
message, and a new session with it.

**An agent is its Definition.** The soul the model works by, its skills (Agent Skills
folders) and the MCP servers it connects to. `definitionDefaults()` is the base, and the
model edits the rest with core's identity tools, which every harness offers it:
`definition_read`, `definition_set_soul`,
`definition_add_skill`, `definition_remove_skill`, `definition_add_mcp` and
`definition_remove_mcp`. Each edit is kept over the defaults, so an unedited soul or
default skill follows every deploy, an edited one keeps its edit, and a removed default
stays removed; nothing turns an edit back into the default. An edit the Definition
could not serve is refused with the reason: a skill whose `SKILL.md` fails the Agent
Skills checks, an MCP server that is not `https`. A session reads the Definition as a
run starts, so an edit reaches each conversation from its next run. The step agent is
the caller's, so is its Definition: one caller's edits never reach another's.

**Memory.** With `memory` on, a caller's conversations share one memory: files on the
identity, which each session reads as a run starts and writes back through
`memoryCommit`. A write made from a copy another conversation has since changed is
refused with what memory now reads, so neither erases the other.

**An agent stays on its harness.** A harness names its `kind`, and the first to open a
session of a caller's step agent is the one it runs on: its memory and conversations
are in that harness's format, and no harness reads another's. Deployed on a harness of
another kind, it opens no session. Each task fails, telling the person why, the work
in flight when the object starts included, and the object logs an error as it starts.
It runs again once deployed on its own harness. To run on another, deploy a new agent
under a binding of its own, which starts empty.

**A message to a busy session steers it.** A session is busy for a run: from the input
that woke it until nothing it was given is left unread and no detached work it
started is still out. An input that arrives meanwhile is taken into the run at its
next step boundary, and every task whose input the run took ends with the run, on the
same reply. A message the gate sends onto an open task, rather than as a new one, is an
input to that task's job in the same way. Stopping one of a run's tasks stops the run,
and cancels every task in it: the gate is told of each cancel it did not ask for. The
session and what it said stay, and the next message starts a new run in it.

**A run asks, and goes on.** Core defines `ask_user`, which every harness offers the
model: every question it needs answered in one call, which the host asks the caller.
The call returns at once, the run goes on, and each answer is an input of its own,
steered into the run like any other. The question itself waits for the turn's closing
words, so that one a turn ends on reads below them; a turn still going after 20 seconds
is at work on something else, and its question goes out while it is. That is the run
ledger's (`SessionRuns.ask`), so it holds on every harness that keeps one. A run that
fails or is stopped first never asks.

A job holds as many requests open as it asks. A choice always takes a typed answer too,
and an answer that does not fit the questions is refused to the gate with why. A question naming an `artifact` and a `version` of it is an approval: it
carries the artifact's id and a link to that version, the caller answers Approve, Reject
or with a typed comment, and approving marks that version approved. An edit after it
makes a new version, which needs approving again. Which versions a model may ask about
is `mayAskApproval`'s to say (by default, any version of an artifact this identity
wrote and has not let expire, since a link is shared by design and holding one is
authority to read rather than to approve), and it is checked when the model calls
`ask_user`, so a refusal is an error the model reads in the same turn. Approving checks
again that the artifact is still this identity's, so an agent widening the gate widens
what may be asked and not what may be marked.

How long a turn may run, and what becomes of one the runtime cuts, are the harness's
to say: its own README says how.

What a job's `role` means, and what a retry should look at, are the agent's to say:
`formatStepJobInput(job)` on the step agent briefs the model ahead of the input, and
the input's metadata carries the job (`stepJobId`, `role`, `attempt`) to the harness,
to shape the tools a role may call: `think` hands it to `beforeTurn`.

**A pipeline of more steps** subclasses `TaskWorkflow` and names its own binding in
`workflowBinding`:

```ts
import {
  TaskWorkflow,
  type TaskStep
} from "@dynamicagents/agents-core/workflow";

const reconcile = { afterMs: 5 * 60_000, maxMs: 4 * 60 * 60_000 };

export class MyAgentTask extends TaskWorkflow<Env> {
  // Required, one line, in every pipeline: see below.
  override run(event, step) {
    return super.run(event, step);
  }

  protected async pipeline(event, step: TaskStep) {
    const plan = await step.agent("plan", {
      agent: "MyAgent",
      role: "plan",
      input: event.payload.text,
      reconcile
    });
    const { answers } = await step.ask(
      "approve",
      {
        questions: [
          {
            kind: "choice",
            id: "plan",
            prompt: plan,
            options: [
              { id: "approve", label: "Approve" },
              { id: "reject", label: "Reject" }
            ]
          }
        ]
      },
      { reconcile }
    );
    if (answers.plan?.optionIds?.[0] !== "approve") {
      return { reply: "Stopped at the plan." };
    }
    await step.say("Building it.");
    return {
      reply: await step.agent("build", {
        agent: "MyAgent",
        input: plan,
        reconcile
      })
    };
  }
}
```

**The pipeline's helpers.** `step.agent(name, { agent, input, role?, key?,
reconcile })` runs a job on a step agent (`agent` is its binding name, and the
instance is always the caller's) and returns its reply. `step.ask(name, request, {
reconcile })` asks the caller questions of the pipeline's own, in the g2a form, and
returns their answers keyed by question id; one nobody answered before the gate gave
up on it fails the task. The task waits on the person (`input-required`, which stops
the gate's clock) only once every job and question of the pipeline's running waits on
one; a step the pipeline runs itself counts as working. `step.say(text)` pushes one
progress line. `step.do` is Workflows' own. A step whose job reports `failed` runs
once more, as `<name>:retry` with `attempt: 2`, and takes over the messages that joined
the first attempt and never ran; the first attempt's questions close, and the retry
asks again if it needs to. A second failure fails the task, and a step named with that
suffix is refused. A name used twice in one run, as a loop without a `key` uses one,
fails the task by name, because Workflows would otherwise hand the second the first
one's result.

**Every input travels through the workflow.** A job's reports and the host's inputs
(answers, joined messages, expiries) arrive as events under the job's one type, each
writer numbering its own, and the workflow reads them in order and hands each input
to the agent. Every wait is bounded by `reconcile`: one that ends without an event
pulls both writers for what it has not read, doubling the next wait up to `maxMs`
while nothing is owed. An event the platform loses costs a delay, not the task. Core
ships no numbers for it.

**Every pipeline declares `run()`,** as the one line above. The agents SDK gives a
workflow its host and its helpers only on a class that defines `run` itself, and an
inherited one would get neither, silently. The base constructor refuses a pipeline
that does not. `OneStepWorkflow` declares its own.

**Wrangler.** Each tenant binds its host, its workflow and its step agent. The host
names its own binding in `hostBinding`, and a workflow's callbacks and steps reach it
through that key; left unnamed, the SDK would look for a binding matching the class
name. Tenants on `OneStepWorkflow` can share one binding of it, since each host's
params name its own step agent. The session class takes no binding and no migration
tag, because a facet lives in its step agent's storage, but the Worker exports it
under its own class name: that name is how the step agent finds it.

`Env` here is your generated one, and every class constrains it to `CoreEnv`: the two
A2A secrets, and the `ARTIFACTS` binding from step 5. Core runs no model, so it requires
no `AI` binding; the harness that runs one does, as `think`'s model does.

### 4. Delegate, if your agent delegates

Delegating is the harness's: a `think` session dispatches sub-agents, Think agents of
their own (`SubAgent`, in `@dynamicagents/agents-harnesses/think`), and a CLI delegates
however the CLI does. What core holds is the run around it. Work a run leaves going in
the background keeps that run open, and its result is an input of the run that started
it, so the job answers once, on the run's last word.

### 5. Wire the artifacts binding: it is required

An agent writes documents for the person it works for, such as a plan to approve or a
report, and a run narrates its work, such as what a sub-agent says before a tool call,
in notes for the person following the task. Both are artifacts, served from the agent's own
Worker under `/a/<kind>/<token>`, where the kind is `document` or `transcript`. A path
naming no kind, or another than its token's, is redirected to the one it names.

**An artifact is a git repository** on Cloudflare Artifacts, one per document, and each
version is a commit. The identity owns its artifacts: `artifact_create`,
`artifact_edit` and `artifact_read` are identity tools, so a `think` session and a CLI
harness both have them, and every conversation of the identity can
edit what another one made. Where the tool server's scope reads the conversation's
workspace (`readFile`), `artifact_create` takes a file's `path` instead of its
`content`: UTF-8 text, up to 1 MiB. An edit names the version it was made from and is refused,
naming the live one, when another edit landed first; each `old_text` must occur exactly
once. `artifact_create` returns the link as markdown reading as the document's title, for
the model to post as it is, so a thread shows the title rather than the token. A document
is markdown or HTML. An HTML document's scripts run in a frame
sandboxed to scripts alone, an opaque origin with no forms, no popups and no navigating
the page away, and its raw response carries the same sandbox as a CSP.

**An artifact expires when its writer said, at creation**: 30 days unless told
otherwise, and a year at most. Edits do not extend it. The identity's retention sweep
deletes the repository, and its links, signed to expire with it, stop opening.

**A run's transcript is its session's own events.** A run's notes are the account
of what a run did, and a thread is the wrong place for dozens of them, so each is
recorded on the session, and at a run's first note the step agent posts one link to them
in their place, whatever harness ran it, as markdown reading `Transcript`. The link streams the notes live and ends with
the state the run ended in. Each session run has its own, so concurrent runs never share
a page.

**One link, two readers.** A browser gets the page. A client that did not ask for HTML
gets the same artifact as markdown from the same URL, so `curl`, a shell inside a
container or an agent reading a link it was handed sees the notes or the document
rather than the page's markup. A document's front matter carries its title, its version,
whether that version is live and whether it is the approved one, and the approval that
holds: its version, who gave it and when. `/a/document/<token>/versions` lists the
versions and every approval, newest first, and `/a/document/<token>/raw?version=<v>`
serves one version as it was written.

**An approval is a commit**, on the repository's `approvals` branch, which is only ever
appended to. Its time is when the approval was recorded, and it names the version and
the `answeredBy` the gate sent with the answer, in the gate's own terms: a Slack user id
from a Slack gate. The newest holds, so an earlier version approved again after a later
one holds again.

**A link previews as what it opens.** The page carries the artifact's title and a line
about it in its `<title>` and Open Graph tags: a document's format, which version the
link opens and whether it is approved, by whom and when; a transcript's run and how it
ended. Slack's link expander is served the page whatever it accepts, recognised by its
documented user agent.

**A link is a token signed with `A2A_SIGNING_KEY`.** It names what it opens and when it
stops, and anyone holding it can read that. A transcript's names only the identity and
the run, which the identity finds in its own ledger. It carries a `typ` of its own and none of
the `jku`, `aud` or `iss` a caller's token carries, so it never passes as one. Rotating
the key ends every link signed with the old one, the link `artifact_create` returned
included; an approval asked after it carries a link signed with the new key.

**Every agent binds `ARTIFACTS`**, and serves the links from its fetch handler. A step
agent that starts without the binding throws `ArtifactsNotBoundError` naming both,
because without the delegation every link falls through to your own routes. A Worker
that exports an `Artifacts` Durable Object from core deletes the class with a migration,
which deletes the transcripts it held, so their links stop opening, and removes the
Durable Object binding it held under the same name, since two bindings cannot share one.

```jsonc
// wrangler.jsonc
"artifacts": [{ "binding": "ARTIFACTS", "namespace": "default" }],
// Only where the Worker exported core's Artifacts object; the tag is your next one.
// Its { "name": "ARTIFACTS", "class_name": "Artifacts" } entry under
// durable_objects.bindings goes too.
"migrations": [{ "tag": "v5", "deleted_classes": ["Artifacts"] }]
```

```ts
import { handleArtifactRoute } from "@dynamicagents/agents-core/artifacts";

export default {
  async fetch(request: Request, env: Env) {
    return (await handleArtifactRoute(request, env)) ?? a2a(request, env);
  }
};
```

There is no unwired mode. The binding is on `CoreEnv`, so a consumer `Env` missing it
fails to typecheck, and `onStart` checks it again for the `wrangler.jsonc` a type cannot
see.

---

## Exports

Each area is its own subpath, so importing the edge does not drag in the workflow, and
the test harness cannot reach a production bundle.

| Subpath                                   | What's in it                                                                                                                                                                                                                        |
| ----------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@dynamicagents/agents-core`              | the `Harness` contract and the identity a session reads, env slices, `withAbort`, `truncateOutput`, `sha256Hex`                                                                                                                     |
| `@dynamicagents/agents-core/task`         | `TaskHost`, the owner of a caller's A2A tasks, and `A2ACopy`                                                                                                                                                                        |
| `@dynamicagents/agents-core/workflow`     | `TaskWorkflow` and its step helpers, `OneStepWorkflow`, the job and report types                                                                                                                                                    |
| `@dynamicagents/agents-core/agent`        | `StepAgent`, `ask_user`'s definition, and the identity tools every harness offers                                                                                                                                                   |
| `@dynamicagents/agents-core/a2a`          | card signing, JWKS, gate-JWT verify, push notify, task store, executor                                                                                                                                                              |
| `@dynamicagents/agents-core/worker`       | `createA2AWorker()`, `defineAgent()` — the whole zero-trust edge                                                                                                                                                                    |
| `@dynamicagents/agents-core/alarm`        | many deadlines over one Durable Object alarm, for a plain `DurableObject`                                                                                                                                                           |
| `@dynamicagents/agents-core/storage`      | `applySteps` and `sqlOf`: how a Durable Object makes its own SQLite tables, and changes them once it holds rows                                                                                                                     |
| `@dynamicagents/agents-core/artifacts`    | `handleArtifactRoute`, the viewer and the markdown it serves, the link format, the card types a note carries                                                                                                                        |
| `@dynamicagents/agents-core/mcp`          | `mcpClient` — calling an MCP server from the Worker, over the official SDK                                                                                                                                                          |
| `@dynamicagents/agents-core/mcp/server`   | `createToolServer()`: core's tools served over MCP to a harness whose model runs in a CLI, with a deployment's own beside them (`tools`, each a `ServedTool`), and `toolServerInstructions`, what it says of core's at `initialize` |
| `@dynamicagents/agents-core/harness`      | `sessionRunsOn` and `SessionEventOutbox`: the run ledger and the push of its events, for a harness's session                                                                                                                        |
| `@dynamicagents/agents-core/testing`      | VCR, the A2A harness, DO helpers, fixtures — _workerd realm_                                                                                                                                                                        |
| `@dynamicagents/agents-core/testing/node` | the VCR recorder + cassette store — _Node realm, never import from a spec_                                                                                                                                                          |

`/testing*` is structurally incapable of entering a runtime graph, and
`npm run verify:exports` asserts exactly that before every publish.

---

## The zero-trust model

No secret ever crosses the boundary, in either direction.

```
Gate  ──── EdDSA JWT, jku → its public JWKS ────▶ Agent   "the agent knows the gate"
Agent ──── signed AgentCard, jku → its JWKS ────▶ Gate    "the gate knows the agent"
```

`verifyGateToken` runs four checks, in this order, on every single call:

1. **`jku` present** in the protected header (RFC 7515 §4.1.2).
2. **`jku` origin is allowlisted** — validated _before_ the fetch, so an attacker
   cannot point `jku` at a JWKS they control.
3. **`iss` origin equals `jku` origin** — one listed gate cannot impersonate another.
4. **`jwtVerify` pinned to EdDSA.**

All four are load-bearing. Do not make any of them optional, and do not add a
local-development bypass — run a local gate instead. `verify.spec.ts` asserts each
one negatively, including that an unlisted `jku` is rejected _before_ any network
call happens.

The agent's card is signed over its **wire (protobuf-JSON) encoding**, which is what
makes the served document a fixed point under the repeated decoding a verifier
performs. A gate pins the card's `kid` + `jku` on first registration
(Trust-On-First-Use).

### Calling out, and knowing your own origin

The same key proves this agent to services that are not the gate — another agent,
or any service that verifies against the published JWKS. `signCallerToken` mints the
short-lived token for that: `iss` is
this deployment's origin, `jku` is derived from it, and the audience is normalized to a
bare origin because the far side compares it byte-for-byte.

Its `iss` is **not** something to configure. Inside a session it is:

```ts
getModel() {
  return myProvider(this.env, () => this.requireSelfOrigin());
}
```

`requireSelfOrigin()` (and `selfOrigin()`, which returns `undefined` instead of
throwing) answer with the origin core already delivers: the executor computes the
callback `jku` from `new URL(request.url).origin`, and it rides every accepted task
into its workflow, every job into its step agent, and every input into its session. A `SELF_ORIGIN` secret only restates that, and has to
be kept byte-identical with the verifier's allowlist by hand in every environment.

The first job an instance serves **pins** it, and nothing is persisted. Pinning is
what makes it safe to read: one object serves RPCs, queue items and its own turn
concurrently, and a credential thunk fires several frames below the code that set the
value, so a mutable field could hand one call another's origin. An agent has one endpoint anyway — the one
its card advertises and a verifier allowlists — and a fresh isolate on deploy re-learns
it.

It is known **once a job has arrived**: a constructor, and a scheduled callback on a
fresh instance, can run before anything has said what this deployment is called, and
`requireSelfOrigin()` throws there saying so. `onStart` re-learns it from the jobs an
evicted instance still holds open.

---

## Plugins

A capability is a plugin, and plugins are the `think` harness's: a Think session
installs them in `getPlugins()`. Their contract (`definePlugin`, `AgentPlugin`,
`restrictTools`, `PLUGIN_CONTRACT_VERSION`) is in
[`@dynamicagents/agents-harnesses/think`](https://github.com/dynamicagents/agents-harnesses),
and the capabilities are in
[`@dynamicagents/agents-plugins`](https://github.com/dynamicagents/agents-plugins). Core
imports neither: a lint rule holds that line.

---

## Testing

The harness both predecessor agents grew, shipped so you don't grow it a third time.

- **VCR** — record/replay real HTTP against on-disk cassettes, split across the Node
  and workerd realms because specs run in workerd, which has no filesystem. The
  recorder is a Miniflare `outboundService`, so it works on any
  `@cloudflare/vitest-plugin` and needs no `undici`:

  ```ts
  // vitest.config.ts
  const vcr = createVcr({
    snapshotsDir: path.resolve(import.meta.dirname, "test/snapshots"),
    record: recordFromEnv(), // RECORD=1
    excludeHeaders: ["authorization", "x-api-key"] // never written to a cassette
  });

  cloudflareTest({ miniflare: { outboundService: vcr.outboundService } });
  ```

  Then `setupRecording()` at the top of a spec gives every `it` its own cassette,
  auto-named from the file + describe + test names. Cassettes match on method, URL
  and body — never on headers, so a runtime upgrade cannot invalidate them — and a
  request with no active cassette is blocked rather than reaching the network.
  Point vitest's `globalSetup` at `@dynamicagents/agents-core/testing/vcr-global-setup`.
  Miniflare simulates the `ARTIFACTS` binding locally, with its git remote on
  `127.0.0.1` at a port it picks, so a spec that writes artifacts adds
  `allowNetworkHosts: ["127.0.0.1"]`: a host without a port matches any.

- **Fixtures** — Ed25519 keypairs and a gate-JWT signer, so the zero-trust path is
  exercisable end to end without a real gate. The model fakes a Think turn runs on,
  `scriptedModel` and `mockModel`, are the `think` harness's, in
  `@dynamicagents/agents-harnesses/think/testing`.
- **`createAgentHarness`** — the assembly of all of the above: send one A2A turn the
  way a gate does, and capture what comes back.

  ```ts
  const harness = createAgentHarness({ worker, env, tenant: "generic" });
  using _ = harness.interceptGate();

  const accepted = await harness.send("what's the weather?");
  const done = await harness.waitForTerminal(accepted.id);
  expect(done.state).toBe("TASK_STATE_COMPLETED");
  ```

  The task runs in its workflow after the accept returns, so a spec waits for its
  effect: `waitForState` and `waitForTerminal` watch the callbacks the host posts. Give
  each spec its own `identity` and it gets its own host and step agents.

  It exists because the pieces above were never the hard part. The audience is the
  **endpoint**, not the origin; the tenant claim has to match the tenant in the
  body; `SendMessage` is refused without a push config; and the gate's JWKS has
  to be reachable or every spec below it reports a 401 about something else. Four
  facts, wrong the first time in every consumer that wrote this by hand.

---

## What core deliberately does _not_ contain

- **Prompt copy of any kind.** Not a soul, not a user-facing failure message: the
  host's `copy` is abstract, because a run must never execute under an identity
  nobody chose.
- **A loop.** A harness runs the turn, and core holds none of them: they are in
  agents-harnesses. Core adds the task host, the workflow, the step job and the
  session's runs around it.
- **Numbers.** Model ids, compaction thresholds, output ceilings are the agent's.
  There are no budgets: the gate cancels a task that has not settled within the
  hour.
- **A model fallback.** Retrying a model, and continuing an interrupted turn, are the
  harness's.
- Browser tools, shell, a workspace backend. All optional → plugins.

---

## Requirements

- **Node** ≥ 24 (for build and test only — the package itself runs on workerd)
- **Bindings:** per tenant a task host, its workflow and its step agents, and
  `ARTIFACTS` (a Cloudflare Artifacts namespace). A harness's own come with it, such
  as `AI` for the model a `think` session runs
- **Secrets:** `A2A_SIGNING_KEY`, `GATE_ORIGINS`
- **Peers, never bundled:** `agents`, `ai`, `@modelcontextprotocol/client`, and
  `@modelcontextprotocol/server` for `/mcp/server` only. A harness's own peers come
  with agents-harnesses, such as `@cloudflare/think` for `think`

That last point is not stylistic: two copies of `agents` in one Worker breaks its
types and every `instanceof`. For local development across the repos use `file:`
overrides, or `npm pack` plus a tarball install — **not `npm link`**, which
duplicates peer dependencies.

---

## Contributing

[`AGENTS.md`](./AGENTS.md) documents the constraints this package is guardian of.

```bash
npm run check           # peer ranges + runtime types + prettier + eslint + tsc (src) + tsc (test) + build
npm test                # vitest, inside real workerd
npm run verify:exports  # the publish gate: subpaths, ESM specifiers, realm isolation
```

## License

[Apache-2.0](./LICENSE).
