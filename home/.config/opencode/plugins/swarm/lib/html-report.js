import { constants } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { isTemporaryReportArtifact, reportFilename } from "./artifact-paths.js";
import { lstatIfPresent, matchesIdentity } from "./file-stat.js";
import { brand, illustration, icon, styles } from "./report-theme.js";
import {
  approvedReviews, requiredReviewers, requireThat, reviewRounds, roundReviewers, sha256, validateExecutiveSummary,
} from "./protocol.js";

const escape = value => String(value ?? "").replace(/[&<>"']/g, character => ({
  "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
})[character]);
const pre = value => `<pre>${escape(value)}</pre>`;
const section = (title, content, id) =>
  `<section${id ? ` id="${id}"` : ""}><h2>${escape(title)}</h2>${content}</section>`;
const fields = entries => `<dl>${entries.map(([label, value]) =>
  `<dt>${escape(label)}</dt><dd>${escape(value)}</dd>`).join("")}</dl>`;
const details = (title, content) => `<details><summary>${escape(title)}</summary>${content}</details>`;
const paragraphs = value => String(value).split(/\n\s*\n/u)
  .map(paragraph => `<p>${escape(paragraph)}</p>`).join("");
const bullets = values => `<ul>${values.map(value => `<li>${escape(value)}</li>`).join("")}</ul>`;
const historyByPhase = (run, phase) => run.history.filter(entry => entry.phase === phase);
const countStatus = (items, status) => items.filter(item => item.status === status).length;

function verdictLabel(verdict) {
  const label = {
    approve: "Approved", changes_requested: "Changes requested", blocked: "Blocked",
  }[verdict] ?? verdict ?? "No report recorded";
  return `<span class="verdict ${escape(verdict ?? "missing")}">${escape(label)}</span>`;
}

export function renderExecutiveSummary(run, narrative) {
  validateExecutiveSummary(run, narrative);
  const { executiveSummary: executive } = narrative;
  const recorded = reviewRounds(run);
  const takeaways = [
    ["flag", "Key findings", executive.findings],
    ["check", "Verification", executive.verification],
    ["risk", "Risks and limits", narrative.limitations],
    ["arrow", "Next action", executive.actions],
  ].map(([glyph, label, text]) =>
    `<div><dt>${icon(glyph)}${label}</dt><dd>${paragraphs(text)}</dd></div>`).join("");
  const rounds = executive.rounds.map((round, index) => `<article class="round">
    <h4>Round ${escape(round.candidate.split(":")[0])}</h4>
    ${paragraphs(round.summary)}
    ${round.reviewers.map(reviewer => `<div class="reviewer-summary">
      <h5>${escape(reviewer.reviewer)} ${verdictLabel(recorded[index].reports[reviewer.reviewer]?.verdict)}</h5>
      ${paragraphs(reviewer.summary)}${bullets(reviewer.findings)}</div>`).join("")}
    </article>`).join("");
  return `<section id="summary">
    <div class="heading"><h2>Executive summary</h2>
      <span>${icon("clock")}2–3 min read</span></div>
    <div class="outcome">${paragraphs(narrative.summary)}</div>
    <dl class="takeaways">${takeaways}</dl>
    <p class="credit">Written by the orchestrator from the recorded ledger.</p>
    <div id="rounds"><h3>Review rounds</h3>${rounds}</div>
  </section>`;
}

// Keep the previous layout byte-for-byte for retries after publication but before approval.
function legacyExecutiveSummary(run, narrative) {
  validateExecutiveSummary(run, narrative);
  const executive = narrative.executiveSummary;
  const recorded = new Map(reviewRounds(run).map(round => [round.candidate.id, round]));
  return section("Executive summary", `<p class="reading-time">2–3 minute read · Written by the orchestrator from the recorded ledger</p>
    <h3>Outcome and scope</h3>${paragraphs(narrative.summary)}
    <h3>Review round story</h3>${executive.rounds.map(round => `<article>
      <h4>Round ${escape(round.candidate.split(":")[0])}</h4>
      ${paragraphs(round.summary)}${round.reviewers.map(reviewer => `<div class="reviewer-summary">
        <h5>${escape(reviewer.reviewer)} — ${escape(recorded.get(round.candidate).reports[reviewer.reviewer]?.verdict ?? "No report recorded")}</h5>
        <p>${escape(reviewer.summary)}</p>${bullets(reviewer.findings)}</div>`).join("")}</article>`).join("")}
    <ul>${[
      ["Key findings", executive.findings],
      ["Verification and confidence", executive.verification],
      ["Risks and limits", narrative.limitations],
      ["Next action", executive.actions],
    ].map(([label, value]) => `<li><strong>${escape(label)}:</strong> ${escape(value)}</li>`).join("")}</ul>`);
}

