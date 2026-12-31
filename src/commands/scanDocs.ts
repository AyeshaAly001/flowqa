import * as vscode from "vscode";
import {
  LlmClient,
  ImageInput,
  MissingApiKeyError,
  ensureApiKey,
} from "../core/llmClient";
import { GraphBuilder } from "../core/workflowGraph";
import { GraphViewProvider } from "../webview/graphPanel";
import { WorkflowGraph } from "../core/types";
import { writeGraph } from "../output/writer";

/** Screens per request. Small enough to stay responsive, big enough to see links. */
const BATCH = 5;
/** The API caps images at 5MB; leave headroom for the base64 expansion. */
const MAX_IMAGE_BYTES = 3_500_000;

const IMAGE_TYPES: Record<string, ImageInput["mediaType"]> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
};

const DOC_EXTS = [".md", ".txt", ".markdown"];

export async function scanDocs(
  context: vscode.ExtensionContext,
  view: GraphViewProvider,
  folderArg?: vscode.Uri
): Promise<void> {
  const folder = folderArg ?? (await pickFolder());
  if (!folder) {
    return;
  }

  const { images, documents } = await collect(folder);
  if (!images.length && !documents.length) {
    void vscode.window.showWarningMessage(
      "No screenshots or docs found in that folder (looked for png, jpg, gif, webp, md, txt)."
    );
    return;
  }

  const description =
    (await vscode.window.showInputBox({
      title: "What is this application?",
      prompt:
        "Optional. One line of context sharpens the analysis — e.g. 'Admin portal for a bank, user management module'.",
      placeHolder: "Admin portal — user management module",
      ignoreFocusOut: true,
    })) ?? "";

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
  const builder = new GraphBuilder(
    folder.path.split("/").pop() || "Workflow",
    folder.fsPath
  );

  view.reveal();
  view.clearLog();
  view.setStatus(
    `Reading ${images.length} screens and ${documents.length} docs…`,
    true
  );

  const batches: ImageInput[][] = [];
  for (let i = 0; i < images.length; i += BATCH) {
    batches.push(images.slice(i, i + BATCH));
  }
  // Docs-only input still deserves one pass.
  if (!batches.length) {
    batches.push([]);
  }

  await vscode.window.withProgress(
    {
      location: vscode.ProgressLocation.Notification,
      title: "FlowQA: mapping workflow",
      cancellable: true,
    },
    async (progress, token) => {
      for (let i = 0; i < batches.length; i++) {
        if (token.isCancellationRequested) {
          break;
        }
        const batch = batches[i];
        const names = batch.map((b) => b.label).join(", ");
        const message = batch.length
          ? `Analyzing ${names}`
          : "Analyzing documentation";

        progress.report({
          message: `${i + 1}/${batches.length} — ${message}`,
          increment: 100 / batches.length,
        });
        view.setStatus(message + "…", true);

        try {
          const result = await client.analyzeScreens({
            images: batch,
            // Send docs with the first batch only; they are global context and
            // resending them would just burn tokens.
            documents: i === 0 ? documents : [],
            description,
            known: builder.current.nodes.map((n) => `${n.id} (${n.name})`),
          });

          if (i === 0 && result.title) {
            builder.current.title = result.title;
          }

          const fresh: string[] = [];
          for (const node of result.nodes) {
            const before = builder.nodeCount;
            const id = builder.addNode({ ...node });
            if (builder.nodeCount > before) {
              fresh.push(id);
            }
          }
          for (const edge of result.edges) {
            builder.addEdge(edge);
          }

          view.setGraph(builder.current);
          view.setActive(fresh);
          view.setStatus(
            `Found ${builder.nodeCount} screens so far` +
              (fresh.length ? ` (+${fresh.length} new)` : ""),
            true
          );
        } catch (err) {
          // One bad batch should not lose the screens already mapped.
          view.setStatus(`Batch ${i + 1} failed: ${errText(err)}`, true);
          void vscode.window.showWarningMessage(
            `FlowQA: batch ${i + 1} failed — ${errText(err)}`
          );
        }
      }
    }
  );

  await finish(context, view, builder.current);
}

export async function finish(
  context: vscode.ExtensionContext,
  view: GraphViewProvider,
  graph: WorkflowGraph
): Promise<void> {
  graph.generatedAt = new Date().toISOString();
  view.setGraph(graph);
  view.setActive([]);
  await context.workspaceState.update("flowqa.graph", graph);

  if (!graph.nodes.length) {
    view.setStatus("No screens identified.", false);
    return;
  }

  view.setStatus(
    `${graph.nodes.length} screens · ${graph.edges.length} transitions`,
    false
  );

  try {
    const files = await writeGraph(graph);
    const open = await vscode.window.showInformationMessage(
      `FlowQA mapped ${graph.nodes.length} screens. Generate test cases next?`,
      "Generate test cases",
      "Open workflow.md"
    );
    if (open === "Generate test cases") {
      await vscode.commands.executeCommand("flowqa.generateTests");
    } else if (open === "Open workflow.md") {
      const md = files.find((f) => f.label === "workflow.md");
      if (md) {
        await vscode.window.showTextDocument(md.uri);
      }
    }
  } catch (err) {
    // No workspace open, most likely — the graph still lives in the sidebar.
    void vscode.window.showWarningMessage(`FlowQA: ${errText(err)}`);
  }
}

async function pickFolder(): Promise<vscode.Uri | undefined> {
  const picked = await vscode.window.showOpenDialog({
    canSelectFolders: true,
    canSelectFiles: false,
    canSelectMany: false,
    openLabel: "Scan this folder",
    title: "Folder of screenshots and/or documentation",
    defaultUri: vscode.workspace.workspaceFolders?.[0]?.uri,
  });
  return picked?.[0];
}

async function collect(folder: vscode.Uri): Promise<{
  images: ImageInput[];
  documents: { name: string; text: string }[];
}> {
  const entries = await vscode.workspace.fs.readDirectory(folder);
  // Sort by name: screenshot folders are almost always numbered in flow order,
  // and that ordering is real evidence about the workflow.
  entries.sort((a, b) => a[0].localeCompare(b[0], undefined, { numeric: true }));

  const images: ImageInput[] = [];
  const documents: { name: string; text: string }[] = [];

  for (const [name, kind] of entries) {
    if (kind !== vscode.FileType.File) {
      continue;
    }
    const ext = name.slice(name.lastIndexOf(".")).toLowerCase();
    const uri = vscode.Uri.joinPath(folder, name);

    if (IMAGE_TYPES[ext]) {
      const bytes = await vscode.workspace.fs.readFile(uri);
      if (bytes.byteLength > MAX_IMAGE_BYTES) {
        void vscode.window.showWarningMessage(
          `FlowQA skipped ${name} — larger than 3.5 MB.`
        );
        continue;
      }
      images.push({
        mediaType: IMAGE_TYPES[ext],
        base64: Buffer.from(bytes).toString("base64"),
        label: name,
      });
    } else if (DOC_EXTS.includes(ext)) {
      const bytes = await vscode.workspace.fs.readFile(uri);
      documents.push({ name, text: Buffer.from(bytes).toString("utf8") });
    }
  }

  return { images, documents };
}

export function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
