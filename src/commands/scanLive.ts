import * as vscode from "vscode";
import {
  LlmClient,
  ImageInput,
  MissingApiKeyError,
  ensureApiKey,
} from "../core/llmClient";
import { GraphBuilder, canonicalUrl, slug } from "../core/workflowGraph";
import { GraphViewProvider } from "../webview/graphPanel";
import { UIElement } from "../core/types";
import { errText, finish } from "./scanDocs";

interface CrawledPage {
  url: string;
  title: string;
  elements: UIElement[];
  links: { text: string; href: string }[];
  screenshot?: ImageInput;
  fromUrl?: string;
  viaText?: string;
}

/**
 * Live mode. Playwright drives a visible browser while the sidebar narrates what
 * it finds, then the model turns the raw crawl into an actual workflow.
 */
export async function scanLive(
  context: vscode.ExtensionContext,
  view: GraphViewProvider
): Promise<void> {
  const playwright = await loadPlaywright();
  if (!playwright) {
    return;
  }

  const startUrl = await vscode.window.showInputBox({
    title: "Site to scan",
    prompt: "FlowQA will crawl from here and map what it reaches.",
    placeHolder: "https://demo.example.com/login",
    ignoreFocusOut: true,
    validateInput: (v) =>
      /^https?:\/\/.+/.test(v.trim()) ? undefined : "Enter a full http(s) URL.",
  });
  if (!startUrl) {
    return;
  }

  const wantsLogin = await vscode.window.showQuickPick(
    [
      { label: "No login", value: false },
      { label: "Log in first", value: true, description: "Fills the first username/password form it finds" },
    ],
    { title: "Does the crawl need to authenticate?", ignoreFocusOut: true }
  );
  if (!wantsLogin) {
    return;
  }

  let credentials: { username: string; password: string } | undefined;
  if (wantsLogin.value) {
    const username = await vscode.window.showInputBox({
      title: "Username / email",
      ignoreFocusOut: true,
    });
    if (!username) {
      return;
    }
    const password = await vscode.window.showInputBox({
      title: "Password",
      password: true,
      ignoreFocusOut: true,
      prompt: "Used for this crawl only. Never written to disk.",
    });
    if (!password) {
      return;
    }
    credentials = { username, password };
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

  const cfg = vscode.workspace.getConfiguration("flowqa");
  const maxPages = cfg.get<number>("liveCrawl.maxPages", 12);
  const headless = cfg.get<boolean>("liveCrawl.headless", false);

  const origin = new URL(startUrl).origin;
  const builder = new GraphBuilder(new URL(startUrl).hostname, startUrl);
  const pages: CrawledPage[] = [];

  view.reveal();
  view.clearLog();
  view.setStatus("Launching browser…", true);

  const browser = await playwright.chromium.launch({ headless });

  try {
    await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: "FlowQA: crawling site",
        cancellable: true,
      },
      async (progress, token) => {
        const ctx = await browser.newContext({
          viewport: { width: 1280, height: 800 },
        });
        const page = await ctx.newPage();

        if (credentials) {
          view.setStatus("Logging in…", true);
          await page.goto(startUrl, { waitUntil: "domcontentloaded" });
          const ok = await tryLogin(page, credentials);
          view.setStatus(
            ok ? "Logged in." : "Could not find a login form — continuing anyway.",
            true
          );
        }

        const queue: { url: string; fromUrl?: string; viaText?: string }[] = [
          { url: startUrl },
        ];
        const seen = new Set<string>([canonicalUrl(startUrl)]);

        while (queue.length && pages.length < maxPages) {
          if (token.isCancellationRequested) {
            break;
          }
          const job = queue.shift()!;

          view.setStatus(`Visiting ${shortUrl(job.url)}…`, true);
          progress.report({
            message: `${pages.length + 1}/${maxPages} — ${shortUrl(job.url)}`,
            increment: 100 / maxPages,
          });

          let crawled: CrawledPage;
          try {
            crawled = await visit(page, job, origin);
          } catch (err) {
            view.setStatus(`Skipped ${shortUrl(job.url)}: ${errText(err)}`, true);
            continue;
          }
          pages.push(crawled);

          // Add a provisional node right away so the graph fills in live. The model
          // refines these into real workflow nodes once the crawl finishes.
          const id = builder.addNode({
            id: slug(crawled.title || new URL(crawled.url).pathname),
            name: crawled.title || shortUrl(crawled.url),
            kind: "page",
            description: "",
            url: crawled.url,
            elements: crawled.elements,
            preconditions: [],
          });
          if (job.fromUrl) {
            const from = builder.resolve(slugForUrl(builder, job.fromUrl));
            if (from) {
              builder.addEdge({
                from,
                to: id,
                label: job.viaText || "Navigate",
                condition: "",
              });
            }
          }
          view.setGraph(builder.current);
          view.setActive([id]);
          view.setStatus(
            `Discovered ${crawled.title || shortUrl(crawled.url)} — ` +
              `${crawled.elements.length} elements, ${crawled.links.length} links`,
            true
          );

          for (const link of crawled.links) {
            const key = canonicalUrl(link.href);
            if (seen.has(key) || !link.href.startsWith(origin)) {
              continue;
            }
            seen.add(key);
            queue.push({
              url: link.href,
              fromUrl: crawled.url,
              viaText: link.text,
            });
          }
        }

        await ctx.close();
      }
    );
  } finally {
    await browser.close();
  }

  if (!pages.length) {
    view.setStatus("Crawl found nothing.", false);
    return;
  }

  // Second pass: hand the raw crawl to the model for the workflow semantics —
  // validation gates, decisions, failure edges — that a crawler cannot see.
  view.setStatus(`Analyzing ${pages.length} pages…`, true);
  const client = new LlmClient(apiKey);
  const refined = new GraphBuilder(builder.current.title, startUrl);

  try {
    const result = await client.analyzeScreens({
      images: pages.map((p) => p.screenshot).filter((s): s is ImageInput => !!s),
      documents: [
        {
          name: "crawl.json",
          text: JSON.stringify(
            pages.map((p) => ({
              url: p.url,
              title: p.title,
              reachedFrom: p.fromUrl,
              via: p.viaText,
              elements: p.elements,
              links: p.links.slice(0, 30),
            })),
            null,
            1
          ),
        },
      ],
      description:
        `Live crawl of ${startUrl}. The crawl.json document lists every page ` +
        `reached, the element inventory for each, and which link led there. ` +
        `Screenshots follow in the same order. Turn this into a workflow graph.`,
      known: [],
    });

    if (result.title) {
      refined.current.title = result.title;
    }
    for (const node of result.nodes) {
      refined.addNode({ ...node });
    }
    for (const edge of result.edges) {
      refined.addEdge(edge);
    }
    await finish(context, view, refined.current);
  } catch (err) {
    // Keep the crawl-only graph rather than throwing the whole run away.
    void vscode.window.showWarningMessage(
      `FlowQA: analysis failed (${errText(err)}). Keeping the raw crawl graph.`
    );
    await finish(context, view, builder.current);
  }
}

