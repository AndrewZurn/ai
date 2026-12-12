// Project the useful arguments, not entire tool payloads or results.
function excerpt(value, limit = 200) {
  if (typeof value !== "string") return "";
  const text = value.trim();
  const line = text.split(/\r?\n/, 1)[0];
  return line.length > limit || line.length < text.length ? `${line.slice(0, limit)}…` : line;
}

function patchFiles(patch) {
  if (typeof patch !== "string") return "";
  const files = [];
  let count = 0;
  for (const match of patch.matchAll(/^\*\*\* (Add File|Update File|Delete File|Move to): ([^\r\n]+)/gm)) {
    count++;
    if (count <= 3) files.push(`${match[1].replace(" File", "")} ${excerpt(match[2], 100)}`);
  }
  return files.join("; ") + (count > files.length ? `; +${count - files.length} more` : "");
}

export function toolSynopsis(part) {
  const { name, state } = part;
  if (state.status === "streaming") return `${name} · receiving arguments`;
  const input = state.input && typeof state.input === "object" ? state.input : {};
  const file = excerpt(input.path ?? input.filePath);
  let detail;
  switch (name) {
    case "shell": case "bash": {
      const sensitive = /(?:password|passwd|secret|token|api[_-]?key|authorization|cookie|credential|private[_-]?key|bearer\s|:\/\/[^\s/]+@|(?:^|\s)(?:-u|--user|-H|--header|-p|--pass|--oauth2-bearer)(?:[\s=]|$)|\b(?:gh[pousr]_|github_pat_|sk-|xox[baprs]-)[a-z0-9_-]{8})/i;
      const command = sensitive.test(input.command) ? "Command with credential arguments (hidden)" : excerpt(input.command);
      const exit = state.metadata?.exit;
      detail = command && [command, input.workdir && `in ${excerpt(input.workdir)}`,
        Number.isInteger(exit) && `exit ${exit}`].filter(Boolean).join(" · ");
      break;
    }
    case "read": {
      const start = Number.isSafeInteger(input.offset) ? input.offset : 1;
      detail = file && (Number.isSafeInteger(input.limit) ? `${file} · lines ${start}–${start + input.limit - 1}` :
        input.offset ? `${file} · from line ${start}` : file);
      break;
    }
    case "patch": case "apply_patch":
      detail = patchFiles(input.patchText ?? input.patch ?? input.input);
      break;
    case "edit": case "write": detail = file; break;
    case "glob": case "grep":
      detail = [excerpt(input.pattern), file && `in ${file}`, excerpt(input.include)].filter(Boolean).join(" · ");
      break;
    case "webfetch":
      try {
        const url = new URL(input.url);
        if (["https:", "http:"].includes(url.protocol)) detail = url.origin + url.pathname;
      } catch { /* Unknown URL format: show argument names instead. */ }
      break;
    case "skill": detail = excerpt(input.id ?? input.name); break;
    case "execute": {
      const code = typeof input.code === "string" ? input.code : "";
      const names = new Set();
      for (const match of code.matchAll(/\btools(?:\.([\w-]+)|\["([\w-]+)"\])(?:\.([\w-]+)|\["([\w-]+)"\])\s*\(/g)) {
        names.add(`${match[1] ?? match[2]}.${match[3] ?? match[4]}`);
        if (names.size === 3) break;
      }
      detail = names.size ? [...names].join(", ") : "Run JavaScript";
      break;
    }
    case "subagent": case "task":
      detail = [excerpt(input.agent ?? input.subagent_type), excerpt(input.description)].filter(Boolean).join(" · ");
      break;
    case "question": detail = excerpt(input.questions?.[0]?.question); break;
    case "swarm_context": detail = excerpt(input.section); break;
    case "swarm_report": detail = [excerpt(input.verdict), excerpt(input.summary)].filter(Boolean).join(" · "); break;
  }
  if (!detail) {
    detail = excerpt(input.description) || excerpt(input.summary) || file;
    const keys = Object.keys(input);
    if (!detail && keys.length) detail = `Arguments: ${keys.slice(0, 5).join(", ")}${keys.length > 5 ? ", …" : ""}`;
  }
  return detail ? `${name} · ${excerpt(detail, 400)}` : name;
}
