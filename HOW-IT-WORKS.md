# How FlowQA works

A technical walkthrough of the pipeline, the data model, and the decisions behind them.
For install and usage, see [README.md](README.md).

---

## 1. The problem it solves

Handed an unfamiliar web app to QA, the first job is not writing tests — it's working out
what the application *does*. Which screens exist, what leads to what, where a form can
fail, what happens after Save. That mapping is manual, slow, and undocumented, and every
new tester redoes it.

FlowQA turns evidence about an app (screenshots, docs, or the running site) into an
explicit **workflow graph**, then uses that graph to write the test cases. The graph is
the artifact that makes the test generation good: a model asked to "write tests for this
screenshot" produces generic filler, whereas a model asked to "write tests for the
Create User form, which is reached from User Management, whose validation node has three
rules, and whose failure edge returns to the form" produces cases someone can actually run.

---

## 2. End-to-end pipeline

```
  ┌─────────────────┐   ┌─────────────────┐
  │  screenshots    │   │   live site     │
  │  + .md/.txt     │   │   (Playwright)  │
  └────────┬────────┘   └────────┬────────┘
           │                     │
           │  batches of 5       │  BFS crawl, ≤12 pages
           │                     │  provisional nodes appear immediately
           ▼                     ▼
      ┌──────────────────────────────────┐
      │  LlmClient.analyzeScreens()      │   JSON output, validated with zod
      │  free LLM (Gemini by default)    │   → { title, nodes[], edges[] }
      └────────────────┬─────────────────┘
                       ▼
      ┌──────────────────────────────────┐
      │  GraphBuilder                    │   merge duplicates by name + canonical URL
      │                                  │   resolve edge refs, drop dangling edges
      └────────────────┬─────────────────┘
                       ▼
      ┌──────────────────────────────────┐
      │  GraphViewProvider (webview)     │   BFS layering → columns
      │                                  │   live node highlight per batch
      └────────────────┬─────────────────┘
                       ▼
      ┌──────────────────────────────────┐
      │  generateScenariosForNode()      │   ONE request per screen
      │  × N screens                     │   → { scenarios[] } with cases[]
      └────────────────┬─────────────────┘
                       ▼
      ┌──────────────────────────────────┐
      │  writer.ts                       │   markdown · gherkin · playwright · json
      └──────────────────────────────────┘
                       ▼
              flowqa-output/ in the workspace
```

Every stage writes into the sidebar as it goes. Nothing waits for the end.

---

## 3. The data model

Defined once in [src/core/types.ts](src/core/types.ts) and shared by every mode, the AI
schemas, the webview, and the writers. A single model means the live crawler and the
screenshot reader produce interchangeable output, and the writers never care which mode
produced the graph.

```ts
WorkflowGraph {
  title, source, generatedAt
  nodes: WorkflowNode[]
  edges: WorkflowEdge[]
}

WorkflowNode {
  id            // kebab-case, stable
  name
  kind          // page | action | form | validation | decision | confirmation
  description
  url           // route if known, "" otherwise
  elements: UIElement[]   // name, kind, selector, required, validation
  preconditions: string[]
}

WorkflowEdge {
  from, to      // node ids
  label         // the user action: "Submit valid credentials"
  condition     // guard: "credentials invalid", or "" if unconditional
}
```

Two modelling choices do real work downstream:

**`validation` is a node kind, not a property.** A form that can fail becomes
`Create User → Field validation → Save user`, with a failure edge back to the form. That
makes the failure path a first-class part of the graph, which is exactly where negative
and boundary test cases come from. If validation were just a flag on the form node, the
model would have nothing to write failure cases against.

**Edges carry `condition` separately from `label`.** The label is what the user does; the
condition is when that transition applies. The webview renders conditional edges dashed,
Gherkin turns them into `Given` clauses, and the test generator uses them to enumerate
branches.

**No optional fields anywhere.** Structured outputs are strict, and an absent field is
harder to handle in three writers than an empty string. Everything is required; "unknown"
is `""` or `[]`.

---

## 4. Mode 1 — screenshots and docs

[src/commands/scanDocs.ts](src/commands/scanDocs.ts)

