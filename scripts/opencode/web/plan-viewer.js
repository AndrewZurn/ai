import { authFetch } from "/auth.js";

const dialog = document.createElement("dialog");
dialog.className = "plan-viewer";
dialog.setAttribute("aria-labelledby", "plan-heading");
dialog.innerHTML = `<header><div><div class="kicker">Run document</div><h2 id="plan-heading">Initial plan</h2></div>
  <button type="button" autofocus>Close</button></header>
  <div class="plan-caption"><div class="path"></div><small role="status"></small></div>
  <article class="plan-markdown" tabindex="0" aria-label="Plan contents"></article>`;
document.body.append(dialog);
const status = dialog.querySelector('[role="status"]');
const article = dialog.querySelector("article");
let controller;
let renderer;

async function markdown() {
  if (!renderer) {
    await import("/markdown-it.min.js");
    renderer = window.markdownit({ html: false }).disable("image");
    // A relative file link has no valid destination in the local dashboard.
    renderer.validateLink = href => /^(https?:\/\/|mailto:)/i.test(href);
    renderer.renderer.rules.link_open = (tokens, index, options, env, self) => {
      tokens[index].attrSet("target", "_blank");
      tokens[index].attrSet("rel", "noopener noreferrer");
      return self.renderToken(tokens, index, options);
    };
  }
  return renderer;
}

function clearPlan() {
  controller?.abort();
  article.replaceChildren();
  dialog.querySelector(".path").textContent = "";
  status.textContent = "";
}
dialog.querySelector("button").onclick = () => dialog.close();
export function closePlan() {
  if (dialog.open) dialog.close();
  clearPlan();
}
window.addEventListener("hashchange", closePlan);
dialog.addEventListener("close", () => {
  clearPlan();
  if (!document.querySelector("#display")?.inert)
    document.querySelector('[data-key="plan"]')?.focus({ preventScroll: true });
});

export async function openPlan(run) {
  controller = new AbortController();
  const { signal } = controller;
  dialog.querySelector(".path").textContent = run.plan;
  status.textContent = "Loading plan…";
  article.replaceChildren();
  dialog.showModal();
  try {
    const query = new URLSearchParams({ root: run.root, id: run.id });
    const [response, parser] = await Promise.all([authFetch(`/plan?${query}`, { signal }), markdown()]);
    if (signal.aborted || !dialog.open) return;
    if (!response.ok) throw new Error("Plan unavailable");
    const plan = await response.json();
    if (signal.aborted || !dialog.open) return;
    article.innerHTML = parser.render(plan.content);
    article.scrollTop = 0;
    status.textContent = plan.source === "enrollment" ? "Saved when this run started." :
      "Current checkout copy · this plugin does not expose the enrollment snapshot.";
  } catch {
    if (!signal.aborted) status.textContent = "This plan could not be loaded. Close and reopen the viewer to retry.";
  }
}
