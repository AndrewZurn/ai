// Native user messages contain resolved base64 files; prompt admission takes
// URIs. Forward the resolved bytes natively, not as base64 inside task prose.
// Mentions refer to offsets in the original text and must not be reused.
const uniqueBy = (input, key) => [...new Map(input.map(item => [item[key], item])).values()];

export const files = (input = []) => input.map(({ uri, mime, data, name, description }) => ({
  uri: uri ?? `data:${mime};base64,${data}`,
  ...(name ? { name } : {}), ...(description ? { description } : {}),
}));
export const skills = (input = []) => input.map(({ id }) => ({ id }));
export const uniqueFiles = input => uniqueBy(input, "uri");
export const uniqueSkills = input => uniqueBy(input, "id");