async function visit(
  page: any,
  job: { url: string; fromUrl?: string; viaText?: string },
  origin: string
): Promise<CrawledPage> {
  await page.goto(job.url, { waitUntil: "domcontentloaded", timeout: 20000 });
  await page.waitForTimeout(600);

  const title: string = await page.title();
  const harvested = await page.evaluate(harvestScript, origin);

  let screenshot: ImageInput | undefined;
  try {
    const buf: Buffer = await page.screenshot({ type: "png" });
    if (buf.byteLength < 3_500_000) {
      screenshot = {
        mediaType: "image/png",
        base64: buf.toString("base64"),
        label: title || job.url,
      };
    }
  } catch {
    // A screenshot failure is not worth aborting the page for.
  }

  return {
    url: page.url(),
    title,
    elements: harvested.elements,
    links: harvested.links,
    screenshot,
    fromUrl: job.fromUrl,
    viaText: job.viaText,
  };
}

/**
 * Runs inside the page. Returns the interactive inventory and same-origin links.
 * Written as a plain function string so it survives bundling.
 */
const harvestScript = (origin: string) => {
  const kindOf = (el: Element): string => {
    const tag = el.tagName.toLowerCase();
    if (tag === "select") {
      return "select";
    }
    if (tag === "textarea") {
      return "input";
    }
    if (tag === "a") {
      return "link";
    }
    if (tag === "button") {
      return "button";
    }
    if (tag === "table") {
      return "table";
    }
    if (tag === "input") {
      const t = (el as HTMLInputElement).type;
      if (t === "checkbox") {
        return "checkbox";
      }
      if (t === "radio") {
        return "radio";
      }
      if (t === "submit" || t === "button") {
        return "button";
      }
      return "input";
    }
    return "other";
  };

  const labelFor = (el: Element): string => {
    const input = el as HTMLInputElement;
    const aria = el.getAttribute("aria-label");
    if (aria) {
      return aria.trim();
    }
    if (input.id) {
      const lab = document.querySelector(`label[for="${CSS.escape(input.id)}"]`);
      if (lab?.textContent?.trim()) {
        return lab.textContent.trim();
      }
    }
    const wrapping = el.closest("label");
    if (wrapping?.textContent?.trim()) {
      return wrapping.textContent.trim();
    }
    if (input.placeholder) {
      return input.placeholder.trim();
    }
    if (input.name) {
      return input.name;
    }
    const text = (el.textContent || "").trim();
    return text.slice(0, 60) || el.tagName.toLowerCase();
  };

  const selectorFor = (el: Element): string => {
    const input = el as HTMLInputElement;
    if (input.id) {
      return `#${input.id}`;
    }
    if (input.name) {
      return `${el.tagName.toLowerCase()}[name="${input.name}"]`;
    }
    const testid = el.getAttribute("data-testid");
    if (testid) {
      return `[data-testid="${testid}"]`;
    }
    return "";
  };

  const validationFor = (el: Element): string => {
    const input = el as HTMLInputElement;
    const rules: string[] = [];
    if (input.type && ["email", "url", "number", "tel", "date"].includes(input.type)) {
      rules.push(`${input.type} format`);
    }
    if (input.minLength > 0) {
      rules.push(`min ${input.minLength} chars`);
    }
    if (input.maxLength > 0) {
      rules.push(`max ${input.maxLength} chars`);
    }
    if (input.min) {
      rules.push(`min ${input.min}`);
    }
    if (input.max) {
      rules.push(`max ${input.max}`);
    }
    if (input.pattern) {
      rules.push(`pattern ${input.pattern}`);
    }
    return rules.join(", ");
  };

  const nodes = Array.from(
    document.querySelectorAll(
      "input, select, textarea, button, a, table, [role=button], [role=tab]"
    )
  ).slice(0, 120);

  const elements = nodes
    .filter((el) => {
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    })
    .map((el) => ({
      name: labelFor(el),
      kind: kindOf(el) as any,
      selector: selectorFor(el),
      required: (el as HTMLInputElement).required === true,
      validation: validationFor(el),
    }));

  const links = Array.from(document.querySelectorAll("a[href]"))
    .map((a) => ({
      text: (a.textContent || "").trim().slice(0, 60),
      href: (a as HTMLAnchorElement).href,
    }))
    .filter(
      (l) =>
        l.href.startsWith(origin) &&
        !l.href.includes("#") &&
        !/\.(pdf|zip|png|jpg|svg|csv|xlsx?)$/i.test(l.href)
    )
    .slice(0, 40);

  return { elements, links };
};

