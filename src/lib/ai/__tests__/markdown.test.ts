import { describe, expect, it } from "vitest";

import { parseInline, parseMarkdown } from "@/lib/ai/markdown";

describe("inline marks of an answer", () => {
  it("reads the marks that models use", () => {
    expect(
      parseInline("本周有 **1,234** 次，`/a*b*` ~~old~~ *new* _it_"),
    ).toEqual([
      "本周有 ",
      { type: "strong", children: ["1,234"] },
      " 次，",
      { type: "code", text: "/a*b*" },
      " ",
      { type: "del", children: ["old"] },
      " ",
      { type: "em", children: ["new"] },
      " ",
      { type: "em", children: ["it"] },
    ]);
    expect(parseInline("**a *b* c** [Pages](/en/app)")).toEqual([
      {
        type: "strong",
        children: ["a ", { type: "em", children: ["b"] }, " c"],
      },
      " ",
      { type: "link", href: "/en/app", children: ["Pages"] },
    ]);
  });

  it("reads a single character", () => {
    expect(parseInline("**1** `a`")).toEqual([
      { type: "strong", children: ["1"] },
      " ",
      { type: "code", text: "a" },
    ]);
  });

  it("leaves everything else as it was written", () => {
    for (const text of [
      "2 * 3 * 4",
      "utm_source_name",
      "an unfinished **bold",
      "<img src=x onerror=alert(1)>",
    ])
      expect(parseInline(text)).toEqual([text]);
    expect(parseInline("\\*not\\* bold")).toEqual(["*not* bold"]);
    expect(parseInline("")).toEqual([]);
  });

  it("does not follow marks without end", () => {
    const deep = "**".repeat(3_000);
    const began = performance.now();
    parseInline(`${deep}a${deep}`);
    parseInline(`x ${"`".repeat(100_000)}`);
    parseMarkdown("> ".repeat(500) + "a");
    parseMarkdown("- ".repeat(500) + "a");
    expect(performance.now() - began).toBeLessThan(2_000);
  });
});

describe("blocks of an answer", () => {
  it("reads headings, paragraphs, rules, quotes and code", () => {
    expect(
      parseMarkdown(
        "## Traffic ##\nup\r\nagain\n\n---\n> said\n> twice\n```js\na | b\n```\nend",
      ),
    ).toEqual([
      { type: "heading", level: 2, children: ["Traffic"] },
      { type: "paragraph", children: ["up\nagain"] },
      { type: "rule" },
      {
        type: "quote",
        children: [{ type: "paragraph", children: ["said\ntwice"] }],
      },
      { type: "code", text: "a | b" },
      { type: "paragraph", children: ["end"] },
    ]);
    expect(parseMarkdown("```\na\n``` b\nc\n````\nend")).toEqual([
      { type: "code", text: "a\n``` b\nc" },
      { type: "paragraph", children: ["end"] },
    ]);
    // While the answer is still written.
    expect(parseMarkdown("```\nselect")).toEqual([
      { type: "code", text: "select" },
    ]);
  });

  it("reads lists and what is inside their items", () => {
    const text = (...words: string[]) => [
      { type: "paragraph", children: words },
    ];
    expect(
      parseMarkdown("- a\n  more\n  - b\n\n- c\n3. d\n4) e\n\nafter"),
    ).toEqual([
      {
        type: "list",
        start: null,
        items: [
          [
            ...text("a\nmore"),
            { type: "list", start: null, items: [text("b")] },
          ],
          text("c"),
        ],
      },
      { type: "list", start: 3, items: [text("d"), text("e")] },
      ...text("after"),
    ]);
    expect(parseMarkdown("- a\n\n  second\n# head")).toEqual([
      { type: "list", start: null, items: [[...text("a"), ...text("second")]] },
      { type: "heading", level: 1, children: ["head"] },
    ]);
  });

  it("reads tables and which columns hold numbers", () => {
    const [table] = parseMarkdown(
      "| Page | Views | Change |\n|---|:--:|--:|\n| `/a|b` | 1,234 | +5% |\n| /c\\|d | 56 |\n\nNext",
    );
    expect(table).toEqual({
      type: "table",
      numeric: [false, true, true],
      head: [["Page"], ["Views"], ["Change"]],
      rows: [
        [[{ type: "code", text: "/a|b" }], ["1,234"], ["+5%"]],
        [["/c|d"], ["56"], []],
      ],
    });
    expect(parseMarkdown("a | b\n--- | ---\n1 | x")[0]).toMatchObject({
      numeric: [false, false],
      rows: [[["1"], ["x"]]],
    });
    expect(
      parseMarkdown("a | b\n--- | ---\n1 | x\n## C# | F#\n### Now ###"),
    ).toMatchObject([
      { type: "table", rows: [[["1"], ["x"]]] },
      { type: "heading", level: 2, children: ["C# | F#"] },
      { type: "heading", level: 3, children: ["Now"] },
    ]);
    // The line below has another number of columns.
    expect(parseMarkdown("a | b\n---")[0]).toMatchObject({
      type: "paragraph",
    });
  });
});
