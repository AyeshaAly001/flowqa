import {
  WorkflowGraph,
  WorkflowNode,
  WorkflowEdge,
  emptyGraph,
} from "./types";

/**
 * Incremental graph builder.
 *
 * Both modes discover the same screen more than once — two screenshots of the
 * dashboard, or a crawl reaching /users from the nav and from a redirect. Merge
 * on a normalized key so those collapse into one node instead of a duplicate
 * that would fork every downstream path.
 */
export class GraphBuilder {
  private graph: WorkflowGraph;
  /** normalized name/url -> canonical node id */
  private index = new Map<string, string>();

  constructor(title: string, source: string) {
    this.graph = emptyGraph(title, source);
  }

  static from(graph: WorkflowGraph): GraphBuilder {
    const b = new GraphBuilder(graph.title, graph.source);
    b.graph = { ...graph, nodes: [...graph.nodes], edges: [...graph.edges] };
    for (const n of b.graph.nodes) {
      for (const k of keysFor(n)) {
        b.index.set(k, n.id);
      }
    }
    return b;
  }

  get current(): WorkflowGraph {
    return this.graph;
  }

  get nodeCount(): number {
    return this.graph.nodes.length;
  }

  /** Returns the canonical id — the new node's, or the existing one it merged into. */
  addNode(node: WorkflowNode): string {
    const hit = keysFor(node)
      .map((k) => this.index.get(k))
      .find((id): id is string => !!id);

    if (hit) {
      this.mergeInto(hit, node);
      for (const k of keysFor(node)) {
        this.index.set(k, hit);
      }
      return hit;
    }

    const id = this.uniqueId(node.id || slug(node.name));
    const stored: WorkflowNode = { ...node, id };
    this.graph.nodes.push(stored);
    for (const k of keysFor(stored)) {
      this.index.set(k, id);
    }
    return id;
  }

  addEdge(edge: WorkflowEdge): void {
    const from = this.resolve(edge.from);
    const to = this.resolve(edge.to);
    // Drop dangling edges rather than render arrows into nothing.
    if (!from || !to || from === to) {
      return;
    }
    const dupe = this.graph.edges.find(
      (e) => e.from === from && e.to === to && e.label === edge.label
    );
    if (dupe) {
      return;
    }
    this.graph.edges.push({ ...edge, from, to });
  }

  /** Resolve a raw id or screen name the model emitted to a real node id. */
  resolve(ref: string): string | undefined {
    if (!ref) {
      return undefined;
    }
    if (this.graph.nodes.some((n) => n.id === ref)) {
      return ref;
    }
    return this.index.get(norm(ref));
  }

  private mergeInto(id: string, incoming: WorkflowNode): void {
    const node = this.graph.nodes.find((n) => n.id === id);
    if (!node) {
      return;
    }
    if (!node.url && incoming.url) {
      node.url = incoming.url;
    }
    if (incoming.description.length > node.description.length) {
      node.description = incoming.description;
    }
    for (const el of incoming.elements) {
      const seen = node.elements.some(
        (e) => norm(e.name) === norm(el.name) && e.kind === el.kind
      );
      if (!seen) {
        node.elements.push(el);
      }
    }
    for (const p of incoming.preconditions) {
      if (!node.preconditions.some((q) => norm(q) === norm(p))) {
        node.preconditions.push(p);
      }
    }
  }

  private uniqueId(base: string): string {
    const root = base || "node";
    if (!this.graph.nodes.some((n) => n.id === root)) {
      return root;
    }
    let i = 2;
    while (this.graph.nodes.some((n) => n.id === `${root}-${i}`)) {
      i++;
    }
    return `${root}-${i}`;
  }
}

function keysFor(n: WorkflowNode): string[] {
  const keys = [norm(n.name)];
  if (n.url) {
    keys.push(norm(canonicalUrl(n.url)));
  }
  return keys;
}

function norm(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}

export function slug(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
}

/** Strip query/hash and trailing slash so /users?page=2 and /users/ are one screen. */
export function canonicalUrl(raw: string): string {
  try {
    const u = new URL(raw);
    const path = u.pathname.replace(/\/+$/, "") || "/";
    return `${u.origin}${path}`;
  } catch {
    return raw.split(/[?#]/)[0].replace(/\/+$/, "");
  }
}

/**
 * Assign each node a depth by BFS from the entry nodes, so the webview can lay
 * the graph out in columns instead of a pile.
 */
export function layerGraph(graph: WorkflowGraph): Map<string, number> {
  const depth = new Map<string, number>();
  const incoming = new Map<string, number>();
  for (const n of graph.nodes) {
    incoming.set(n.id, 0);
  }
  for (const e of graph.edges) {
    incoming.set(e.to, (incoming.get(e.to) ?? 0) + 1);
  }

  const roots = graph.nodes.filter((n) => (incoming.get(n.id) ?? 0) === 0);
  // Fully cyclic graph (login -> dashboard -> logout -> login): seed with the
  // first node so layout still runs.
  const queue = (roots.length ? roots : graph.nodes.slice(0, 1)).map((n) => n.id);
  for (const id of queue) {
    depth.set(id, 0);
  }

  const adjacency = new Map<string, string[]>();
  for (const e of graph.edges) {
    adjacency.set(e.from, [...(adjacency.get(e.from) ?? []), e.to]);
  }

  while (queue.length) {
    const id = queue.shift()!;
    const d = depth.get(id) ?? 0;
    for (const next of adjacency.get(id) ?? []) {
      if (!depth.has(next)) {
        depth.set(next, d + 1);
        queue.push(next);
      }
    }
  }

  // Anything unreachable (orphan screenshot) goes in its own trailing column.
  const max = Math.max(0, ...depth.values());
  for (const n of graph.nodes) {
    if (!depth.has(n.id)) {
      depth.set(n.id, max + 1);
    }
  }
  return depth;
}

/** Mermaid export — handy for pasting a workflow into a ticket or a README. */
export function toMermaid(graph: WorkflowGraph): string {
  const lines = ["flowchart TD"];
  const shape: Record<string, [string, string]> = {
    decision: ["{", "}"],
    validation: ["{{", "}}"],
    confirmation: ["([", "])"],
    action: ["[", "]"],
    form: ["[/", "/]"],
    page: ["[", "]"],
  };
  for (const n of graph.nodes) {
    const [open, close] = shape[n.kind] ?? ["[", "]"];
    lines.push(`  ${mid(n.id)}${open}"${esc(n.name)}"${close}`);
  }
  for (const e of graph.edges) {
    const label = [e.label, e.condition].filter(Boolean).join(" / ");
    lines.push(
      label
        ? `  ${mid(e.from)} -->|"${esc(label)}"| ${mid(e.to)}`
        : `  ${mid(e.from)} --> ${mid(e.to)}`
    );
  }
  return lines.join("\n");
}

function mid(id: string): string {
  return id.replace(/[^a-zA-Z0-9_]/g, "_");
}

function esc(s: string): string {
  return s.replace(/"/g, "'");
}