/** Best-effort login: the first password field and its nearest text input. */
async function tryLogin(
  page: any,
  creds: { username: string; password: string }
): Promise<boolean> {
  const password = page.locator('input[type="password"]').first();
  if (!(await password.count())) {
    return false;
  }
  const user = page
    .locator(
      'input[type="email"], input[type="text"], input[name*="user" i], input[name*="email" i]'
    )
    .first();
  if (await user.count()) {
    await user.fill(creds.username);
  }
  await password.fill(creds.password);

  const submit = page
    .locator(
      'button[type="submit"], input[type="submit"], button:has-text("Log in"), button:has-text("Sign in"), button:has-text("Login")'
    )
    .first();
  if (await submit.count()) {
    await submit.click();
  } else {
    await password.press("Enter");
  }

  await page.waitForLoadState("networkidle", { timeout: 15000 }).catch(() => {});
  return true;
}

/** Find the node id a crawled URL was stored under. */
function slugForUrl(builder: GraphBuilder, url: string): string {
  const hit = builder.current.nodes.find(
    (n) => n.url && canonicalUrl(n.url) === canonicalUrl(url)
  );
  return hit?.id ?? url;
}

function shortUrl(url: string): string {
  try {
    const u = new URL(url);
    return u.pathname === "/" ? u.hostname : u.pathname;
  } catch {
    return url;
  }
}

/**
 * Playwright is a heavy optional dependency — resolved at runtime so the
 * extension installs and runs without it.
 */
async function loadPlaywright(): Promise<any | undefined> {
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    return require("playwright");
  } catch {
    const choice = await vscode.window.showErrorMessage(
      "Live scan needs Playwright, which isn't installed.",
      "Show install command",
      "Use screenshots instead"
    );
    if (choice === "Show install command") {
      const terminal = vscode.window.createTerminal("FlowQA setup");
      terminal.show();
      terminal.sendText("npm install playwright && npx playwright install chromium");
    } else if (choice === "Use screenshots instead") {
      await vscode.commands.executeCommand("flowqa.scanDocs");
    }
    return undefined;
  }
}
