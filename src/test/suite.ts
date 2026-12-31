import * as vscode from "vscode";
import * as fs from "fs";
import * as path from "path";

/**
 * Drives the extension inside a real VS Code extension host:
 * activate -> commands registered -> load sample -> export -> files on disk.
 * Invoked via `Code.exe --extensionTestsPath`.
 */

const lines: string[] = [];
let failures = 0;

function log(s: string) {
  lines.push(s);
  console.log(s);
}

function check(name: string, ok: boolean, detail = "") {
  if (!ok) {
    failures++;
  }
  log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`);
}

async function settle(ms: number) {
  await new Promise((r) => setTimeout(r, ms));
}

export async function run(): Promise<void> {
  const reportPath = process.env.FLOWQA_REPORT || "";
  try {
    await runChecks();
  } catch (err) {
    failures++;
    log(`FAIL  harness threw — ${err instanceof Error ? err.stack : String(err)}`);
  }

  lines.push(`\n${failures === 0 ? "ALL PASS" : `${failures} FAILURE(S)`}`);
  if (reportPath) {
    fs.writeFileSync(reportPath, lines.join("\n"), "utf8");
  }
  if (failures) {
    throw new Error(`${failures} check(s) failed`);
  }
}

async function runChecks(): Promise<void> {
  const folder = vscode.workspace.workspaceFolders?.[0];
  check("workspace folder open", !!folder, folder?.uri.fsPath);

  const ext = vscode.extensions.getExtension("flowqa.flowqa");
  check("extension discovered", !!ext);
  if (!ext) {
    return;
  }

  await ext.activate();
  check("extension activated", ext.isActive);

  const all = await vscode.commands.getCommands(true);
  const expected = [
    "flowqa.scanDocs",
    "flowqa.scanLive",
    "flowqa.generateTests",
    "flowqa.loadSample",
    "flowqa.setApiKey",
    "flowqa.clearGraph",
    "flowqa.exportGraph",
  ];
  for (const id of expected) {
    check(`command registered: ${id}`, all.includes(id));
  }

  // Open the sidebar so the webview view provider actually resolves.
  try {
    await vscode.commands.executeCommand("flowqa.graphView.focus");
    await settle(1200);
    check("sidebar view focusable", true);
  } catch (err) {
    check("sidebar view focusable", false, String(err));
  }

  // The no-API-key demo path.
  await vscode.commands.executeCommand("flowqa.loadSample");
  await settle(600);
  check("loadSample ran", true);

  // Graph -> writer, end to end through the real filesystem API.
  await vscode.commands.executeCommand("flowqa.exportGraph");
  await settle(1500);

  if (!folder) {
    return;
  }
  const out = path.join(folder.uri.fsPath, "flowqa-output");
  for (const f of ["workflow.json", "workflow.md", "workflow.mmd"]) {
    const p = path.join(out, f);
    check(`wrote ${f}`, fs.existsSync(p), fs.existsSync(p) ? `${fs.statSync(p).size} bytes` : "missing");
  }

  const jsonPath = path.join(out, "workflow.json");
  if (fs.existsSync(jsonPath)) {
    const graph = JSON.parse(fs.readFileSync(jsonPath, "utf8"));
    check("graph has 8 sample screens", graph.nodes?.length === 8, `got ${graph.nodes?.length}`);
    check("graph has 11 transitions", graph.edges?.length === 11, `got ${graph.edges?.length}`);
    check(
      "create-user carries its element inventory",
      graph.nodes.find((n: any) => n.id === "create-user")?.elements?.length === 6
    );
  }

  const mmd = path.join(out, "workflow.mmd");
  if (fs.existsSync(mmd)) {
    const text = fs.readFileSync(mmd, "utf8");
    check("mermaid starts with flowchart TD", text.startsWith("flowchart TD"));
    check(
      "mermaid renders the validation branch",
      text.includes("validate_user") && text.includes("validation failed")
    );
  }

  const md = path.join(out, "workflow.md");
  if (fs.existsSync(md)) {
    const text = fs.readFileSync(md, "utf8");
    check("workflow.md documents element validation", text.includes("email format, unique"));
    check("workflow.md lists transitions", text.includes("**Transitions**"));
  }

  // The active editor should be workflow.md after export.
  const active = vscode.window.activeTextEditor?.document.fileName ?? "";
  check("opened workflow.md in the editor", active.endsWith("workflow.md"), active);

  // Clearing must leave no graph behind.
  await vscode.commands.executeCommand("flowqa.clearGraph");
  await settle(400);
  check("clearGraph ran", true);
}