function reportHeader(run, title, approval, metrics) {
  const created = new Date(run.reportRequest.created).toISOString();
  const date = `${created.slice(0, 10)} · ${created.slice(11, 16)} UTC`;
  return `<header id="top">
    <div class="mast"><div class="wrap">
      <strong>${brand}Swarm Command</strong>
      <span>${icon("folder")}${escape(path.basename(run.directory))}</span>
      <time datetime="${created}">${date}</time>
    </div></div>
    <div class="wrap">
      <div class="hero">
        <div><p class="eyebrow">Review report</p><h1>${escape(title)}</h1>
          <p class="approval">${icon("check")}${approval}</p></div>
        ${illustration}
      </div>
      <div class="metrics">${metrics.map(([label, value, glyph]) =>
        `<div>${icon(glyph)}<strong>${escape(value)}</strong><span>${label}</span></div>`).join("")}</div>
    </div>
  </header>`;
}

function contents(sections) {
  const links = [["summary", "Executive summary"], ["rounds", "Review rounds"], ...sections]
    .map(([id, title, , short]) => `<a href="#${id}">${short ?? title}</a>`).join("");
  return `<nav aria-label="Report contents">
    <div><p class="eyebrow">On this page</p>${links}
      <a class="top" href="#top">${icon("up")}Back to top</a></div>
    <details><summary>Jump to section</summary>${links}</details>
  </nav>`;
}

