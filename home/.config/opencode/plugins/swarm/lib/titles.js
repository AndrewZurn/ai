import path from "node:path";

const normalize = value => String(value ?? "")
  .replace(/[\x00-\x1f\x7f-\x9f]/g, " ").replace(/\s+/gu, " ").trim();

function concise(value) {
  const characters = [...normalize(value)];
  return characters.length > 80 ? `${characters.slice(0, 79).join("")}…` : characters.join("");
}

export function runTitle(task, plan) {
  const firstLine = String(task ?? "").split(/\r?\n/u).map(normalize).find(Boolean);
  if (firstLine && !/^Implement the referenced plan\.?$/i.test(firstLine)) return concise(firstLine);

  let fence;
  for (const line of String(plan.content ?? "").split(/\r?\n/u)) {
    const marker = line.match(/^ {0,3}(`{3,}|~{3,})/u)?.[1];
    if (marker) {
      if (!fence) fence = marker;
      else if (marker[0] === fence[0] && marker.length >= fence.length) fence = null;
      continue;
    }
    if (fence) continue;
    const heading = line.match(/^ {0,3}#{1,6}\s+(.+?)(?:\s+#+)?\s*$/u)?.[1];
    if (heading && normalize(heading)) return concise(heading);
  }
  const file = path.basename(plan.path ?? plan.reference ?? "Plan");
  return concise(file.replace(/\.[^.]+$/u, "").replace(/[-_]+/gu, " ")) || "Plan";
}
