/** What the model uses of Markdown. Anything else stays as it was written. */
export type Inline =
  | string
  | { type: "strong" | "em" | "del"; children: Inline[] }
  | { type: "code"; text: string }
  | { type: "link"; href: string; children: Inline[] };

export type Block =
  | { type: "paragraph"; children: Inline[] }
  | { type: "heading"; level: number; children: Inline[] }
  | { type: "list"; start: number | null; items: Block[][] }
  | { type: "table"; numeric: boolean[]; head: Inline[][]; rows: Inline[][][] }
  | { type: "code"; text: string }
  | { type: "quote"; children: Block[] }
  | { type: "rule" };

const MAX_DEPTH = 6;
/** Longer spans are not marks, and looking for their end would take long. */
const INLINE =
  /\\([\\`*_~[\]()|#>-])|(?<!`)(`+)([^`]{1,1000}?)\2(?!`)|\*\*(?=\S)([^\n]{0,1000}?\S)\*\*(?!\*)|~~(?=\S)([^\n]{1,1000}?)~~|\*(?=[^\s*])([^*\n]{1,1000}?)\*|(?<![\p{L}\p{N}_])_(?=[^\s_])([^_\n]{1,1000}?)_(?![\p{L}\p{N}_])|\[([^\]\n]{1,300})\]\(([^()\s]{1,1000})\)/gu;

export function parseInline(text: string, depth = 0): Inline[] {
  const nodes: Inline[] = [];
  const add = (node: Inline) => {
    const last = nodes.at(-1);
    if (typeof node === "string" && typeof last === "string")
      nodes[nodes.length - 1] = last + node;
    else if (node !== "") nodes.push(node);
  };
  let at = 0;
  if (depth < MAX_DEPTH)
    for (const match of text.matchAll(INLINE)) {
      const [whole, escaped, , code, strong, del, star, line, label, href] =
        match;
      add(text.slice(at, match.index));
      at = match.index + whole.length;
      const inner = (part: string) => parseInline(part, depth + 1);
      if (escaped !== undefined) add(escaped);
      else if (code !== undefined) add({ type: "code", text: code.trim() });
      else if (strong !== undefined)
        add({ type: "strong", children: inner(strong) });
      else if (del !== undefined) add({ type: "del", children: inner(del) });
      else if (label !== undefined)
        add({ type: "link", href: href!, children: inner(label) });
      else add({ type: "em", children: inner((star ?? line)!) });
    }
  add(text.slice(at));
  return nodes;
}

const FENCE = /^ {0,3}(`{3,}|~{3,})/;
const HEADING = /^ {0,3}(#{1,6})\s+(.*)$/;
const RULE = /^ {0,3}([-*_])(?:\s*\1){2,}\s*$/;
const QUOTE = /^ {0,3}> ?/;
const ITEM = /^( *)(?:([-*+])|(\d{1,9})[.)])\s+/;
const DIVIDER = /^\s*\|?\s*:?-+:?\s*(?:\|\s*:?-+:?\s*)*\|?\s*$/;

