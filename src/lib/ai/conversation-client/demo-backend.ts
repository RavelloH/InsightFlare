import type {
  AnswerCard,
  AnswerStep,
  ConversationActionResult,
  ConversationDetail,
  ConversationEvent,
  ConversationPage,
  ConversationTurn,
} from "@/lib/ai/conversations";
import { MAX_CONVERSATION_TITLE } from "@/lib/ai/conversations";
import {
  fetchOverview,
  fetchPages,
} from "@/lib/dashboard/client/data/overview";
import { fetchReferrers } from "@/lib/dashboard/client/data/referrers";
import {
  intlLocale,
  numberFormat,
  percentFormatWithOneDecimal,
} from "@/lib/dashboard/format";
import type { TimeWindow } from "@/lib/dashboard/query-state";
import {
  analyticsFilterRegistry,
  type FilterDocument,
  parseFilterDsl,
} from "@/lib/filter-contract/index";
import type { Locale } from "@/lib/i18n/config";
import type { AppMessages } from "@/lib/i18n/messages";
import { formatI18nTemplate } from "@/lib/i18n/template";

import type { ConversationBackend, ConversationListener } from "./backend";
import type { DemoCard, DemoCardLabels } from "./demo-cards";
import {
  demoCardTables,
  demoInterval,
  demoPrinter,
  type DemoStep,
} from "./demo-steps";

const DEMO_SITE = "demo-site-001";
const ROWS = 5;
/** About as long as a model thinks, and as its steps take. */
const THINK_MS = 1_200;
const NEXT_MS = 700;
const COMMAND_MS = 450;
const CARD_MS = 250;
const WRITE_MS = 60;
const LETTERS = 6;
/** The number goes up when the shape of what is kept changes. */
const STORAGE_KEY = "insightflare-demo-conversations:3";

const QUESTIONS = ["summary", "compare", "sources", "pages"] as const;
type Question = (typeof QUESTIONS)[number];

interface DemoAnswer {
  steps: DemoStep[];
  text: string;
  cards: AnswerCard[];
}

export interface DemoConversationOptions {
  readonly messages: AppMessages;
  readonly locale: Locale;
  /** The name of a site, when the dashboard knows it. */
  readonly siteName: (siteId: string) => string | undefined;
}

const row = (cells: readonly string[]) => `| ${cells.join(" | ")} |`;
const table = (head: readonly string[], rows: readonly string[][]) =>
  [
    row(head),
    row(head.map((_, index) => (index === 0 ? "---" : "---:"))),
    ...rows.map((cells) =>
      row(cells.map((cell) => cell.replace(/[\\|]/g, "\\$&"))),
    ),
  ].join("\n");

const markOf = (id: DemoCard) => `[[card:${id}]]`;

