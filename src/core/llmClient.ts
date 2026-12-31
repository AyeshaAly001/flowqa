import { z } from "zod";
import * as vscode from "vscode";
import { WorkflowGraph, WorkflowNode } from "./types";

/* ------------------------------------------------------------------ *
 * Schemas. Every field is required — structured outputs are strict, and
 * an absent field is harder to handle downstream than an empty one.
 * ------------------------------------------------------------------ */

const ElementSchema = z.object({
  name: z.string(),
  kind: z.enum([
    "input",
    "button",
    "link",
    "select",
    "checkbox",
    "radio",
    "table",
    "other",
  ]),
  selector: z.string().describe("CSS selector if known, else empty string"),
  required: z.boolean(),
  validation: z
    .string()
    .describe("Validation rule observed or implied, else empty string"),
});

const NodeSchema = z.object({
  id: z.string().describe("kebab-case stable id, e.g. create-user"),
  name: z.string(),
  kind: z.enum([
    "page",
    "action",
    "form",
    "validation",
    "decision",
    "confirmation",
  ]),
  description: z.string(),
  url: z.string().describe("URL or route if known, else empty string"),
  elements: z.array(ElementSchema),
  preconditions: z.array(z.string()),
});

const EdgeSchema = z.object({
  from: z.string().describe("id of the source node"),
  to: z.string().describe("id of the target node"),
  label: z.string().describe("the user action that traverses this edge"),
  condition: z.string().describe("guard on the transition, else empty string"),
});

const GraphSchema = z.object({
  title: z.string().describe("short name for the application or module"),
  nodes: z.array(NodeSchema),
  edges: z.array(EdgeSchema),
});

const TestCaseSchema = z.object({
  id: z.string().describe("e.g. TC-LOGIN-001"),
  title: z.string(),
  preconditions: z.array(z.string()),
  steps: z.array(z.object({ action: z.string(), expected: z.string() })),
  testData: z.string().describe("concrete data to use, else empty string"),
  expectedResult: z.string(),
  tags: z.array(z.string()),
});

const ScenarioSchema = z.object({
  id: z.string(),
  title: z.string(),
  type: z.enum([
    "happy-path",
    "negative",
    "edge-case",
    "boundary",
    "security",
    "accessibility",
  ]),
  priority: z.enum(["P0", "P1", "P2"]),
  path: z.array(z.string()).describe("node ids traversed, in order"),
  cases: z.array(TestCaseSchema),
});

const ScenarioSetSchema = z.object({ scenarios: z.array(ScenarioSchema) });

export type ParsedGraph = z.infer<typeof GraphSchema>;
export type ParsedScenarios = z.infer<typeof ScenarioSetSchema>;

/* ------------------------------------------------------------------ */

const ANALYST_SYSTEM = `You are a senior QA analyst mapping an application's workflow.

You receive screenshots and/or written documentation of a web application. Produce a
directed workflow graph: nodes are screens, forms, validation gates, decisions and
confirmations; edges are the user actions that move between them.

Rules:
- One node per distinct screen or state. Do not create a node per screenshot.
- Model validation as its own node when a form can fail. The failure path is where the
  interesting test cases live.
- Capture every interactive element you can see, with its validation rule when the UI
  implies one (required markers, format hints, character counters, disabled states).
- Edge labels are user actions in imperative form: "Submit valid credentials",
  "Click Add User", "Leave email blank and save".
- Include failure and back-navigation edges, not just the happy path.
- Node ids are kebab-case and stable: reuse an id you were told already exists rather
  than inventing a near-duplicate.
- Infer only what the evidence supports. An empty string is better than a guess.`;

const TESTER_SYSTEM = `You are a senior QA engineer writing an executable test plan from a workflow graph.

For the target screen you are given, write scenarios a tester could run without asking a
single clarifying question. Cover, in this order of priority:
- happy path through the screen
- negative cases for every validation rule and required field
- boundary cases (min/max length, zero, limits, unicode, whitespace-only)
- edge cases from state and sequencing (duplicate submit, back-button, expired session,
  concurrent edit, direct URL access without the precondition)
- security cases where the screen handles auth, roles, or user input (authorization
  bypass, injection payloads in free-text fields)
- accessibility cases where the screen has forms or navigation (keyboard-only path,
  labels announced, focus moved to the error)

Rules:
- Steps are concrete and ordered, each with its own expected result.
- Use realistic, specific test data. Never write "valid data" or "some input".
- The path field holds node ids from the graph you were given.
- Tag every case with the screen id and the scenario type.`;