/** A bar inside code or after a backslash does not end a cell. */
const cellsOf = (line: string) => {
  const cells = line.trim().match(/(?:\\.|`[^`]*`|[^|\\]|\\$)+|\|/g) ?? [];
  const texts: string[] = [];
  let cell = "";
  cells.forEach((part, index) => {
    if (part !== "|") cell += part;
    else if (index > 0) {
      texts.push(cell);
      cell = "";
    }
  });
  if (cell.trim()) texts.push(cell);
  return texts.map((text) => text.trim());
};

const isTable = (line: string, next: string | undefined) =>
  line.includes("|") &&
  next !== undefined &&
  next.includes("-") &&
  DIVIDER.test(next) &&
  cellsOf(line).length === cellsOf(next).length;

const startsBlock = (line: string) =>
  [FENCE, HEADING, RULE, QUOTE, ITEM].some((pattern) => pattern.test(line));

const NUMBER = /^[^\p{L}]*\d[^\p{L}]*(?:\p{L}{1,3})?$/u;

export function parseMarkdown(source: string, depth = 0): Block[] {
  const lines = source.replace(/\r\n?/g, "\n").replace(/\t/g, "    ");
  const rest = lines.split("\n");
  const blocks: Block[] = [];
  let i = 0;
  while (i < rest.length) {
    const line = rest[i]!;
    if (!line.trim()) {
      i++;
      continue;
    }
    const fence = FENCE.exec(line)?.[1];
    if (fence) {
      const code: string[] = [];
      for (i++; i < rest.length; i++) {
        const end = rest[i]!.trim();
        if (end.startsWith(fence) && !end.split(fence[0]!).some(Boolean)) {
          i++;
          break;
        }
        code.push(rest[i]!);
      }
      blocks.push({ type: "code", text: code.join("\n") });
      continue;
    }
    const heading = HEADING.exec(line);
    if (heading) {
      blocks.push({
        type: "heading",
        level: heading[1]!.length,
        children: parseInline(
          heading[2]!
            .trimEnd()
            .replace(/(?:^|\s)#+$/, "")
            .trimEnd(),
        ),
      });
      i++;
      continue;
    }
    if (RULE.test(line)) {
      blocks.push({ type: "rule" });
      i++;
      continue;
    }
    if (QUOTE.test(line) && depth < MAX_DEPTH) {
      const quoted: string[] = [];
      for (; i < rest.length && QUOTE.test(rest[i]!); i++)
        quoted.push(rest[i]!.replace(QUOTE, ""));
      blocks.push({
        type: "quote",
        children: parseMarkdown(quoted.join("\n"), depth + 1),
      });
      continue;
    }
    const item = ITEM.exec(line);
    if (item && depth < MAX_DEPTH) {
      const indent = item[1]!.length;
      const ordered = item[3] !== undefined;
      const items: string[][] = [];
      for (; i < rest.length; i++) {
        const text = rest[i]!;
        const next = ITEM.exec(text);
        if (next && next[1]!.length <= indent + 1) {
          if (next[1]!.length < indent || (next[3] !== undefined) !== ordered)
            break;
          items.push([text.slice(next[0].length)]);
          continue;
        }
        const inset = text.length - text.trimStart().length;
        if (!text.trim()) {
          // Goes on after an empty line when what follows belongs to it.
          const after = rest[i + 1] ?? "";
          const goes = ITEM.exec(after);
          if (
            !(goes && (goes[3] !== undefined) === ordered) &&
            !/^ {2,}\S/.test(after)
          )
            break;
        } else if (inset <= indent && startsBlock(text)) break;
        items
          .at(-1)!
          .push(text.slice(Math.min(inset, indent + (ordered ? 3 : 2))));
      }
      blocks.push({
        type: "list",
        start: ordered ? Number(item[3]) : null,
        items: items.map((parts) => parseMarkdown(parts.join("\n"), depth + 1)),
      });
      continue;
    }
    if (isTable(line, rest[i + 1])) {
      const head = cellsOf(line);
      const right = cellsOf(rest[i + 1]!).map((cell) => cell.endsWith(":"));
      const rows: string[][] = [];
      for (i += 2; i < rest.length; i++) {
        const text = rest[i]!;
        if (!text.includes("|") || startsBlock(text)) break;
        const cells = cellsOf(text);
        rows.push(head.map((_, index) => cells[index] ?? ""));
      }
      blocks.push({
        type: "table",
        numeric: head.map(
          (_, index) =>
            right[index] ||
            (index > 0 &&
              rows.length > 0 &&
              rows.every((row) => NUMBER.test(row[index]!) || !row[index])),
        ),
        head: head.map((cell) => parseInline(cell)),
        rows: rows.map((row) => row.map((cell) => parseInline(cell))),
      });
      continue;
    }
    const text = [line.trim()];
    for (i++; i < rest.length; i++) {
      const next = rest[i]!;
      if (!next.trim() || startsBlock(next) || isTable(next, rest[i + 1]))
        break;
      text.push(next.trim());
    }
    blocks.push({ type: "paragraph", children: parseInline(text.join("\n")) });
  }
  return blocks;
}