/** Reads the same data as the pages of the demo, for the preset questions. */
async function answer(
  question: Question,
  page: ConversationPage,
  { messages, locale, siteName }: DemoConversationOptions,
): Promise<DemoAnswer> {
  const copy = messages.conversations.demo;
  const siteId = page.siteId ?? DEMO_SITE;
  const site = siteName(siteId) ?? "Corporate Website";
  const window: TimeWindow = {
    preset: "custom",
    from: page.from,
    to: page.to,
    interval: "day",
    timeZone: page.timeZone,
  };
  const filters: FilterDocument | undefined = page.filter
    ? parseFilterDsl(page.filter, analyticsFilterRegistry)
    : undefined;
  const count = (value: number) => numberFormat(locale, value);
  const why = copy.why;
  const interval = demoInterval(page);
  const dayOf = new Intl.DateTimeFormat("en-CA", { timeZone: page.timeZone });
  const print = demoPrinter(
    [
      site,
      `${dayOf.format(page.from)}..${dayOf.format(page.to - 1)}`,
      page.filter ? `filter: ${page.filter}` : "no filter",
    ].join(" | "),
  );
  const nothing = (command: string): DemoAnswer => ({
    steps: [
      {
        tool: "cli",
        why: why[question],
        input: command,
        output: print(command, { columns: ["(no data)"], rows: [] }),
      },
    ],
    text: formatI18nTemplate(copy.noData, { site }),
    cards: [],
  });
  /** The text with its cards, or with the rows when there are none. */
  const show = async (
    first: { command: string; output: string },
    summary: string,
    details: string,
    labels: DemoCardLabels,
    {
      more,
      layout = (Object.keys(labels) as DemoCard[]).map(markOf).join("\n"),
    }: {
      /** Commands whose results are those of cards. */
      more?: {
        why: string;
        commands: [DemoCard, string, [by: string, value: string]][];
      };
      layout?: string;
    } = {},
  ): Promise<DemoAnswer> => {
    const steps: DemoStep[] = [
      {
        tool: "cli",
        why: why[question],
        input: first.command,
        output: first.output,
      },
    ];
    try {
      const { demoCardInput, readDemoCard } = await import("./demo-cards");
      const cards = await Promise.all(
        Object.entries(labels).map(([id, [title, measure]]) =>
          readDemoCard(
            id as DemoCard,
            { title, measure },
            { id: siteId, name: site },
            page,
          ),
        ),
      );
      if (more)
        steps.push({
          tool: "cli",
          why: more.why,
          input: more.commands.map(([, command]) => command).join("\n"),
          output: more.commands
            .flatMap(([id, command, names]) =>
              demoCardTables(
                cards.find((card) => card.id === id)!,
                names,
              ).map((table) => print(command, table)),
            )
            .join("\n\n"),
        });
      steps.push({
        tool: "cards",
        why: copy.whyCards[question],
        input: demoCardInput(labels, interval),
        output: cards
          .map((card) =>
            [
              `Card ${card.id} is ready. Show it with [[card:${card.id}]].`,
              ...demoCardTables(card).map((table) =>
                print(`card ${card.id}`, table),
              ),
            ].join("\n"),
          )
          .join("\n\n"),
      });
      return { steps, text: `${summary}\n\n${layout}`, cards };
    } catch {
      return { steps, text: `${summary}\n\n${details}`, cards: [] };
    }
  };

  if (question === "compare" || question === "summary") {
    const { data, previousData } = await fetchOverview(
      siteId,
      window,
      filters,
      { includeChange: true },
    );
    const command = "traffic --compare prev";
    if (data.views === 0) return nothing(command);
    const change = (now: number, before: number | undefined) =>
      before
        ? new Intl.NumberFormat(intlLocale(locale), {
            style: "percent",
            signDisplay: "exceptZero",
            maximumFractionDigits: 1,
          }).format(now / before - 1)
        : "—";
    const metrics = [
      ["views", messages.common.views],
      ["visitors", messages.common.visitors],
      ["sessions", messages.common.sessions],
    ] as const;
    const rows = metrics.map(([key, label]) => [
      label,
      count(data[key]),
      previousData ? count(previousData[key]) : "—",
    ]);
    const bounceRate = (value: number) =>
      percentFormatWithOneDecimal(locale, value);
    const details = table(
      [copy.metric, copy.current, copy.previous],
      [
        ...rows,
        [
          messages.common.bounceRate,
          bounceRate(data.bounceRate),
          previousData ? bounceRate(previousData.bounceRate) : "—",
        ],
      ],
    );
    const measures = [
      ["views", "views"],
      ["visitors", "visitors"],
      ["sessions", "sessions"],
      ["bounceRate", "bounce_rate"],
    ] as const;
    const shorter = (value = 0) => Math.round(value * 10_000) / 10_000;
    const first = {
      command,
      output: print(command, {
        columns: measures.flatMap(([, name]) => [name, `${name}_before`]),
        rows: [
          measures.flatMap(([key]) => [
            shorter(data[key]),
            previousData ? shorter(previousData[key]) : "-",
          ]),
        ],
      }),
    };
    const summary = formatI18nTemplate(
      previousData?.views ? copy.compare : copy.compareUnknown,
      {
        site,
        views: count(data.views),
        change: change(data.views, previousData?.views),
      },
    );
    const { views, visitors, sessions, bounceRate: bounces } = messages.common;
    const { titles } = copy;
    if (question === "compare")
      return show(
        first,
        summary,
        details,
        { compare: [titles.compare, views] },
        {
          more: {
            why: why.days,
            commands: [
              [
                "compare",
                `traffic --by ${interval} --compare prev`,
                [interval, "views"],
              ],
            ],
          },
          layout: `${markOf("compare")}\n\n${details}`,
        },
      );
    return show(
      first,
      summary,
      details,
      {
        views: [views, views],
        visitors: [visitors, visitors],
        sessions: [sessions, sessions],
        bounceRate: [bounces, bounces],
        compare: [titles.compare, views],
        channels: [titles.channels, sessions],
        devices: [titles.devices, sessions],
        pages: [titles.pages, views],
      },
      {
        more: {
          why: why.groups,
          commands: [
            [
              "compare",
              `traffic --by ${interval} --compare prev`,
              [interval, "views"],
            ],
            ["channels", "traffic --by channel", ["channel", "sessions"]],
            ["devices", "traffic --by device", ["device", "sessions"]],
            ["pages", "traffic --by page", ["page", "views"]],
          ],
        },
        layout: [
          (["views", "visitors", "sessions", "bounceRate"] as const)
            .map(markOf)
            .join("\n"),
          markOf("compare"),
          copy.summaryGroups,
          [markOf("channels"), markOf("devices")].join("\n"),
          markOf("pages"),
        ].join("\n\n"),
      },
    );
  }

  const bySource = question === "sources";
  const items = bySource
    ? (
        await fetchReferrers(siteId, window, filters, { limit: ROWS })
      ).data.items.map((item) => ({
        name: item.referrer || messages.common.unknown,
        value: item.sessions,
      }))
    : ((
        await fetchPages(siteId, window, filters, { limit: ROWS })
      ).tabs?.path.map(({ label, views }) => ({ name: label, value: views })) ??
      []);
  const rows = items.slice(0, ROWS);
  const [first] = rows;
  const command = `traffic --by ${bySource ? "source" : "page"} --limit ${ROWS}`;
  if (!first) return nothing(command);
  const details = table(
    bySource
      ? [messages.common.referrer, messages.common.sessions]
      : [messages.common.path, messages.common.views],
    rows.map(({ name, value }) => [name, count(value)]),
  );
  const summary = formatI18nTemplate(bySource ? copy.sources : copy.pages, {
    site,
    name: first.name,
    value: count(first.value),
  });
  const output = print(command, {
    columns: bySource ? ["source", "sessions"] : ["page", "views"],
    rows: rows.map(({ name, value }) => [name, value]),
  });
  return show({ command, output }, summary, details, {
    [question]: [
      copy.titles[question],
      bySource ? messages.common.sessions : messages.common.views,
    ],
  });
}

