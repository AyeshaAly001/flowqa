import * as vscode from "vscode";
import { WorkflowGraph, WorkflowNode } from "../core/types";
import { layerGraph } from "../core/workflowGraph";

interface LaidOutNode extends WorkflowNode {
  layer: number;
  row: number;
}

/**
 * Sidebar view. Owns the live graph state so a scan can stream discoveries into
 * it while the user watches: that streaming is the whole demo.
 */
export class GraphViewProvider implements vscode.WebviewViewProvider {
  public static readonly viewType = "flowqa.graphView";

  private view?: vscode.WebviewView;
  private graph?: WorkflowGraph;
  private status = "";
  private busy = false;
  private activeNodes = new Set<string>();
  private log: string[] = [];

  constructor(private readonly extensionUri: vscode.Uri) {}

  resolveWebviewView(view: vscode.WebviewView): void {
    this.view = view;
    view.webview.options = {
      enableScripts: true,
      localResourceRoots: [vscode.Uri.joinPath(this.extensionUri, "media")],
    };
    view.webview.html = this.html(view.webview);

    view.webview.onDidReceiveMessage((msg) => {
      if (msg?.type === "ready") {
        this.render();
      } else if (msg?.type === "command" && typeof msg.command === "string") {
        // Only FlowQA commands — the webview must not be able to run arbitrary ones.
        if (msg.command.startsWith("flowqa.")) {
          void vscode.commands.executeCommand(msg.command);
        }
      }
    });

    // The webview is torn down when hidden; repaint whatever we already have.
    view.onDidChangeVisibility(() => {
      if (view.visible) {
        this.render();
      }
    });
  }

  get currentGraph(): WorkflowGraph | undefined {
    return this.graph;
  }

  setGraph(graph: WorkflowGraph | undefined): void {
    this.graph = graph;
    this.activeNodes.clear();
    this.render();
  }

  setStatus(text: string, busy = this.busy): void {
    this.status = text;
    this.busy = busy;
    if (text) {
      this.log.push(text);
      this.log = this.log.slice(-40);
    }
    this.post({ type: "status", status: text, busy, log: this.log });
  }

  /** Highlight nodes currently being worked on. Empty array clears. */
  setActive(ids: string[]): void {
    this.activeNodes = new Set(ids);
    this.post({ type: "active", ids });
  }

  clearLog(): void {
    this.log = [];
  }

  reveal(): void {
    void vscode.commands.executeCommand("flowqa.graphView.focus");
  }

  private render(): void {
    this.post({
      type: "graph",
      graph: this.graph ? layout(this.graph) : undefined,
      status: this.status,
      busy: this.busy,
      log: this.log,
      active: [...this.activeNodes],
    });
  }

  private post(message: unknown): void {
    void this.view?.webview.postMessage(message);
  }

  private html(webview: vscode.Webview): string {
    const nonce = makeNonce();
    const uri = (file: string) =>
      webview.asWebviewUri(vscode.Uri.joinPath(this.extensionUri, "media", file));

    return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src ${webview.cspSource} data:; style-src ${webview.cspSource}; script-src 'nonce-${nonce}';">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<link href="${uri("graph.css")}" rel="stylesheet">
<title>FlowQA</title>
</head>
<body>
  <div id="status" class="status"></div>

  <div id="empty" class="empty">
    <h2>No workflow yet</h2>
    <p>Give FlowQA screenshots, docs, or a live URL and it will map the app's workflow, then write the tests.</p>
    <button class="primary" data-command="flowqa.scanDocs">Scan screenshots / docs</button>
    <button data-command="flowqa.scanLive">Scan live site</button>
    <button data-command="flowqa.loadSample">Load sample workflow</button>
  </div>

  <div id="graph" class="graph" hidden>
    <div class="toolbar">
      <span id="title" class="title"></span>
      <span id="counts" class="counts"></span>
    </div>
    <div id="canvas" class="canvas">
      <svg id="edges" class="edges"></svg>
      <div id="nodes" class="nodes"></div>
    </div>
    <div id="detail" class="detail" hidden></div>
    <div class="actions">
      <button class="primary" data-command="flowqa.generateTests">Generate test cases</button>
      <button data-command="flowqa.exportGraph">Export</button>
    </div>
  </div>

  <details id="logbox" class="logbox" hidden>
    <summary>Activity</summary>
    <pre id="log"></pre>
  </details>

<script nonce="${nonce}" src="${uri("graph.js")}"></script>
</body>
</html>`;
  }
}

/** Assign each node a column (BFS depth) and a row within that column. */
function layout(graph: WorkflowGraph): WorkflowGraph & { nodes: LaidOutNode[] } {
  const depth = layerGraph(graph);
  const perLayer = new Map<number, number>();
  const nodes: LaidOutNode[] = graph.nodes.map((n) => {
    const layer = depth.get(n.id) ?? 0;
    const row = perLayer.get(layer) ?? 0;
    perLayer.set(layer, row + 1);
    return { ...n, layer, row };
  });
  return { ...graph, nodes };
}

function makeNonce(): string {
  const chars =
    "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
  let out = "";
  for (let i = 0; i < 32; i++) {
    out += chars.charAt(Math.floor(Math.random() * chars.length));
  }
  return out;
}
