import { inspectJsonBudget } from "@/lib/api-v1/application/request-budget";

// JSON.parse accepts duplicate names and silently keeps the last value.
// Tokenize only after syntax validation, comparing decoded names per object.
export function parseProtocolJson(text: string): unknown {
  const value: unknown = JSON.parse(text);
  if (!inspectJsonBudget(value).ok) throw Error("invalid_body");
  const stack: Set<string>[] = [];
  for (const match of text.matchAll(/"(?:[^"\\]|\\.)*"|[{}]/g)) {
    const token = match[0];
    if (token === "{") {
      stack.push(new Set());
      continue;
    }
    if (token === "}") {
      stack.pop();
      continue;
    }
    let offset = match.index + token.length;
    while (offset < text.length && /\s/.test(text[offset])) offset++;
    if (text[offset] !== ":") continue;
    const name = JSON.parse(token) as string;
    const names = stack[stack.length - 1];
    if (names.has(name)) throw Error("duplicate_field");
    names.add(name);
  }
  return value;
}
