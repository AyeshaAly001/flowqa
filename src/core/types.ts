/** Shared data model. The graph is the contract between every mode and the UI. */

export type NodeKind =
  | "page"
  | "action"
  | "form"
  | "validation"
  | "decision"
  | "confirmation";

export type ElementKind =
  | "input"
  | "button"
  | "link"
  | "select"
  | "checkbox"
  | "radio"
  | "table"
  | "other";

export interface UIElement {
  name: string;
  kind: ElementKind;
  /** Selector when known (live crawl); empty string from screenshots. */
  selector: string;
  required: boolean;
  /** e.g. "email format", "8-64 chars", "" when none observed. */
  validation: string;
}

export interface WorkflowNode {
  id: string;
  name: string;
  kind: NodeKind;
  description: string;
  url: string;
  elements: UIElement[];
  /** What must already be true to reach this screen. */
  preconditions: string[];
}

export interface WorkflowEdge {
  from: string;
  to: string;
  /** The user action that traverses this edge, e.g. "Submit valid credentials". */
  label: string;
  /** Guard on the transition, e.g. "credentials valid". Empty when unconditional. */
  condition: string;
}

export interface WorkflowGraph {
  title: string;
  /** Where this came from: a folder path, a URL, or "sample". */
  source: string;
  nodes: WorkflowNode[];
  edges: WorkflowEdge[];
  generatedAt: string;
}

export type ScenarioType =
  | "happy-path"
  | "negative"
  | "edge-case"
  | "boundary"
  | "security"
  | "accessibility";

export type Priority = "P0" | "P1" | "P2";

export interface TestStep {
  action: string;
  expected: string;
}

export interface TestCase {
  id: string;
  title: string;
  preconditions: string[];
  steps: TestStep[];
  testData: string;
  expectedResult: string;
  tags: string[];
}

export interface TestScenario {
  id: string;
  title: string;
  type: ScenarioType;
  priority: Priority;
  /** Node ids traversed, in order. */
  path: string[];
  cases: TestCase[];
}

export interface TestPlan {
  graphTitle: string;
  source: string;
  scenarios: TestScenario[];
  generatedAt: string;
}

export function emptyGraph(title = "Untitled workflow", source = ""): WorkflowGraph {
  return { title, source, nodes: [], edges: [], generatedAt: new Date().toISOString() };
}
