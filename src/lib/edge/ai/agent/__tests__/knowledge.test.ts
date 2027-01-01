import { describe, expect, it } from "vitest";

import {
  type KnowledgeRef,
  lookupHelp,
  printHelp,
} from "@/lib/agent/knowledge/service";
import { chatSkills } from "@/lib/agent/skills/registry";
import { chatCatalogue, chatHelp } from "@/lib/edge/ai/agent/knowledge";
import {
  AGENT_TOOL_NAMES,
  agentTools,
  callKey,
  toolInput,
} from "@/lib/edge/ai/agent/tool-registry";

import { createWorld, openCli } from "./world";

const help = (args: object, details = false) =>
  chatHelp(details, JSON.stringify(args));

const call = (name: string, args: string) => ({
  id: "1",
  type: "function" as const,
  function: { name, arguments: args },
});

/** Bytes of all words that describe tools, without the structure. */
const described = (value: unknown): number =>
  value && typeof value === "object"
    ? Object.entries(value).reduce(
        (sum, [key, x]) =>
          sum +
          (key === "description" && typeof x === "string"
            ? Buffer.byteLength(x)
            : described(x)),
        0,
      )
    : 0;

describe.each([false, true])("help with details=%s", (details) => {
  const catalogue = chatCatalogue(details);
  const entries = catalogue.flatMap((topic) => [
    { topic: topic.id, entry: topic, item: undefined as string | undefined },
    ...(topic.items ?? []).map((x) => ({
      topic: topic.id,
      item: x.id as string | undefined,
      entry: x,
    })),
  ]);
  const resolves = ({ topic, item }: KnowledgeRef) =>
    !("error" in lookupHelp(catalogue, { topic, item }));

  it("keeps the directory and every entry small", () => {
    expect(help({}, details).text.length).toBeLessThan(1_500);
    for (const { topic, item } of entries)
      for (const detail of ["brief", "full", "schema"] as const) {
        const { text, failed } = help({ topic, item, detail }, details);
        expect(failed, `${topic}/${item}`).toBe(false);
        expect(text.length, `${topic}/${item}`).toBeLessThan(12_000);
      }
  });

  it("links only to entries that exist", () => {
    for (const { entry } of entries)
      for (const ref of entry.related ?? []) expect(resolves(ref)).toBe(true);
  });

  it("names only tools of the assistant", () => {
    const all = entries.map(({ entry }) => entry.text?.() ?? "").join("\n");
    expect(all).not.toMatch(
      /save_resource|delete_resource|query_batch|process_filter|discover|get_resource/,
    );
    if (!details) {
      expect(all).not.toMatch(/geo\.region|geo\.city|event\.payload|prop\./);
    }
  });

  it("stays well below the size of the tool list before", () => {
    // It was 16,668 bytes of descriptions, and 16,972 with details.
    expect(described(agentTools(details))).toBeLessThan(10_000);
    expect(agentTools(details).map((x) => x.function.name)).toEqual(
      AGENT_TOOL_NAMES,
    );
  });
});

describe("get_help", () => {
  it("finds entries by other names and in other languages", () => {
    expect(help({ topic: "筛选", item: "语法" }).text).toContain("--filter");
    expect(help({ search: "归因" }).text).toContain("cli/attribution");
    expect(help({ topic: "cards", item: "line" }).text).toMatch(/^line: /);
  });

  it("pages long lists", () => {
    const first = help({ topic: "cards", limit: 3 }).text;
    expect(first).toContain('More with cursor "3".');
    expect(help({ topic: "cards", limit: 3, cursor: "3" }).text).not.toBe(
      first,
    );
  });

  it("suggests instead of returning everything for unknown names", () => {
    const { text, failed } = help({ topic: "sql" });
    expect(failed).toBe(true);
    expect(text).toContain("Try: ");
    expect(text.length).toBeLessThan(300);
    expect(chatHelp(false, "not json").failed).toBe(true);
    expect(printHelp(lookupHelp(chatCatalogue(false), { search: "zzz" }))).toBe(
      "Nothing found. Without arguments this lists the topics.",
    );
  });
});

describe("skills of the assistant", () => {
  it("run as they are written", async () => {
    const world = createWorld();
    for (const skill of chatSkills())
      for (const command of skill.chat.commands) {
        const { text } = await openCli(world.env).exec(command);
        // A name that this site does not have is all that may be missing.
        expect(text, `${skill.id}: ${command}`).not.toMatch(
          /There is no (command|option)|is not a range|does not work here/,
        );
      }
  });
});

describe("calls", () => {
  it("are the same whatever the words for the user and the order say", () => {
    const first = callKey(
      call("get_help", '{"topic":"cli","item":"goal","why":"a"}'),
    );
    expect(
      callKey(call("get_help", '{"why":"b","item":"goal","topic":"cli"}')),
    ).toBe(first);
    expect(callKey(call("cli", '{"commands":"traffic  "}'))).not.toBe(
      callKey(call("cli", '{"commands":"traffic"}')),
    );
    expect(callKey(call("cli", "{cut"))).toBe("cli {cut");
  });

  it("read all arguments of get_help but the words for the user", () => {
    expect(toolInput(call("get_help", '{"topic":"cli","why":"w"}'))).toEqual({
      why: "w",
      input: '{"topic":"cli"}',
      valid: true,
    });
    expect(toolInput(call("get_help", '{"why":"w"}')).valid).toBe(true);
  });
});