/** Lives in this tab and never calls a model. */
export function createDemoConversations(
  options: () => DemoConversationOptions,
): ConversationBackend {
  const conversations = new Map<string, ConversationDetail>();
  const outputs = new Map<string, string>();
  const listeners = new Set<ConversationListener>();
  /** The latest run of an answer, which is the only one that may change it. */
  const runs = new Map<number, symbol>();
  let turnIds = 0;

  /** Some links of the dashboard load the page again. */
  const save = () => {
    try {
      sessionStorage.setItem(
        STORAGE_KEY,
        JSON.stringify([[...conversations], [...outputs], turnIds]),
      );
    } catch {
      // Browser storage may be unavailable.
    }
  };
  const send = (event: ConversationEvent) => {
    if (event.type !== "text") save();
    for (const { onEvent } of listeners) onEvent(structuredClone(event));
  };
  const sendConversation = ({ conversation }: ConversationDetail) =>
    send({ type: "conversation", conversation });
  const turnOf = (id: string, turnId: number) =>
    conversations.get(id)?.turns.find((turn) => turn.id === turnId);

  /** Changes the answer while it runs. False when it does not any more. */
  const update = (
    id: string,
    turnId: number,
    change: (turn: ConversationTurn) => void,
  ) => {
    const detail = conversations.get(id);
    const turn = turnOf(id, turnId);
    if (!detail || turn?.status !== "running") return false;
    change(turn);
    // Which can change the status.
    const finished = (turn.status as string) !== "running";
    if (finished) turn.finishedAt = Date.now();
    send({ type: "turn", conversationId: id, turn });
    if (finished) {
      detail.conversation.running = false;
      detail.conversation.unread = (turn.status as string) !== "stopped";
      sendConversation(detail);
    }
    return true;
  };

  const pause = (ms: number) =>
    new Promise<void>((resolve) => setTimeout(resolve, ms));

  async function run(id: string, turnId: number): Promise<void> {
    const token = Symbol();
    runs.set(turnId, token);
    const write = (change: (turn: ConversationTurn) => void) =>
      runs.get(turnId) === token && update(id, turnId, change);
    const { messages, ...rest } = options();
    const copy = messages.conversations;
    const turn = turnOf(id, turnId)!;
    const asked = turn.question.trim();
    const question = QUESTIONS.find((key) => copy.examples[key] === asked);
    let text: string;
    let cards: AnswerCard[] = [];
    if (question) {
      const [result] = await Promise.all([
        answer(question, turn.page, { messages, ...rest }),
        pause(THINK_MS),
      ]);
      ({ text, cards } = result);
      const steps: AnswerStep[] = [];
      for (const [index, { output, ...given }] of result.steps.entries()) {
        const step: AnswerStep = {
          ...given,
          id: `demo-${turnId}-${index}`,
          state: "running",
        };
        if (!write((now) => void (now.steps = [...steps, step]))) return;
        await pause(
          NEXT_MS +
            (step.tool === "cards"
              ? cards.length * CARD_MS
              : step.input.split("\n").length * COMMAND_MS),
        );
        steps.push({ ...step, state: "done" });
        const finish = (now: ConversationTurn) => {
          outputs.set(step.id, output);
          now.steps = [...steps];
        };
        if (!write(finish)) return;
        // It reads the result before it goes on.
        await pause(NEXT_MS);
      }
    } else {
      await pause(THINK_MS);
      text = `${copy.demo.unknown}\n\n${QUESTIONS.map(
        (key) => `- ${copy.examples[key]}`,
      ).join("\n")}`;
    }

    const letters = [...text];
    for (let i = 0; i < letters.length; i += LETTERS) {
      const now = turnOf(id, turnId);
      if (now?.status !== "running" || runs.get(turnId) !== token) return;
      const piece = letters.slice(i, i + LETTERS).join("");
      const at = now.text.length;
      now.text += piece;
      send({ type: "text", conversationId: id, turnId, at, text: piece });
      await pause(WRITE_MS);
    }
    write((now) => void Object.assign(now, { status: "done", cards }));
  }

  const start = (id: string, turnId: number) => {
    Object.assign(turnOf(id, turnId)!, {
      status: "running",
      failure: null,
      finishedAt: null,
      steps: [],
      text: "",
      cards: [],
    });
    const running = run(id, turnId);
    const token = runs.get(turnId);
    running.catch(() => {
      // It may have been stopped and started again since.
      if (runs.get(turnId) === token)
        update(id, turnId, (turn) => {
          turn.status = "failed";
          turn.failure = "interrupted";
        });
    });
  };

  try {
    const [details, results, last] = JSON.parse(
      sessionStorage.getItem(STORAGE_KEY) ?? "[[],[],0]",
    ) as [[string, ConversationDetail][], [string, string][], number];
    for (const [id, detail] of details) conversations.set(id, detail);
    for (const [id, text] of results) outputs.set(id, text);
    turnIds = last;
    for (const [id, { turns }] of details)
      for (const turn of turns)
        if (turn.status === "running") start(id, turn.id);
  } catch {
    // Browser storage may be unavailable.
  }

  const result = (id: string, turnId?: number): ConversationActionResult => {
    const detail = conversations.get(id);
    if (!detail) return { ok: false, reason: "not_found" };
    const turn = turnId === undefined ? undefined : turnOf(id, turnId);
    return structuredClone({
      ok: true,
      conversation: detail.conversation,
      ...(turn && { turn }),
    });
  };

  const ask = (
    detail: ConversationDetail,
    question: string,
    page: ConversationPage,
  ): ConversationActionResult => {
    const now = Date.now();
    const turn: ConversationTurn = {
      id: ++turnIds,
      question,
      // The preset answers are about one site.
      page: { ...page, siteId: page.siteId ?? DEMO_SITE },
      status: "running",
      failure: null,
      cut: false,
      steps: [],
      text: "",
      cards: [],
      proposals: [],
      createdAt: now,
      finishedAt: null,
      inputTokens: 0,
      cachedTokens: 0,
      outputTokens: 0,
    };
    detail.turns.push(turn);
    Object.assign(detail.conversation, {
      askedAt: now,
      running: true,
      unread: false,
      siteId: turn.page.siteId,
    });
    const { id } = detail.conversation;
    start(id, turn.id);
    sendConversation(detail);
    return result(id, turn.id);
  };

  return {
    list: async () => ({
      available: true,
      conversations: structuredClone(
        [...conversations.values()]
          .map(({ conversation }) => conversation)
          .sort((a, b) => b.askedAt - a.askedAt),
      ),
    }),
    detail: async (id) => structuredClone(conversations.get(id) ?? null),
    create: async ({ question, page }) => {
      const id = crypto.randomUUID();
      const detail: ConversationDetail = {
        conversation: {
          id,
          title: question.slice(0, MAX_CONVERSATION_TITLE),
          createdAt: Date.now(),
          askedAt: 0,
          running: false,
          unread: false,
          siteId: null,
        },
        turns: [],
      };
      conversations.set(id, detail);
      return ask(detail, question, page);
    },
    act: async (id, action) => {
      const detail = conversations.get(id);
      if (!detail) return { ok: false, reason: "not_found" };
      const { conversation, turns } = detail;
      switch (action.action) {
        case "ask":
          if (conversation.running) return { ok: false, reason: "busy" };
          if (action.replaces !== undefined) {
            if (turns.at(-1)?.id !== action.replaces)
              return { ok: false, reason: "not_last" };
            turns.pop();
          }
          return ask(detail, action.question, action.page);
        case "continue": {
          const last = turns.at(-1);
          if (conversation.running) return { ok: false, reason: "busy" };
          if (last?.id !== action.turnId || last.status === "done")
            return { ok: false, reason: "not_last" };
          Object.assign(conversation, { running: true, unread: false });
          start(id, last.id);
          send({ type: "turn", conversationId: id, turn: last });
          sendConversation(detail);
          return result(id, last.id);
        }
        case "stop":
          update(id, action.turnId, (turn) => {
            turn.status = "stopped";
          });
          return result(id, action.turnId);
        case "rename":
          conversation.title = action.title;
          break;
        case "read":
          conversation.unread = false;
      }
      sendConversation(detail);
      return result(id);
    },
    remove: async (id) => {
      if (id === null) conversations.clear();
      else conversations.delete(id);
      send({ type: "deleted", conversationId: id });
    },
    output: async (_id, _turnId, stepId) => outputs.get(stepId) ?? "",
    listen: (listener) => {
      listeners.add(listener);
      listener.onOpen();
      return () => listeners.delete(listener);
    },
  };
}
