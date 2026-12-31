import * as vscode from "vscode";
import { LlmClient, MissingApiKeyError, ensureApiKey } from "../core/llmClient";
import { GraphViewProvider } from "../webview/graphPanel";
import { TestPlan, TestScenario, WorkflowGraph } from "../core/types";
import { writePlan } from "../output/writer";
import { errText } from "./scanDocs";

/**
 * One request per screen. Keeps each response small, and lets the sidebar light
 * up the screen currently being written about.
 */
export async function generateTests(
  context: vscode.ExtensionContext,
  view: GraphViewProvider
): Promise<void> {
  const graph =
    view.currentGraph ??
    context.workspaceState.get<WorkflowGraph>("flowqa.graph");

  if (!graph || !graph.nodes.length) {
    const choice = await vscode.window.showWarningMessage(
      "No workflow to generate from yet.",
      "Scan screenshots",
      "Load sample"
    );
    if (choice === "Scan screenshots") {
      await vscode.commands.executeCommand("flowqa.scanDocs");
    } else if (choice === "Load sample") {
      await vscode.commands.executeCommand("flowqa.loadSample");
    }
    return;
  }

  const targets = await pickScreens(graph);
  if (!targets) {
    return;
  }

  let apiKey: string;
  try {
    apiKey = await ensureApiKey(context);
  } catch (e) {
    if (e instanceof MissingApiKeyError) {
      return;
    }
    throw e;
  }

  const client = new LlmClient(apiKey);
  const scenarios: TestScenario[] = [];

  view.reveal();
  view.clearLog();

  await vscode.window.withProgress(
    {
      location: vscode.ProgressLocation.Notification,
      title: "FlowQA: writing test cases",
      cancellable: true,
    },
    async (progress, token) => {
      for (let i = 0; i < targets.length; i++) {
        if (token.isCancellationRequested) {
          break;
        }
        const node = targets[i];
        progress.report({
          message: `${i + 1}/${targets.length} — ${node.name}`,
          increment: 100 / targets.length,
        });
        view.setActive([node.id]);
        view.setStatus(`Writing tests for ${node.name}…`, true);

        try {
          const result = await client.generateScenariosForNode(graph, node);
          scenarios.push(...result.scenarios);
          const cases = result.scenarios.reduce((n, s) => n + s.cases.length, 0);
          view.setStatus(
            `${node.name}: ${result.scenarios.length} scenarios, ${cases} cases`,
            true
          );
        } catch (err) {
          view.setStatus(`${node.name} failed: ${errText(err)}`, true);
          void vscode.window.showWarningMessage(
            `FlowQA: no tests for ${node.name} — ${errText(err)}`
          );
        }
      }
    }
  );

  view.setActive([]);

  if (!scenarios.length) {
    view.setStatus("No test cases generated.", false);
    return;
  }

  const plan: TestPlan = {
    graphTitle: graph.title,
    source: graph.source,
    scenarios,
    generatedAt: new Date().toISOString(),
  };

  const total = scenarios.reduce((n, s) => n + s.cases.length, 0);
  view.setStatus(`${scenarios.length} scenarios · ${total} test cases`, false);

  try {
    const files = await writePlan(plan, graph);
    const open = await vscode.window.showInformationMessage(
      `FlowQA wrote ${total} test cases across ${files.length} files.`,
      "Open test-cases.md",
      "Reveal in Explorer"
    );
    if (open === "Open test-cases.md") {
      const md = files.find((f) => f.label === "test-cases.md") ?? files[0];
      await vscode.window.showTextDocument(md.uri);
    } else if (open === "Reveal in Explorer") {
      await vscode.commands.executeCommand("revealInExplorer", files[0].uri);
    }
  } catch (err) {
    void vscode.window.showErrorMessage(`FlowQA: ${errText(err)}`);
  }
}

/** Let the user narrow the run — a 20-screen graph is a lot of requests. */
async function pickScreens(graph: WorkflowGraph) {
  const items = graph.nodes.map((n) => ({
    label: n.name,
    description: n.kind,
    detail: n.description || undefined,
    node: n,
    picked: true,
  }));

  const picked = await vscode.window.showQuickPick(items, {
    title: "Which screens should FlowQA write tests for?",
    canPickMany: true,
    ignoreFocusOut: true,
  });

  if (!picked) {
    return undefined;
  }
  if (!picked.length) {
    void vscode.window.showWarningMessage("FlowQA: no screens selected.");
    return undefined;
  }
  return picked.map((p) => p.node);
}
