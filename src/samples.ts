import { WorkflowGraph } from "./core/types";

/**
 * Demo fallback. Runs with no API key and no network, so the sidebar has
 * something real to show before anyone has typed a key.
 */
export const SAMPLE_GRAPH: WorkflowGraph = {
  title: "Admin Portal — User Management",
  source: "sample",
  generatedAt: "",
  nodes: [
    {
      id: "login",
      name: "Login",
      kind: "form",
      description: "Email and password sign-in with a remember-me option.",
      url: "/login",
      elements: [
        {
          name: "Email",
          kind: "input",
          selector: "#email",
          required: true,
          validation: "email format",
        },
        {
          name: "Password",
          kind: "input",
          selector: "#password",
          required: true,
          validation: "min 8 chars",
        },
        {
          name: "Remember me",
          kind: "checkbox",
          selector: "#remember",
          required: false,
          validation: "",
        },
        {
          name: "Sign in",
          kind: "button",
          selector: 'button[type="submit"]',
          required: false,
          validation: "",
        },
        {
          name: "Forgot password?",
          kind: "link",
          selector: "",
          required: false,
          validation: "",
        },
      ],
      preconditions: ["User is signed out"],
    },
    {
      id: "auth-check",
      name: "Credential check",
      kind: "validation",
      description:
        "Server validates the credentials. Locks the account after 5 failures.",
      url: "",
      elements: [],
      preconditions: ["Login form submitted"],
    },
    {
      id: "dashboard",
      name: "Dashboard",
      kind: "page",
      description: "Landing page after sign-in. Side navigation to each module.",
      url: "/dashboard",
      elements: [
        { name: "User Management", kind: "link", selector: 'a[href="/users"]', required: false, validation: "" },
        { name: "Reports", kind: "link", selector: 'a[href="/reports"]', required: false, validation: "" },
        { name: "Sign out", kind: "button", selector: "#logout", required: false, validation: "" },
      ],
      preconditions: ["Authenticated session"],
    },
    {
      id: "user-list",
      name: "User Management",
      kind: "page",
      description:
        "Paginated table of users with search, role filter, and row actions.",
      url: "/users",
      elements: [
        { name: "Search users", kind: "input", selector: "#q", required: false, validation: "" },
        { name: "Role filter", kind: "select", selector: "#role", required: false, validation: "" },
        { name: "Users table", kind: "table", selector: "table.users", required: false, validation: "" },
        { name: "Add User", kind: "button", selector: "#add-user", required: false, validation: "" },
      ],
      preconditions: ["Authenticated session", "Role has user:read permission"],
    },
    {
      id: "create-user",
      name: "Create User",
      kind: "form",
      description: "Modal form for adding a user to the organization.",
      url: "/users/new",
      elements: [
        { name: "Full name", kind: "input", selector: "#name", required: true, validation: "2-80 chars" },
        { name: "Email", kind: "input", selector: "#email", required: true, validation: "email format, unique" },
        { name: "Role", kind: "select", selector: "#role", required: true, validation: "one of admin, editor, viewer" },
        { name: "Send invite email", kind: "checkbox", selector: "#invite", required: false, validation: "" },
        { name: "Save", kind: "button", selector: "#save", required: false, validation: "" },
        { name: "Cancel", kind: "button", selector: "#cancel", required: false, validation: "" },
      ],
      preconditions: ["On User Management", "Role has user:create permission"],
    },
    {
      id: "validate-user",
      name: "Field validation",
      kind: "validation",
      description:
        "Required fields, email format, and a uniqueness check against existing users.",
      url: "",
      elements: [],
      preconditions: ["Create User form submitted"],
    },
    {
      id: "save-user",
      name: "Save user",
      kind: "action",
      description: "Persists the user and queues the invite email if requested.",
      url: "",
      elements: [],
      preconditions: ["Validation passed"],
    },
    {
      id: "confirmation",
      name: "Confirmation",
      kind: "confirmation",
      description:
        "Success toast, modal closes, and the new user appears at the top of the table.",
      url: "/users",
      elements: [
        { name: "Success toast", kind: "other", selector: ".toast-success", required: false, validation: "" },
      ],
      preconditions: ["User saved"],
    },
  ],
  edges: [
    { from: "login", to: "auth-check", label: "Submit credentials", condition: "" },
    { from: "auth-check", to: "dashboard", label: "Authenticate", condition: "credentials valid" },
    { from: "auth-check", to: "login", label: "Show error", condition: "credentials invalid" },
    { from: "dashboard", to: "user-list", label: "Open User Management", condition: "" },
    { from: "user-list", to: "create-user", label: "Click Add User", condition: "" },
    { from: "create-user", to: "validate-user", label: "Click Save", condition: "" },
    { from: "validate-user", to: "create-user", label: "Show field errors", condition: "validation failed" },
    { from: "validate-user", to: "save-user", label: "Submit to server", condition: "validation passed" },
    { from: "save-user", to: "confirmation", label: "Persist user", condition: "" },
    { from: "create-user", to: "user-list", label: "Click Cancel", condition: "" },
    { from: "confirmation", to: "user-list", label: "Dismiss toast", condition: "" },
  ],
};
