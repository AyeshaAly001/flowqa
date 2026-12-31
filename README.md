# FlowQA — AI Workflow → Test Generator

A VS Code extension that answers the first question every QA engineer faces on a new
system: *what does this app actually do?*

Point it at screenshots, documentation, or a live URL. It maps the application's
workflow as a graph — `Login → Dashboard → User Management → Create User → Validation →
Save → Confirmation` — draws it in the sidebar as it discovers each screen, then writes
the scenarios, test cases, and edge cases as real files in your workspace.

For the internals — pipeline, data model, merge rules, prompts, failure handling — see
[HOW-IT-WORKS.md](HOW-IT-WORKS.md).

## Why an extension and not a web app

The workflow graph and the tests it produces both belong next to the code. Generated
`.feature` and `.spec.ts` files land in the Explorer tree, ready to open and run.
And during a demo, watching nodes light up one by one inside an editor people already
recognize reads very differently from a terminal scrolling JSON.

## Quick start

```bash
npm install
npm run build
```

Then press <kbd>F5</kbd>. A second VS Code window opens with FlowQA loaded — click the
FlowQA icon in the activity bar.

**With no API key at all**, run `FlowQA: Load Sample Workflow` from the Command Palette.
The sample admin-portal graph renders immediately: enough to show the whole UI, the
node detail panel, and the export path without spending a token.

**For real runs**, FlowQA uses free LLMs only. Pick one with the `flowqa.provider` setting:

| Provider | Default model | Key | Notes |
|---|---|---|---|
| `gemini` (default) | `gemini-3.1-flash-lite` | free from aistudio.google.com/apikey | Reads screenshots |
| `groq` | `openai/gpt-oss-120b` | free from console.groq.com/keys | Default model is text only: use it for docs and live crawls without screenshots, or set a vision model |
| `openrouter` | `nvidia/nemotron-3-ultra-550b-a55b:free` | free from openrouter.ai/keys | Only model ids ending in `:free` are accepted; paid ids are refused |
| `ollama` | `qwen2.5vl:7b` | none | Runs on your machine (`ollama pull qwen2.5vl:7b`); nothing leaves it |

Set a key once with `FlowQA: Set Free LLM API Key` (stored in VS Code SecretStorage, never
in the workspace). `GEMINI_API_KEY`, `GROQ_API_KEY` or `OPENROUTER_API_KEY` from the
environment is used as a fallback. Free tiers have daily and per-minute limits; when one
is hit, FlowQA says so and you can wait a minute or switch provider.

## The three modes

| Command | Input | What happens |
|---|---|---|
| `FlowQA: Scan from Screenshots / Docs` | A folder of `.png`/`.jpg`/`.gif`/`.webp` plus any `.md`/`.txt` | Screens are batched five at a time; each batch extends the graph live |
| `FlowQA: Scan Live Site` | A URL, optionally with credentials | Playwright crawls in a visible browser; nodes appear as pages are reached, then the model turns the raw crawl into a workflow |
| `FlowQA: Generate Test Cases` | The current graph | One request per screen — pick which screens — writing scenarios and cases |

Right-clicking a folder in the Explorer offers **Scan from Screenshots / Docs** directly.

## Output

Written to `flowqa-output/` in the workspace (configurable):

```
flowqa-output/
├── workflow.json        the graph
├── workflow.md          screens, elements, validation rules, transitions
├── workflow.mmd         mermaid source, paste-able into a ticket or README
├── test-cases.md        every scenario and case, with a coverage table
├── test-plan.json       the same data, machine-readable
├── features/*.feature   Gherkin, one file per screen
└── tests/*.spec.ts      Playwright skeletons, one file per screen
```

The Playwright specs are deliberately scaffolds: each step carries its action and
expected result as comments and a failing assertion, so an unimplemented test fails
loudly instead of passing green and lying to you.

## Live-crawl mode

Playwright is an optional dependency — the extension installs and runs without it. When
you first pick live mode without it, FlowQA offers to run:

```bash
npm install playwright && npx playwright install chromium
```

The crawl runs headed by default (`flowqa.liveCrawl.headless`) so the browser is visible
during a demo, capped at `flowqa.liveCrawl.maxPages` (12).

Credentials entered for a login are held in memory for that crawl only. Only scan sites
you are authorized to test.

## Verifying it works

An automated pass drives the extension inside a real VS Code extension host —
activation, command registration, sidebar resolve, sample load, and the files the
writer puts on disk:

```bash
npx esbuild src/test/suite.ts --bundle --platform=node --format=cjs \
  --target=node20 --external:vscode --outfile=dist/test/suite.js

"<path to>/Code.exe" \
  --extensionDevelopmentPath="<repo>" \
  --extensionTestsPath="<repo>/dist/test/suite.js" \
  --user-data-dir=/tmp/flowqa-host --disable-extensions /tmp/some-workspace
```

Set `FLOWQA_AUTODEMO=1` to have the sidebar open with the sample graph already loaded
on activation — useful for a demo that should be on screen the moment the window opens.

## Settings

| Setting | Default | Notes |
|---|---|---|
| `flowqa.provider` | `gemini` | `gemini`, `groq`, `openrouter` or `ollama` |
| `flowqa.model` | empty | Empty uses the provider's default; screenshot scans need a vision model |
| `flowqa.baseUrl` | empty | Override the OpenAI-compatible endpoint, e.g. a remote Ollama server |
| `flowqa.outputDir` | `flowqa-output` | Workspace-relative |
| `flowqa.formats` | all three | `markdown`, `gherkin`, `playwright` |
| `flowqa.liveCrawl.maxPages` | `12` | |
| `flowqa.liveCrawl.headless` | `false` | Off so the browser is visible in a demo |

## How it works

```
screenshots / docs / live crawl
        │
        ▼
  LlmClient.analyzeScreens         JSON output, zod-validated → { nodes, edges }
        │
        ▼
  GraphBuilder                     merges duplicate screens by name and canonical URL,
        │                          drops dangling edges, resolves ids by name
        ▼
  GraphViewProvider                BFS layering → columns; live node highlighting
        │
        ▼
  LlmClient.generateScenariosForNode   one request per screen
        │
        ▼
  writer.ts                        markdown / gherkin / playwright
```

Two design decisions carry most of the weight:

**Merging is not optional.** Two screenshots of the dashboard, or a crawl reaching
`/users` from both the nav and a redirect, must collapse to one node. Without that, every
duplicate forks every downstream path and the graph becomes unreadable. `GraphBuilder`
keys on both normalized name and canonical URL (query and hash stripped).

**Test generation is per-screen, not per-graph.** Each response stays small and
parseable, one screen failing does not lose the rest, and the sidebar can highlight the
screen currently being written about — which is what makes the demo watchable.

## Project layout

```
src/
├── extension.ts              activation, command registration
├── samples.ts                the no-API-key demo graph
├── commands/
│   ├── scanDocs.ts           screenshot + doc ingestion, batching
│   ├── scanLive.ts           Playwright crawl, DOM harvest, login heuristic
│   └── generateTests.ts      per-screen scenario generation
├── core/
│   ├── types.ts              the data model shared by every mode
│   ├── llmClient.ts          free-LLM calls, zod schemas, key storage
│   └── workflowGraph.ts      merge, layer, mermaid
├── webview/graphPanel.ts     sidebar view provider
└── output/writer.ts          markdown / gherkin / playwright emitters
media/                        webview CSS + JS (no CDN — strict CSP)
```
