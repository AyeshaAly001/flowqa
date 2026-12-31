import * as vscode from "vscode";
import { TestPlan, TestScenario, WorkflowGraph } from "../core/types";
import { slug, toMermaid } from "../core/workflowGraph";

export interface WrittenFile {
  uri: vscode.Uri;
  label: string;
}

export function outputRoot(): vscode.Uri {
  const folder = vscode.workspace.workspaceFolders?.[0];
  if (!folder) {
    throw new Error(
      "Open a folder in VS Code first — FlowQA writes its output into the workspace."
    );
  }
  const dir = vscode.workspace
    .getConfiguration("flowqa")
    .get<string>("outputDir", "flowqa-output");
  return vscode.Uri.joinPath(folder.uri, dir);
}

async function write(uri: vscode.Uri, text: string): Promise<void> {
  await vscode.workspace.fs.createDirectory(
    uri.with({ path: uri.path.split("/").slice(0, -1).join("/") })
  );
  await vscode.workspace.fs.writeFile(uri, Buffer.from(text, "utf8"));
}

export async function writeGraph(graph: WorkflowGraph): Promise<WrittenFile[]> {
  const root = outputRoot();
  const files: WrittenFile[] = [];

  const json = vscode.Uri.joinPath(root, "workflow.json");
  await write(json, JSON.stringify(graph, null, 2));
  files.push({ uri: json, label: "workflow.json" });

  const mmd = vscode.Uri.joinPath(root, "workflow.mmd");
  await write(mmd, toMermaid(graph));
  files.push({ uri: mmd, label: "workflow.mmd" });

  const md = vscode.Uri.joinPath(root, "workflow.md");
  await write(md, graphMarkdown(graph));
  files.push({ uri: md, label: "workflow.md" });

  return files;
}

export async function writePlan(
  plan: TestPlan,
  graph: WorkflowGraph
): Promise<WrittenFile[]> {
  const root = outputRoot();
  const formats = vscode.workspace
    .getConfiguration("flowqa")
    .get<string[]>("formats", ["markdown", "gherkin", "playwright"]);
  const files: WrittenFile[] = [];

  if (formats.includes("markdown")) {
    const uri = vscode.Uri.joinPath(root, "test-cases.md");
    await write(uri, planMarkdown(plan));
    files.push({ uri, label: "test-cases.md" });
  }

  if (formats.includes("gherkin")) {
    // One feature file per screen: matches how QA teams actually split suites.
    const byScreen = groupByScreen(plan);
    for (const [screen, scenarios] of byScreen) {
      const uri = vscode.Uri.joinPath(root, "features", `${slug(screen)}.feature`);
      await write(uri, gherkin(screen, scenarios, graph));
      files.push({ uri, label: `features/${slug(screen)}.feature` });
    }
  }

  if (formats.includes("playwright")) {
    const byScreen = groupByScreen(plan);
    for (const [screen, scenarios] of byScreen) {
      const uri = vscode.Uri.joinPath(root, "tests", `${slug(screen)}.spec.ts`);
      await write(uri, playwrightSpec(screen, scenarios));
      files.push({ uri, label: `tests/${slug(screen)}.spec.ts` });
    }
  }

  const json = vscode.Uri.joinPath(root, "test-plan.json");
  await write(json, JSON.stringify(plan, null, 2));
  files.push({ uri: json, label: "test-plan.json" });

  return files;
}

function groupByScreen(plan: TestPlan): Map<string, TestScenario[]> {
  const out = new Map<string, TestScenario[]>();
  for (const s of plan.scenarios) {
    const screen = s.path[s.path.length - 1] || "workflow";
    out.set(screen, [...(out.get(screen) ?? []), s]);
  }
  return out;
}

/* --------------------------- markdown --------------------------- */

