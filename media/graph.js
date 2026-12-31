// @ts-check
/* FlowQA sidebar renderer. No framework, no CDN — a strict CSP webview. */
(function () {
  const vscode = acquireVsCodeApi();

  const NODE_W = 150;
  const NODE_H = 62;
  const GAP_X = 22;
  const GAP_Y = 48;
  // Room to the right of the column for back-edge loops and their labels.
  const BACK_BULGE = 34;
  const BACK_MARGIN = 190;

  const el = {
    status: document.getElementById("status"),
    empty: document.getElementById("empty"),
    graph: document.getElementById("graph"),
    title: document.getElementById("title"),
    counts: document.getElementById("counts"),
    canvas: document.getElementById("canvas"),
    edges: document.getElementById("edges"),
    nodes: document.getElementById("nodes"),
    detail: document.getElementById("detail"),
    logbox: document.getElementById("logbox"),
    log: document.getElementById("log"),
  };

  /** @type {any} */
  let graph;
  /** @type {Set<string>} */
  let active = new Set();
  /** Ids already painted once, so only genuinely new nodes animate in. */
  const painted = new Set();
  let selected = null;

  document.body.addEventListener("click", (e) => {
    const target = /** @type {HTMLElement} */ (e.target);
    const btn = target.closest("[data-command]");
    if (btn) {
      vscode.postMessage({
        type: "command",
        command: btn.getAttribute("data-command"),
      });
    }
  });

  window.addEventListener("message", (event) => {
    const msg = event.data;
    if (msg.type === "graph") {
      graph = msg.graph;
      active = new Set(msg.active || []);
      setStatus(msg.status, msg.busy);
      setLog(msg.log);
      render();
    } else if (msg.type === "status") {
      setStatus(msg.status, msg.busy);
      setLog(msg.log);
    } else if (msg.type === "active") {
      active = new Set(msg.ids || []);
      applyActive();
    }
  });

  function setStatus(text, busy) {
    el.status.textContent = text || "";
    el.status.classList.toggle("visible", !!text);
    el.status.classList.toggle("busy", !!busy);
  }

  function setLog(lines) {
    if (!lines || !lines.length) {
      el.logbox.hidden = true;
      return;
    }
    el.logbox.hidden = false;
    el.log.textContent = lines.join("\n");
    el.log.scrollTop = el.log.scrollHeight;
  }

  function render() {
    const has = graph && graph.nodes && graph.nodes.length;
    el.empty.hidden = !!has;
    el.graph.hidden = !has;
    if (!has) {
      painted.clear();
      return;
    }

    el.title.textContent = graph.title || "Workflow";
    el.counts.textContent = `${graph.nodes.length} screens · ${graph.edges.length} transitions`;

    const pos = new Map();
    let maxRow = 0;
    let maxLayer = 0;
    for (const n of graph.nodes) {
      pos.set(n.id, {
        x: n.row * (NODE_W + GAP_X),
        y: n.layer * (NODE_H + GAP_Y),
      });
      maxRow = Math.max(maxRow, n.row);
      maxLayer = Math.max(maxLayer, n.layer);
    }

    const hasBackEdge = graph.edges.some((e) => {
      const a = pos.get(e.from);
      const b = pos.get(e.to);
      return a && b && b.y <= a.y;
    });
    const width =
      (maxRow + 1) * (NODE_W + GAP_X) - GAP_X + (hasBackEdge ? BACK_MARGIN : 0);
    const height = (maxLayer + 1) * (NODE_H + GAP_Y) - GAP_Y;
    el.nodes.style.width = width + "px";
    el.nodes.style.height = height + "px";
    el.edges.setAttribute("width", String(width));
    el.edges.setAttribute("height", String(height));
    el.edges.setAttribute("viewBox", `0 0 ${width} ${height}`);
    el.edges.style.width = width + "px";
    el.edges.style.height = height + "px";
    el.edges.style.left = "12px";
    el.edges.style.top = "10px";

    drawEdges(pos);
    drawNodes(pos);
    applyActive();
  }

  function drawEdges(pos) {
    let svg = "";
    let backIndex = 0;
    for (const e of graph.edges) {
      const a = pos.get(e.from);
      const b = pos.get(e.to);
      if (!a || !b) {
        continue;
      }
      const cls = "edge" + (e.condition ? " conditional" : "");
      const label = [e.label, e.condition].filter(Boolean).join(" · ");
      const forward = b.y > a.y;

      let d;
      let lx;
      let ly;
      let anchor;

      if (forward) {
        // Down the spine: bottom-centre to top-centre.
        const x1 = a.x + NODE_W / 2;
        const y1 = a.y + NODE_H;
        const x2 = b.x + NODE_W / 2;
        const y2 = b.y;
        const bow = Math.max(18, (y2 - y1) / 2);
        d = `M ${x1} ${y1} C ${x1} ${y1 + bow}, ${x2} ${y2 - bow}, ${x2} ${y2}`;
        lx = (x1 + x2) / 2;
        ly = (y1 + y2) / 2 + 3;
        anchor = "middle";
      } else {
        // Failure and back-navigation edges loop out to the right, so their
        // labels never land on top of the forward edge between the same pair.
        const bulge = BACK_BULGE + (backIndex % 3) * 16;
        backIndex++;
        const x1 = a.x + NODE_W;
        const y1 = a.y + NODE_H / 2;
        const x2 = b.x + NODE_W;
        const y2 = b.y + NODE_H / 2;
        const cx = Math.max(x1, x2) + bulge;
        d = `M ${x1} ${y1} C ${cx} ${y1}, ${cx} ${y2}, ${x2} ${y2}`;
        lx = cx - 2;
        ly = (y1 + y2) / 2 + 3;
        anchor = "start";
      }

      svg += `<path class="${cls}" data-from="${escAttr(e.from)}" data-to="${escAttr(
        e.to
      )}" d="${d}" marker-end="url(#arrow)"></path>`;

      if (label) {
        svg += `<text class="edge-label" x="${lx}" y="${ly}" text-anchor="${anchor}">${escText(
          truncate(label, forward ? 26 : 22)
        )}</text>`;
      }
    }

    el.edges.innerHTML =
      `<defs><marker id="arrow" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="6" markerHeight="6" orient="auto">` +
      `<path d="M 0 0 L 8 4 L 0 8 z" fill="var(--vscode-panel-border)"></path>` +
      `</marker></defs>` +
      svg;
  }

  function drawNodes(pos) {
    el.nodes.innerHTML = "";
    for (const n of graph.nodes) {
      const p = pos.get(n.id);
      const div = document.createElement("div");
      div.className = "node" + (painted.has(n.id) ? "" : " fresh");
      div.dataset.id = n.id;
      div.dataset.kind = n.kind;
      div.style.left = p.x + "px";
      div.style.top = p.y + "px";
      div.title = n.description || n.name;

      const name = document.createElement("div");
      name.className = "n-name";
      name.textContent = n.name;

      const kind = document.createElement("div");
      kind.className = "n-kind";
      kind.textContent = n.kind;

      div.appendChild(name);
      div.appendChild(kind);

      if (n.elements && n.elements.length) {
        const badge = document.createElement("div");
        badge.className = "n-badge";
        badge.textContent = String(n.elements.length);
        badge.title = `${n.elements.length} interactive elements`;
        div.appendChild(badge);
      }

      div.addEventListener("click", () => select(n.id));
      el.nodes.appendChild(div);
      painted.add(n.id);
    }

    if (selected) {
      select(selected, true);
    }
  }

  function applyActive() {
    for (const node of el.nodes.querySelectorAll(".node")) {
      node.classList.toggle("active", active.has(node.dataset.id));
    }
    // Scroll the newest active node into view so a long crawl stays watchable.
    const first = el.nodes.querySelector(".node.active");
    if (first) {
      first.scrollIntoView({ block: "nearest", inline: "nearest" });
    }
  }

  function select(id, keepScroll) {
    selected = id;
    for (const node of el.nodes.querySelectorAll(".node")) {
      node.classList.toggle("selected", node.dataset.id === id);
    }
    for (const path of el.edges.querySelectorAll(".edge")) {
      path.classList.toggle(
        "lit",
        path.dataset.from === id || path.dataset.to === id
      );
    }
    const n = graph.nodes.find((x) => x.id === id);
    if (!n) {
      el.detail.hidden = true;
      return;
    }
    el.detail.hidden = false;
    el.detail.innerHTML = detailHtml(n);
    if (!keepScroll) {
      el.detail.scrollIntoView({ block: "nearest" });
    }
  }

  function detailHtml(n) {
    let html = `<h3>${escText(n.name)}</h3>`;
    if (n.description) {
      html += `<div class="muted">${escText(n.description)}</div>`;
    }
    if (n.url) {
      html += `<div class="muted"><code>${escText(n.url)}</code></div>`;
    }
    if (n.preconditions && n.preconditions.length) {
      html += `<div style="margin-top:6px"><strong>Preconditions</strong><ul>${n.preconditions
        .map((p) => `<li>${escText(p)}</li>`)
        .join("")}</ul></div>`;
    }
    if (n.elements && n.elements.length) {
      html += `<div style="margin-top:6px"><strong>Elements</strong><ul>${n.elements
        .map((e) => {
          const bits = [e.kind];
          if (e.required) {
            bits.push("required");
          }
          if (e.validation) {
            bits.push(e.validation);
          }
          return `<li>${escText(e.name)} <span class="muted">— ${escText(
            bits.join(", ")
          )}</span></li>`;
        })
        .join("")}</ul></div>`;
    }
    return html;
  }

  function truncate(s, n) {
    return s.length > n ? s.slice(0, n - 1) + "…" : s;
  }

  function escText(s) {
    return String(s == null ? "" : s).replace(
      /[&<>]/g,
      (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[c]
    );
  }

  function escAttr(s) {
    return escText(s).replace(/"/g, "&quot;");
  }

  vscode.postMessage({ type: "ready" });
})();