export function renderReport(run, narrative, { legacyApprovalText = false, legacyLayout = legacyApprovalText } = {}) {
  const required = requiredReviewers(run);
  requireThat(approvedReviews(run), "HTML completion reports require all required matching approvals and no open findings.");
  const approvalText = legacyApprovalText
    ? "This is a point-in-time record for the candidate above, not a live approval indicator. Later code or requirement changes can invalidate workflow approval."
    : "This report is a point-in-time record of approval for the candidate above. Use <code>oc2-swarms verify &lt;run-id&gt;</code> to check whether the current checkout still matches.";
  const executiveSummary = legacyLayout ? legacyExecutiveSummary(run, narrative) : renderExecutiveSummary(run, narrative);
  const triages = historyByPhase(run, "TRIAGED");
  const cleared = role => run.reports[role].verdict !== "approve";
  const approval = required.some(cleared)
    ? "Required reviews complete; the orchestrator dismissed the remaining minor or nit findings"
    : required.length === 1 ? "Required reviewer approved" : `All ${required.length} required reviewers approved`;
  const metrics = [
    ["Review rounds", run.round, "layers"],
    ["Findings", run.findings.length, "flag"],
    ["Resolved", countStatus(run.findings, "resolved"), "check"],
    ["Dismissed", countStatus(run.findings, "dismissed"), "minus"],
  ];
  const verdict = (value, separator = " — ") =>
    legacyLayout ? separator + escape(value) : ` ${verdictLabel(value)}`;
  const verdicts = required.map(role => {
    const report = run.reports[role];
    return `<article><h3>${escape(role)}${verdict(report.verdict)}</h3>
      ${cleared(role) ? "<p>The orchestrator dismissed this reviewer's remaining minor or nit findings.</p>" : ""}${pre(report.summary)}${details("Verification evidence", pre(report.evidence))}</article>`;
  }).join("");
  // Older reports placed the last values below each field list without labels.
  const record = (entries, notes) => legacyLayout
    ? fields(entries) + notes.map(([, value]) => pre(value)).join("")
    : fields([...entries, ...notes]);
  const findings = run.findings.map(finding => details(
    `${finding.severity} · ${finding.status} · ${finding.id}`,
    record([
      ["Owner", finding.reviewer], ["Location", finding.location], ["Kind", finding.kind],
      ["Reported in round", finding.round],
    ], [["Description", finding.description]]) +
    details("Expected / actual / reproduction", record([
      ["Expected", finding.expected], ["Actual", finding.actual],
    ], [["Reproduction", finding.reproduction], ["Recommendation", finding.recommendation]])) +
    (finding.decisions ?? []).map(decision => decision.by === "orchestrator"
      ? `<article><h4>Round ${escape(decision.round)} — ${escape(decision.outcome)} by the orchestrator</h4>
      ${record([], [["Orchestrator reason", decision.reason]])}</article>`
      : `<article><h4>Round ${escape(decision.round)} — ${escape(decision.outcome)}</h4>
      ${record([
        ["Orchestrator action", decision.triage?.action ?? "Legacy record"],
        ["Orchestrator reason", decision.triage?.reason ?? "Not recorded"],
        ["Builder response", decision.proposal?.action],
      ], [["Builder reason", decision.proposal?.reason], ["Owner verification", decision.reason]])}</article>`).join(""),
  )).join("") || "<p>No findings were reported.</p>";
  const triageHistory = triages.map(entry => `<article>
    <h3>${escape(entry.request)}</h3>${pre(entry.summary)}
    <ul>${entry.decisions.map(decision => `<li><strong>${escape(decision.action)}</strong> —
      ${escape(decision.findingID)}${pre(decision.reason)}</li>`).join("")}</ul>
    </article>`).join("") || "<p>No triage was needed.</p>";
  const rounds = reviewRounds(run).filter(entry => entry.candidate.id !== run.candidate.id)
    .map(entry => details(entry.candidate.id,
      pre(entry.candidate.summary) + details("Builder evidence", pre(entry.candidate.evidence)) +
      roundReviewers(entry).filter(role => entry.reports?.[role]).map(role => `<h4>${escape(role)}${
        verdict(entry.reports[role].verdict, " —\n        ")}</h4>${pre(entry.reports[role].summary)}
        ${details("Review evidence", pre(entry.reports[role].evidence))}`).join(""),
    )).join("");
  const evidence = [
    ["Implementation", run.candidate.summary], ["Test evidence", run.candidate.evidence],
    ["UI evidence", run.candidate.ui?.evidence],
  ].map(([label, value]) => {
    if (legacyLayout) return pre(value);
    return value ? `<h3>${label}</h3>${pre(value)}` : "";
  }).join("");
  const sections = [
    ["run", "Run and candidate", fields([
      ["Run", run.id], ["Repository", run.directory], ["Orchestrator", run.root],
      ["Candidate", run.candidate.id],
      ["UI changes", run.candidate.ui?.changes ?? "Not recorded (legacy run)"],
      ["Generated", new Date(run.reportRequest.created).toISOString()],
    ])],
    ["verdicts", "Final review verdicts", verdicts, "Final verdicts"],
    ...(run.candidateIgnore === undefined ? [] : [
      ["exclusions", "Candidate exclusions", "<p>Only untracked generated paths matching these enrolled patterns are excluded. Tracked files and previously reviewed paths remain protected.</p>" +
        pre(JSON.stringify(run.candidateIgnore, null, 2))],
    ]),
    run.workflow && ["selection", "Reviewer selection",
      details("Saved configuration and agent descriptions", pre(JSON.stringify(run.workflow, null, 2))) +
      historyByPhase(run, "REVIEWERS_SELECTED").map(entry =>
        `<article><h3>${escape(entry.candidate)}</h3><p>Mandatory reviewers were included automatically.</p>${
          fields(entry.decisions.map(decision => [
            `${decision.reviewer}: ${decision.action}`, decision.reason,
          ]))}</article>`).join("")],
    ["triage", "Orchestrator triage", triageHistory],
    ["findings", "Findings, fixes, and owner verification", findings, "Findings and fixes"],
    ["evidence", "Final implementation and test evidence", evidence, "Test evidence"],
    ["history", "Earlier review rounds", rounds || "<p>This candidate passed on its first review round.</p>", "Earlier rounds"],
    ["task", "Task and requirements", details("Original task", pre(run.requirements)), "Requirements"],
    run.plan && ["plan", "Plan review and clarifications",
      fields([["Plan file", run.plan.path], ["Plan SHA-256", run.plan.sha256]]) +
      details("Referenced plan", pre(run.plan.content)) +
      historyByPhase(run, "PLAN_REVIEWED").map(entry =>
        `<article><h3>${escape(entry.decision)}</h3>${pre(entry.summary)}${
          (entry.questions ?? []).map(question => pre(question)).join("")}${
          (entry.answers ?? []).map(answer => fields([
            ["Question", answer.question], ["Answer", answer.answer],
          ])).join("")}</article>`).join(""), "Plan review"],
    ["limits", "Limitations", pre(narrative.limitations) + `<p>${approvalText} Review and finite testing do not prove the absence of defects. Evidence is reported by the named agents, not independently certified by this renderer.</p>`],
  ];
  const head = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
<title>${escape(narrative.title)}</title>`;
  if (legacyLayout) {
    const ledger = sections.map(entry => entry ? section(entry[1], entry[2]) : "").join("\n");
    return legacyPage(head, required.length, narrative.title, metrics, executiveSummary, ledger);
  }
  const ledger = sections.filter(Boolean);
  return `${head}
<style>${styles}</style>
</head>
<body>
${reportHeader(run, narrative.title, approval, metrics)}
<div class="wrap layout">
${contents(ledger)}
<main>
${executiveSummary}
${ledger.map(([id, title, content]) => section(title, content, id)).join("\n")}
<a class="top" href="#top">${icon("up")}Back to top</a>
</main>
</div>
</body>
</html>
`;
}

function legacyPage(head, reviewers, title, metrics, executiveSummary, ledger) {
  const cards = metrics.map(([label, value]) =>
    `<div class="card"><strong>${escape(value)}</strong><span>${escape(label)}</span></div>`).join("");
  return `${head}
<style>
:root{color-scheme:light dark;font:16px/1.6 system-ui,sans-serif}
body{max-width:1100px;margin:0 auto;padding:2rem;background:#101723;color:#e8edf5}
h1,h2,h3,h4,h5{line-height:1.25;overflow-wrap:anywhere}h1{font-size:2.2rem}h2{margin-top:0}
h5{font-size:1rem;margin:1rem 0 .5rem}.reviewer-summary p,.reviewer-summary ul{margin:.5rem 0}
header,section{margin:0 0 1.5rem;padding:1.5rem;border:1px solid #344257;border-radius:.75rem}
.badge{display:inline-block;background:#174838;color:#adf4cb;padding:.3rem .7rem;border-radius:2rem}
.cards{display:grid;grid-template-columns:repeat(auto-fit,minmax(120px,1fr));gap:1rem;margin-top:1.5rem}
.card{background:#1b283b;padding:1rem;border-radius:.5rem}.card strong{display:block;font-size:1.8rem}
.card span{color:#b6c5da}dt{font-weight:650;color:#b6c5da}dd{margin:0 0 .65rem;overflow-wrap:anywhere}
.reading-time{color:#b6c5da}p{overflow-wrap:anywhere}
pre{font:inherit;white-space:pre-wrap;overflow-wrap:anywhere;margin:.5rem 0 1rem}
article{padding:1rem 0;border-top:1px solid #344257}summary{cursor:pointer;font-weight:650;overflow-wrap:anywhere}
details{padding:.8rem;border:1px solid #344257;border-radius:.4rem;margin:.6rem 0}li{margin:.5rem 0;overflow-wrap:anywhere}
@media(max-width:600px){body{padding:1rem}header,section{padding:1rem}h1{font-size:1.7rem}}
@media print{body{background:white;color:black;padding:0}header,section,details{border-color:#999}dt,.card span,.reading-time{color:#333}.card{background:#eee}.badge{background:#eee;color:black}details{display:block}}
</style>
</head>
<body>
<header><p class="badge">All ${reviewers} required reviewers approved this candidate</p>
<h1>${escape(title)}</h1>
<div class="cards">${cards}</div></header>
<main>
${executiveSummary}
${ledger}
</main>
</body>
</html>
`;
}

const identity = stat => ({ dev: stat.dev, ino: stat.ino, birthtime: stat.birthtimeMs });

// Called only under the controller lock, with no report writer active.
// A crash can leave a recorded empty/partial file. Remove only the original
// private temporary inode, never a replacement or a published report.
export async function recoverReportTemps(directory, provenance) {
  const entries = provenance.artifacts.filter(entry =>
    entry.kind === "temporary" && isTemporaryReportArtifact(entry.file));
  if (!entries.length) return;
  requireThat(provenance.tracked instanceof Set,
    "Temporary recovery requires the current set of tracked files.");
  const root = await fs.realpath(directory);
  const output = await lstatIfPresent(path.join(root, ".swarms"));
  if (output && (!output.isDirectory() || output.isSymbolicLink())) return;
  for (const entry of entries) {
    if (provenance.tracked.has(entry.file)) continue;
    const file = path.join(root, entry.file);
    const stat = output && await lstatIfPresent(file);
    if (stat) {
      if (!stat.isFile() || (stat.mode & 0o777) !== 0o600 ||
        !matchesIdentity(entry.identity, stat)) continue;
      await fs.unlink(file);
    }
    await provenance.record({ file: entry.file, remove: true });
  }
}

async function sameFile(file, content, recorded) {
  const handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const stat = await handle.stat();
    requireThat(stat.isFile(), "Report destination is not a regular file.");
    requireThat((stat.mode & 0o777) === 0o600,
      "An existing report is not private (0600); refusing to accept it.");
    requireThat(matchesIdentity(recorded.identity, stat),
    "An existing report no longer matches its recorded identity.");
    requireThat((await handle.readFile()).equals(Buffer.from(content, "utf8")),
      "An existing report has different contents; refusing to overwrite it.");
  } finally {
    await handle.close();
  }
}

export async function writeReport(run, narrative, provenance) {
  requireThat(provenance && Array.isArray(provenance.artifacts) &&
    typeof provenance.record === "function", "Report publication requires controller provenance.");
  const filename = reportFilename(run);
  let content = renderReport(run, narrative);
  const root = await fs.realpath(run.directory);
  const directory = path.join(root, ".swarms");
  await fs.mkdir(directory, { mode: 0o700 }).catch(error => {
    if (error.code !== "EEXIST") throw error;
  });
  const stat = await fs.lstat(directory);
  requireThat(stat.isDirectory() && !stat.isSymbolicLink(),
    ".swarms must be a real directory, not a symlink.");
  const destination = path.join(directory, filename);
  const temporary = path.join(directory, `.${filename}.tmp-${randomUUID().replaceAll("-", "")}`);
  const handle = await fs.open(temporary, "wx", 0o600);
  const relative = file => path.relative(root, file).split(path.sep).join("/");
  const [destFile, tempFile] = [relative(destination), relative(temporary)];
  const owned = provenance.artifacts.find(entry => entry.file === destFile && entry.kind === "report");
  const artifact = {
    file: destFile, kind: "report", identity: identity(await handle.stat()), sha256: sha256(content),
  };
  try {
    try {
      await provenance.record({ ...artifact, file: tempFile, kind: "temporary" });
      await handle.writeFile(content);
    } finally {
      await handle.close();
    }
    // Persist ownership before publication so a crash after link() is retryable.
    // The inode and hash must match; this cannot hide a pre-existing user file.
    if (!(await lstatIfPresent(destination))) await provenance.record(artifact);
    try {
      // Atomic publication without replacing existing user files.
      await fs.link(temporary, destination);
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
      requireThat(owned, "An existing report is not a recorded swarm artifact.");
      // Publication may have completed before an upgrade saved the approval.
      if (owned.sha256 !== artifact.sha256) {
        for (const legacyApprovalText of [false, true]) {
          const previous = renderReport(run, narrative, { legacyLayout: true, legacyApprovalText });
          if (sha256(previous) === owned.sha256) {
            content = previous;
            break;
          }
        }
      }
      await sameFile(destination, content, owned);
    }
  } finally {
    await fs.unlink(temporary).catch(error => {
      if (error.code !== "ENOENT") throw error;
    });
    await provenance.record({ file: tempFile, remove: true });
  }
  return {
    path: destination, candidate: run.candidate.id,
    sha256: sha256(content), bytes: Buffer.byteLength(content), created: run.reportRequest.created,
  };
}