1. **Collect.** Reads the folder, sorts entries with `localeCompare(..., {numeric: true})`.
   That ordering is deliberate: screenshot folders are almost always numbered in flow
   order (`01-login.png`, `02-dashboard.png`), and that sequence is genuine evidence about
   the workflow, so it is preserved into the prompt. Images over **3.5 MB** are skipped
   with a warning (the API caps at 5 MB, and base64 inflates by ~33%).
2. **Context.** An optional one-line description from the user. It measurably sharpens
   results — "Admin portal for a bank, user management module" tells the model what kind
   of validation rules to expect.
3. **Batch.** Images go out **5 per request**. Small enough that a response stays
   parseable and the sidebar updates often; large enough that the model can see links
   between consecutive screens.
4. **Accumulate.** Each batch is told the node ids already in the graph
   (`known: ["login (Login)", "dashboard (Dashboard)", …]`) and instructed to reuse them.
   Documents are sent **only with batch 0** — they are global context, and resending them
   per batch would just burn tokens.
5. **Merge and paint.** Results go through `GraphBuilder`; newly created ids are passed to
   `view.setActive()` so they pulse in the sidebar.

A failed batch warns and continues. Losing one batch of five screens is annoying; losing
a twenty-screen scan because request 3 timed out is not acceptable.

---

## 5. Mode 2 — live crawl

[src/commands/scanLive.ts](src/commands/scanLive.ts)

Playwright is resolved with a runtime `require()` and marked `external` in the esbuild
config, so it is **not** a hard dependency — the extension installs and runs without it,
and offers the install command when live mode is first used.

**Phase A — crawl.** Chromium launches *headed by default* (`flowqa.liveCrawl.headless`)
so the browser is visible during a demo. BFS from the start URL, same-origin only, capped
at `maxPages` (12). For each page:

- `page.evaluate(harvestScript)` runs an inventory in the page: up to 120 visible
  interactive elements and 40 same-origin links. For each element it derives a **label**
  (aria-label → `<label for>` → wrapping label → placeholder → name → text), a **selector**
  (`#id` → `[name=]` → `[data-testid]` → `""`), and **validation rules** read straight off
  the DOM (`type=email`, `minLength`, `maxLength`, `min`/`max`, `pattern`, `required`).
- A screenshot is captured (skipped over 3.5 MB; a screenshot failure never aborts the page).
- **A provisional node is added and pushed to the sidebar immediately.** This is what makes
  the crawl watchable — the graph fills in live rather than appearing at the end.

Optional login is heuristic: find the first `input[type=password]`, fill the nearest
text/email input, click a submit-looking button or press Enter. Credentials stay in memory
for the crawl and are never written to disk.

**Phase B — analysis.** A crawler sees pages and links. It cannot see that submitting a
form with a bad email returns you to the form with an error. So the whole crawl — a
`crawl.json` of every page, its element inventory and how it was reached, plus the
screenshots — goes to the model in one pass, which produces the real workflow graph with
validation gates, decisions, and failure edges.

If phase B fails, the raw crawl graph is kept rather than discarding the whole run.

---

## 6. The graph builder

[src/core/workflowGraph.ts](src/core/workflowGraph.ts)

**Merging is the load-bearing part.** Two screenshots of the dashboard, or a crawl reaching
`/users` from both the nav and a redirect, must collapse into one node. Without merging,
each duplicate forks every downstream path and the graph becomes unreadable within a dozen
screens.

Nodes are indexed under two keys — the normalized name (lowercased, non-alphanumerics
collapsed to spaces) and the canonical URL (query string, fragment, and trailing slash
stripped). A new node matching either key merges into the existing one:

| Field | Merge rule |
|---|---|
| `url` | fill if the existing one is empty |
| `description` | keep the longer one |
| `elements` | union, deduped on normalized name + kind |
| `preconditions` | union, deduped on normalized text |

**Edges are resolved, not trusted.** The model may reference a node by id *or* by display
name; `resolve()` accepts either. An edge pointing at something that does not exist, or at
itself, is silently dropped — an arrow into nothing is worse than a missing arrow.

