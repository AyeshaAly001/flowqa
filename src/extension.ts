import * as vscode from "vscode";
import { GraphViewProvider } from "./webview/graphPanel";
import { scanDocs, errText } from "./commands/scanDocs";
import { scanLive } from "./commands/scanLive";
import { generateTests } from "./commands/generateTests";
import { promptForApiKey } from "./core/llmClient";
import { WorkflowGraph } from "./core/types";
import { writeGraph } from "./output/writer";
import { SAMPLE_GRAPH } from "./samples";

export function activate(context: vscode.ExtensionContext): void {
  const view = new GraphViewProvider(context.extensionUri);

  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider(GraphViewProvider.viewType, view, {
      webviewOptions: { retainContextWhenHidden: true },
    })
  );

  // Restore the last graph so reopening the window doesn't lose a scan.
  const saved = context.workspaceState.get<WorkflowGraph>("flowqa.graph");
  if (saved) {
    view.setGraph(saved);
    view.setStatus(
      `${saved.nodes.length} screens · ${saved.edges.length} transitions`,
      false
    );
  }

  const register = (id: string, fn: (...args: any[]) => Promise<void> | void) =>
    context.subscriptions.push(
      vscode.commands.registerCommand(id, async (...args: any[]) => {
        try {
          await fn(...args);
        } catch (err) {
          view.setStatus(`Failed: ${errText(err)}`, false);
          void vscode.window.showErrorMessage(`FlowQA: ${errText(err)}`);
        }
      })
    );

  register("flowqa.scanDocs", (folder?: vscode.Uri) =>
    scanDocs(context, view, folder)
  );

  register("flowqa.scanLive", () => scanLive(context, view));

  register("flowqa.generateTests", () => generateTests(context, view));

  register("flowqa.setApiKey", async () => {
    const key = await promptForApiKey(context);
    if (key) {
      void vscode.window.showInformationMessage("FlowQA: API key saved.");
    }
  });

  register("flowqa.clearGraph", async () => {
    await context.workspaceState.update("flowqa.graph", undefined);
    view.clearLog();
    view.setGraph(undefined);
    view.setStatus("", false);
  });

  register("flowqa.loadSample", async () => {
    const graph: WorkflowGraph = {
      ...SAMPLE_GRAPH,
      generatedAt: new Date().toISOString(),
    };
    await context.workspaceState.update("flowqa.graph", graph);
    view.reveal();
    view.clearLog();
    view.setGraph(graph);
    view.setStatus(
      `Sample loaded — ${graph.nodes.length} screens · ${graph.edges.length} transitions`,
      false
    );
  });

  register("flowqa.exportGraph", async () => {
    const graph =
      view.currentGraph ?? context.workspaceState.get<WorkflowGraph>("flowqa.graph");
    if (!graph) {
      void vscode.window.showWarningMessage("FlowQA: nothing to export yet.");
      return;
    }
    const files = await writeGraph(graph);
    const md = files.find((f) => f.label === "workflow.md");
    if (md) {
      await vscode.window.showTextDocument(md.uri);
    }
  });

  // Demo / smoke-test hook: opens the sidebar with the sample graph already in
  // it, so a run can be driven without touching the keyboard.
  if (process.env.FLOWQA_AUTODEMO === "1") {
    void vscode.commands.executeCommand("flowqa.loadSample");
  }
}

export function deactivate(): void {
  // Nothing to tear down: the browser is closed in scanLive's finally block.
}