/* ------------------------------------------------------------------ *
 * Free model providers. All of them speak the OpenAI chat-completions
 * format, so one small fetch-based client covers every one of them.
 * ------------------------------------------------------------------ */

export type ProviderId = "gemini" | "groq" | "openrouter" | "ollama";

interface ProviderInfo {
  label: string;
  baseUrl: string;
  defaultModel: string;
  envKey: string; // "" = no key needed
  keyUrl: string;
}

export const PROVIDERS: Record<ProviderId, ProviderInfo> = {
  gemini: {
    label: "Google Gemini (free tier, reads screenshots)",
    baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
    defaultModel: "gemini-3.1-flash-lite",
    envKey: "GEMINI_API_KEY",
    keyUrl: "https://aistudio.google.com/apikey",
  },
  groq: {
    label: "Groq (free tier, text only with the default model)",
    baseUrl: "https://api.groq.com/openai/v1",
    defaultModel: "openai/gpt-oss-120b",
    envKey: "GROQ_API_KEY",
    keyUrl: "https://console.groq.com/keys",
  },
  openrouter: {
    label: "OpenRouter (free models only: ids ending in :free)",
    baseUrl: "https://openrouter.ai/api/v1",
    defaultModel: "nvidia/nemotron-3-ultra-550b-a55b:free",
    envKey: "OPENROUTER_API_KEY",
    keyUrl: "https://openrouter.ai/keys",
  },
  ollama: {
    label: "Ollama (local model on this machine, no key)",
    baseUrl: "http://localhost:11434/v1",
    defaultModel: "qwen2.5vl:7b",
    envKey: "",
    keyUrl: "",
  },
};

interface Settings {
  provider: ProviderId;
  info: ProviderInfo;
  baseUrl: string;
  model: string;
}

function settings(): Settings {
  const cfg = vscode.workspace.getConfiguration("flowqa");
  const raw = cfg.get<string>("provider", "gemini");
  const provider = (raw in PROVIDERS ? raw : "gemini") as ProviderId;
  const info = PROVIDERS[provider];
  return {
    provider,
    info,
    baseUrl: (cfg.get<string>("baseUrl", "") || info.baseUrl).replace(/\/+$/, ""),
    model: cfg.get<string>("model", "") || info.defaultModel,
  };
}

const secretKey = (p: ProviderId) => `flowqa.apiKey.${p}`;

export class MissingApiKeyError extends Error {
  constructor() {
    super("No API key configured for the selected model provider.");
    this.name = "MissingApiKeyError";
  }
}

export async function getApiKey(
  context: vscode.ExtensionContext
): Promise<string | undefined> {
  const { provider, info } = settings();
  if (!info.envKey) {
    return ""; // local provider: no key needed
  }
  const stored = await context.secrets.get(secretKey(provider));
  return stored || process.env[info.envKey] || undefined;
}

/** Ask for the key of the provider chosen in settings (or let the user pick one first). */
export async function promptForApiKey(
  context: vscode.ExtensionContext
): Promise<string | undefined> {
  const picked = await vscode.window.showQuickPick(
    (Object.keys(PROVIDERS) as ProviderId[])
      .filter((id) => PROVIDERS[id].envKey)
      .map((id) => ({ label: id, description: PROVIDERS[id].label, id })),
    { title: "Which free provider is this key for?", ignoreFocusOut: true }
  );
  if (!picked) {
    return undefined;
  }
  const info = PROVIDERS[picked.id];
  const key = await vscode.window.showInputBox({
    title: `${picked.id} API key`,
    prompt: `Free key from ${info.keyUrl}. Stored in VS Code SecretStorage, not in your workspace.`,
    password: true,
    ignoreFocusOut: true,
  });
  if (!key) {
    return undefined;
  }
  await context.secrets.store(secretKey(picked.id), key.trim());
  const cfg = vscode.workspace.getConfiguration("flowqa");
  if (cfg.get<string>("provider", "gemini") !== picked.id) {
    await cfg.update("provider", picked.id, vscode.ConfigurationTarget.Global);
  }
  return key.trim();
}