function graphMarkdown(graph: WorkflowGraph): string {
  const lines: string[] = [
    `# ${graph.title} — workflow`,
    "",
    `Source: \`${graph.source}\`  `,
    `Generated: ${graph.generatedAt}`,
    "",
    "```mermaid",
    toMermaid(graph),
    "```",
    "",
    "## Screens",
    "",
  ];

  for (const n of graph.nodes) {
    lines.push(`### ${n.name}  \`${n.id}\``);
    lines.push("");
    lines.push(`**Type:** ${n.kind}${n.url ? `  ·  **Route:** \`${n.url}\`` : ""}`);
    if (n.description) {
      lines.push("", n.description);
    }
    if (n.preconditions.length) {
      lines.push("", "**Preconditions**", "");
      for (const p of n.preconditions) {
        lines.push(`- ${p}`);
      }
    }
    if (n.elements.length) {
      lines.push("", "| Element | Type | Required | Validation |", "|---|---|---|---|");
      for (const e of n.elements) {
        lines.push(
          `| ${e.name} | ${e.kind} | ${e.required ? "yes" : "no"} | ${
            e.validation || "—"
          } |`
        );
      }
    }
    const out = graph.edges.filter((e) => e.from === n.id);
    if (out.length) {
      lines.push("", "**Transitions**", "");
      for (const e of out) {
        const to = graph.nodes.find((x) => x.id === e.to)?.name ?? e.to;
        lines.push(
          `- ${e.label} → **${to}**${e.condition ? ` _(when ${e.condition})_` : ""}`
        );
      }
    }
    lines.push("");
  }

  return lines.join("\n");
}

function planMarkdown(plan: TestPlan): string {
  const total = plan.scenarios.reduce((n, s) => n + s.cases.length, 0);
  const lines: string[] = [
    `# ${plan.graphTitle} — test cases`,
    "",
    `${plan.scenarios.length} scenarios · ${total} test cases  `,
    `Generated: ${plan.generatedAt}`,
    "",
    "## Coverage",
    "",
    "| Type | Scenarios | Cases |",
    "|---|---|---|",
  ];

  const types = new Map<string, { s: number; c: number }>();
  for (const s of plan.scenarios) {
    const e = types.get(s.type) ?? { s: 0, c: 0 };
    types.set(s.type, { s: e.s + 1, c: e.c + s.cases.length });
  }
  for (const [type, n] of types) {
    lines.push(`| ${type} | ${n.s} | ${n.c} |`);
  }
  lines.push("");

  for (const s of plan.scenarios) {
    lines.push(`## ${s.id} — ${s.title}`);
    lines.push("");
    lines.push(`**Type:** ${s.type}  ·  **Priority:** ${s.priority}`);
    if (s.path.length) {
      lines.push(`**Path:** ${s.path.join(" → ")}`);
    }
    lines.push("");

    for (const c of s.cases) {
      lines.push(`### ${c.id} — ${c.title}`);
      lines.push("");
      if (c.preconditions.length) {
        lines.push("**Preconditions:**");
        for (const p of c.preconditions) {
          lines.push(`- ${p}`);
        }
        lines.push("");
      }
      if (c.testData) {
        lines.push(`**Test data:** ${c.testData}`, "");
      }
      lines.push("| # | Action | Expected |", "|---|---|---|");
      c.steps.forEach((step, i) => {
        lines.push(
          `| ${i + 1} | ${cell(step.action)} | ${cell(step.expected)} |`
        );
      });
      lines.push("");
      lines.push(`**Result:** ${c.expectedResult}`);
      if (c.tags.length) {
        lines.push("", `\`${c.tags.join("` `")}\``);
      }
      lines.push("");
    }
  }

  return lines.join("\n");
}

function cell(s: string): string {
  return s.replace(/\|/g, "\\|").replace(/\n+/g, " ");
}

/* --------------------------- gherkin ---------------------------- */

function gherkin(
  screen: string,
  scenarios: TestScenario[],
  graph: WorkflowGraph
): string {
  const name = graph.nodes.find((n) => n.id === screen)?.name ?? screen;
  const lines = [`Feature: ${name}`, ""];

  const node = graph.nodes.find((n) => n.id === screen);
  if (node?.description) {
    lines.push(`  ${node.description}`, "");
  }

  for (const s of scenarios) {
    for (const c of s.cases) {
      lines.push(`  @${s.type} @${s.priority.toLowerCase()} @${slug(screen)}`);
      lines.push(`  Scenario: ${c.title}`);
      for (const p of c.preconditions) {
        lines.push(`    Given ${lower(p)}`);
      }
      c.steps.forEach((step, i) => {
        lines.push(`    ${i === 0 ? "When" : "And"} ${lower(step.action)}`);
        lines.push(`    Then ${lower(step.expected)}`);
      });
      if (c.expectedResult) {
        lines.push(`    And ${lower(c.expectedResult)}`);
      }
      lines.push("");
    }
  }

  return lines.join("\n");
}

function lower(s: string): string {
  const t = s.trim().replace(/\.$/, "");
  return t.charAt(0).toLowerCase() + t.slice(1);
}

/* -------------------------- playwright -------------------------- */

function playwrightSpec(screen: string, scenarios: TestScenario[]): string {
  const lines = [
    `import { test, expect } from "@playwright/test";`,
    "",
    `// Generated by FlowQA. Steps are the intent; fill in the selectors and`,
    `// assertions for your app, then delete this comment.`,
    "",
    `test.describe("${esc(screen)}", () => {`,
  ];

  for (const s of scenarios) {
    for (const c of s.cases) {
      lines.push("");
      lines.push(`  test("${esc(c.id)} ${esc(c.title)}", async ({ page }) => {`);
      if (c.preconditions.length) {
        lines.push(`    // Preconditions:`);
        for (const p of c.preconditions) {
          lines.push(`    //   - ${esc(p)}`);
        }
      }
      if (c.testData) {
        lines.push(`    // Test data: ${esc(c.testData)}`);
      }
      for (const step of c.steps) {
        lines.push("");
        lines.push(`    // ${esc(step.action)}`);
        lines.push(`    // expect: ${esc(step.expected)}`);
        lines.push(`    // TODO: implement`);
      }
      lines.push("");
      lines.push(`    // Result: ${esc(c.expectedResult)}`);
      lines.push(`    expect(true, "unimplemented FlowQA step").toBe(false);`);
      lines.push(`  });`);
    }
  }

  lines.push(`});`, "");
  return lines.join("\n");
}

function esc(s: string): string {
  return s.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\r?\n/g, " ");
}