**Layering** is BFS depth from the zero-in-degree nodes. Cyclic graphs (login → dashboard
→ logout → login) have no roots at all, so the first node seeds the queue; unreachable
nodes land in a trailing column. This never loops forever and never returns an empty
layout.

**Mermaid export** maps node kinds to shapes — `{}` decision, `{{}}` validation, `([])`
confirmation, `[/…/]` form — so the exported diagram carries the same information as the
sidebar.

---

## 7. The sidebar

[src/webview/graphPanel.ts](src/webview/graphPanel.ts) ·
[media/graph.js](media/graph.js) · [media/graph.css](media/graph.css)

A `WebviewViewProvider` in a custom activity-bar container. Everything is local — a strict
CSP (`default-src 'none'`, nonce'd script, `style-src` limited to the extension) means no
CDN, so the graph is hand-rendered with absolutely-positioned divs over an inline SVG
rather than pulling in mermaid or d3.

**Message protocol**

| Direction | Message | Purpose |
|---|---|---|
| ext → web | `{type: "graph", graph, status, busy, log, active}` | full repaint |
| ext → web | `{type: "status", status, busy, log}` | narration only, no relayout |
| ext → web | `{type: "active", ids}` | highlight the screens being worked on |
| web → ext | `{type: "ready"}` | webview booted, send current state |
| web → ext | `{type: "command", command}` | button click |

Commands from the webview are checked against a `flowqa.` prefix before dispatch — a
webview must not be able to invoke arbitrary VS Code commands.

**Layout.** Nodes are 150×62 at `x = row × 172`, `y = layer × 110`. Forward edges run
bottom-centre to top-centre as a cubic bezier. Back-edges — failure paths and
back-navigation — instead loop out to the **right** with a per-edge bulge, because
routing them down the same spine put their labels exactly on top of the forward edge's
label between the same pair of screens. Node kind is encoded in the left border colour,
so the shape of the flow reads before any text does.

The view holds state in the provider (not the webview), so hiding and reshowing the panel
repaints from the extension rather than losing the graph.

---

## 8. Test generation

[src/commands/generateTests.ts](src/commands/generateTests.ts)

The user picks which screens to cover (a 20-screen graph is 20 requests), then **one
request per screen**. Each request gets the whole graph as context — node list and every
edge — plus the full target node.

Per-screen rather than per-graph, for three reasons:

1. Each response stays small and reliably parseable, instead of one enormous plan that
   risks truncation.
2. One screen failing loses that screen, not the run.
3. The sidebar can highlight the screen currently being written about, which is what makes
   the process legible while it runs.

The system prompt fixes the coverage order — happy path, then negative for every validation
rule, boundary, state/sequencing edge cases, security where the screen touches auth or
input, accessibility where it has forms or navigation — and bans vague test data. "Enter
valid data" is not a test case.

---

## 9. Output writers

[src/output/writer.ts](src/output/writer.ts)

| File | Contents |
|---|---|
| `workflow.json` | the graph |
| `workflow.md` | per-screen elements, validation rules, transitions, embedded mermaid |
| `workflow.mmd` | mermaid source for tickets and READMEs |
| `test-cases.md` | every scenario and case, with a coverage-by-type table |
| `test-plan.json` | the same data, machine-readable |
| `features/*.feature` | Gherkin, one file per screen |
| `tests/*.spec.ts` | Playwright skeletons, one file per screen |

Gherkin and Playwright are split per screen because that is how QA teams actually organise
suites. Preconditions become `Given`, the first step `When`, the rest `And`, each step's
expected result a `Then`.

The Playwright specs are deliberately **scaffolds that fail**: every step is emitted as
its action and expected result in comments, followed by
`expect(true, "unimplemented FlowQA step").toBe(false)`. A generated test that passes
green before anyone has implemented it is worse than no test.

---

## 10. Free LLM integration

[src/core/llmClient.ts](src/core/llmClient.ts): plain `fetch` against the OpenAI-compatible
`/chat/completions` endpoint that Gemini, Groq, OpenRouter and Ollama all offer, plus zod ^4.
No model SDK is bundled, and no paid model is used.

- **Providers** come from `flowqa.provider`: `gemini` (default, reads screenshots), `groq`,
  `openrouter` (only ids ending in `:free`; a paid id is refused before any request) and
  `ollama` (local, no key). `flowqa.model` and `flowqa.baseUrl` override the defaults.
- **Structured output without strict schema support.** The zod schema is turned into JSON
  Schema (`z.toJSONSchema`) and placed in the system prompt; the request asks for
  `response_format: json_object`, and if a free model rejects that (HTTP 400) the same turn
  is retried without it. The reply is pulled out of any prose or code fence and validated
  with zod.
- **One repair turn.** Free models drift from schemas more often than frontier ones, so an
  invalid reply is sent back with zod's error message and the model gets one more try.
  A second failure stops with a clear error instead of writing half a graph.
- **Vision** for screenshots: OpenAI-style `image_url` parts with base64 data URLs, each
  preceded by a text part naming the screen. If a text-only model rejects the images, the
  error says to pick a vision model.
- **Free-tier limits.** HTTP 429 becomes "free quota or rate limit reached"; a rejected key
  points to `FlowQA: Set Free LLM API Key`; an unreachable Ollama tells you to start it and
  pull the model.
- **Key storage** is VS Code `SecretStorage`, one key per provider, with `GEMINI_API_KEY`,
  `GROQ_API_KEY` or `OPENROUTER_API_KEY` as environment fallbacks. Never written into the
  workspace. When no key is set, the user is offered the no-API-key sample instead of an error.

---

## 11. Failure handling

The pipeline is long and every stage touches something that can fail — the network, a
browser, a filesystem, a model response. The consistent rule: **degrade, never discard.**

| Failure | Behaviour |
|---|---|
| One analysis batch fails | Warn, keep the screens already mapped, continue |
| One screen's test generation fails | Warn, keep the other screens' cases |
| Live-crawl page fails to load | Skip that page, continue the crawl |
| Screenshot capture fails | Continue without it |
| Phase-B analysis fails | Keep the raw crawl graph |
| No workspace folder open | Graph still renders; only file writing is refused |
| No API key | Offer the sample workflow instead |
| Playwright missing | Offer the install command or the screenshot mode |

---

## 12. What has been verified

An automated pass drives the extension inside a **real VS Code extension host** via
`Code.exe --extensionTestsPath` ([src/test/suite.ts](src/test/suite.ts)) — 24 checks, all
passing: activation, all seven commands registered, sidebar view resolves, sample loads,
and the exported files land on disk with correct content. The graph builder's merge,
resolve, layering, and mermaid output are separately smoke-tested.

Running it also found two bugs that neither typechecking nor unit tests would have caught:

- `activationEvents: []` meant the extension only woke when a command ran, so the
  restore-last-graph code in `activate()` never fired at startup. Fixed with
  `onStartupFinished`.
- Edge labels collided wherever two screens had edges in both directions, rendering as
  overlapping text. Fixed by routing back-edges into their own lane to the right.

The free-LLM client is tested against a mock OpenAI-compatible server (JSON-mode fallback,
repair turn, image data URLs, quota errors, paid-model refusal). Not yet exercised: live
calls against a real free-tier key, and the Playwright crawl.

---

## 13. File map

```
src/
├── extension.ts              activation, command registration, error boundary
├── samples.ts                the no-API-key demo graph (8 screens, 11 transitions)
├── commands/
│   ├── scanDocs.ts           folder collection, batching, incremental merge
│   ├── scanLive.ts           Playwright crawl, in-page harvest, login heuristic
│   └── generateTests.ts      screen picker, per-screen generation
├── core/
│   ├── types.ts              the shared data model
│   ├── llmClient.ts          zod schemas, prompts, free-LLM calls, key storage
│   └── workflowGraph.ts      merge, resolve, layer, mermaid
├── webview/graphPanel.ts     view provider, message protocol, column layout
├── output/writer.ts          markdown · gherkin · playwright emitters
└── test/suite.ts             extension-host smoke suite
media/                        graph.css, graph.js, flowqa.svg  (no CDN — strict CSP)
```