/** Fetch the key, offering to set one if it is missing. Local providers need none. */
export async function ensureApiKey(
  context: vscode.ExtensionContext
): Promise<string> {
  const existing = await getApiKey(context);
  if (existing !== undefined) {
    return existing;
  }
  const { provider } = settings();
  const choice = await vscode.window.showWarningMessage(
    `FlowQA needs a free API key for ${provider} (or switch flowqa.provider to "ollama" for a local model).`,
    "Set API key",
    "Load sample instead"
  );
  if (choice === "Load sample instead") {
    await vscode.commands.executeCommand("flowqa.loadSample");
    throw new MissingApiKeyError();
  }
  if (choice !== "Set API key") {
    throw new MissingApiKeyError();
  }
  const key = await promptForApiKey(context);
  if (!key) {
    throw new MissingApiKeyError();
  }
  return key;
}

export interface ImageInput {
  mediaType: "image/png" | "image/jpeg" | "image/gif" | "image/webp";
  base64: string;
  label: string;
}

type Part =
  | { type: "text"; text: string }
  | { type: "image_url"; image_url: { url: string } };

interface ChatMessage {
  role: "system" | "user" | "assistant";
  content: string | Part[];
}

/** Pull the JSON object out of a reply that may wrap it in prose or a code fence. */
export function extractJson(text: string): unknown {
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const body = fenced ? fenced[1] : text;
  const start = body.indexOf("{");
  const end = body.lastIndexOf("}");
  if (start < 0 || end <= start) {
    throw new Error("the reply contained no JSON object");
  }
  return JSON.parse(body.slice(start, end + 1));
}

function schemaInstruction(schema: z.ZodType): string {
  return (
    "Reply with one JSON object only, no prose and no code fence. It must match this JSON Schema " +
    "exactly; every field is required (use an empty string or empty array when unknown):\n" +
    JSON.stringify(z.toJSONSchema(schema))
  );
}

export class LlmClient {
  private cfg: Settings;

  constructor(private apiKey: string) {
    this.cfg = settings();
    if (this.cfg.provider === "openrouter" && !this.cfg.model.endsWith(":free")) {
      throw new Error(
        `OpenRouter model "${this.cfg.model}" is not a free model. FlowQA only uses ids ending in ":free".`
      );
    }
  }

  /** Which provider and model a run used, for status messages. */
  get label(): string {
    return `${this.cfg.provider}:${this.cfg.model}`;
  }

  private async post(messages: ChatMessage[], jsonMode: boolean): Promise<string> {
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (this.apiKey) {
      headers.Authorization = `Bearer ${this.apiKey}`;
    }
    const body: Record<string, unknown> = {
      model: this.cfg.model,
      messages,
      temperature: 0.2,
      max_tokens: 8000,
    };
    if (jsonMode) {
      body.response_format = { type: "json_object" };
    }

    let res: Response;
    try {
      res = await fetch(`${this.cfg.baseUrl}/chat/completions`, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(180_000),
      });
    } catch (e) {
      if (this.cfg.provider === "ollama") {
        throw new Error(
          `Could not reach Ollama at ${this.cfg.baseUrl}. Start it and pull the model: ollama pull ${this.cfg.model}`
        );
      }
      throw new Error(`Could not reach ${this.cfg.provider}: ${(e as Error).message}`);
    }

    const raw = await res.text();
    if (!res.ok) {
      const err = new Error(
        res.status === 429
          ? `${this.cfg.provider} free quota or rate limit reached. Wait a minute or switch flowqa.provider.`
          : res.status === 401 || res.status === 403
            ? `${this.cfg.provider} rejected the API key. Run "FlowQA: Set Free LLM API Key".`
            : `${this.cfg.provider} returned HTTP ${res.status}: ${raw.slice(0, 300)}`
      ) as Error & { status?: number };
      err.status = res.status;
      throw err;
    }
    const data = JSON.parse(raw);
    const text: string | undefined = data?.choices?.[0]?.message?.content;
    if (!text) {
      throw new Error(`${this.cfg.provider} returned an empty reply.`);
    }
    return text;
  }

  /**
   * One structured call: ask for JSON matching the schema, validate it with zod, and on a
   * bad reply ask once more with the validation error. Free models drift from schemas more
   * often than frontier ones, so the repair turn matters.
   */
  private async structured<T>(
    system: string,
    user: string | Part[],
    schema: z.ZodType<T>
  ): Promise<T> {
    const messages: ChatMessage[] = [
      { role: "system", content: `${system}\n\n${schemaInstruction(schema)}` },
      { role: "user", content: user },
    ];

    let jsonMode = true;
    for (let attempt = 0; attempt < 2; attempt++) {
      let text: string;
      try {
        text = await this.post(messages, jsonMode);
      } catch (e) {
        // Some free models reject response_format; retry the same turn without it.
        if (jsonMode && (e as { status?: number }).status === 400) {
          jsonMode = false;
          text = await this.post(messages, false);
        } else {
          throw e;
        }
      }

      let problem: string;
      try {
        const parsed = schema.safeParse(extractJson(text));
        if (parsed.success) {
          return parsed.data;
        }
        problem = z.prettifyError(parsed.error);
      } catch (e) {
        problem = (e as Error).message;
      }
      messages.push(
        { role: "assistant", content: text },
        {
          role: "user",
          content: `That reply did not match the schema:\n${problem}\nReply again with the corrected JSON object only.`,
        }
      );
    }
    throw new Error(`${this.label} did not return valid JSON after a retry.`);
  }

  /**
   * Analyze one batch of screens. `known` is the ids already in the graph, so the
   * model reuses them instead of emitting near-duplicates we then have to merge.
   */
  async analyzeScreens(opts: {
    images: ImageInput[];
    documents: { name: string; text: string }[];
    description: string;
    known: string[];
  }): Promise<ParsedGraph> {
    const content: Part[] = [];

    if (opts.description) {
      content.push({
        type: "text",
        text: `Application description from the tester:\n${opts.description}`,
      });
    }
    for (const doc of opts.documents) {
      content.push({ type: "text", text: `--- Documentation: ${doc.name} ---\n${doc.text}` });
    }
    for (const img of opts.images) {
      content.push({ type: "text", text: `Screen: ${img.label}` });
      content.push({
        type: "image_url",
        image_url: { url: `data:${img.mediaType};base64,${img.base64}` },
      });
    }
    if (opts.known.length) {
      content.push({
        type: "text",
        text:
          "Nodes already in the graph. Reuse these exact ids where a screen matches, " +
          `and connect your new nodes to them:\n${opts.known.join(", ")}`,
      });
    }
    content.push({ type: "text", text: "Produce the workflow graph for this evidence as JSON." });

    try {
      return await this.structured(ANALYST_SYSTEM, content, GraphSchema);
    } catch (e) {
      if (opts.images.length && /HTTP 400/.test((e as Error).message)) {
        throw new Error(
          `${(e as Error).message}\nThe model "${this.cfg.model}" may not accept images. ` +
            "Pick a vision model (the Gemini default does) or scan text documents only."
        );
      }
      throw e;
    }
  }

  /** Scenarios for a single screen: small responses, and live per-node progress. */
  async generateScenariosForNode(
    graph: WorkflowGraph,
    node: WorkflowNode
  ): Promise<ParsedScenarios> {
    const context = {
      title: graph.title,
      nodes: graph.nodes.map((n) => ({ id: n.id, name: n.name, kind: n.kind })),
      edges: graph.edges,
    };
    return this.structured(
      TESTER_SYSTEM,
      `Workflow graph:\n${JSON.stringify(context)}\n\n` +
        "Target screen (write scenarios for this one only):\n" +
        `${JSON.stringify(node)}\n\n` +
        "Write the scenarios as JSON.",
      ScenarioSetSchema
    );
  }
}
