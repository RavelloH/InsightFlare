import {
  type AnswerCard,
  type AnswerProposal,
  canSaveCard,
  type ProposedChange,
} from "@/lib/ai/conversations";
import { DASHBOARD_NAME_MAX } from "@/lib/custom-dashboards/contract/resource";
import {
  decodeFunnelConfig,
  type FunnelStepV2,
} from "@/lib/edge/analytics/contract/funnel-config";
import type { Env } from "@/lib/edge/types";
import { toolsFor } from "@/lib/mcp/analytics";
import { annotationTimeCandidates } from "@/lib/site-annotations/annotation-time";

import { agentPrincipal, type AgentSite } from "./access";
import { isObject, type Json, listOf } from "./card-query";
import type { CliPage } from "./cli";
import { filterErrorHelp } from "./cli-help";
import { round } from "./cli-read";
import { createLookup } from "./lookup";
import { CliUsageError, Ranges } from "./ranges";
import { conditionOf, readSteps } from "./steps";

const MAX_PROPOSALS = 4;
const QUERIES_PER_PROPOSAL = 6;
/** How many queries of D1 a call takes at most. */
export const proposalQueries = (proposals: unknown) =>
  Math.min(listOf(proposals).length, MAX_PROPOSALS) * QUERIES_PER_PROPOSAL;
const MAX_NAME = 120;
const MAX_DESCRIPTION = 2_000;
const HOUR_MS = 3_600_000;
const MAX_WINDOW_HOURS = 24 * 90;
const PROPOSAL_ID = /^[A-Za-z][A-Za-z0-9_-]{0,39}$/;

export interface ProposalInput {
  env: Env;
  userId: string;
  /** What the user may read at this moment. */
  sites: readonly AgentSite[];
  /** Whether an administrator shares event properties, regions and cities. */
  details: boolean;
  page: CliPage;
  timeZone: string;
  now: number;
  signal: AbortSignal;
  /** A card of this conversation, by its id. */
  card: (id: string) => AnswerCard | null;
  save: (proposal: Omit<AnswerProposal, "created">) => void;
}

const refuse = (text: string): never => {
  throw new CliUsageError(text);
};

const textOf = (value: unknown, what: string, max: number): string => {
  const text = typeof value === "string" ? value.trim() : "";
  if (!text) refuse(`It needs "${what}".`);
  // Counted as it is when it is saved.
  if (text.length > max) refuse(`"${what}" has at most ${max} characters.`);
  return text;
};

/** Checks what the model wants to propose and tries it on the present data. */
export function createProposals(input: ProposalInput) {
  const { env, sites, details, page, now, signal } = input;
  const ranges = new Ranges(now, input.timeZone);
  const { siteOf, readDefinitions, checkEventNames } = createLookup(
    env,
    sites,
    page.siteId,
  );

  const filterOf = (value: unknown): string =>
    typeof value === "string" && value.trim()
      ? conditionOf(value, details)
      : refuse(`It needs a "filter".\n${filterErrorHelp(details)}`);

  /** People often ask again for what they already have. */
  const assertNew = async (
    siteId: string,
    kind: "goal" | "funnel",
    name: string,
    conditions: readonly string[],
    windowMs: number | null = null,
  ) => {
    for (const saved of await readDefinitions(siteId, -1)) {
      if (saved.kind !== kind) continue;
      let same = saved.name.trim().toLowerCase() === name.toLowerCase();
      try {
        const funnel =
          kind === "funnel"
            ? decodeFunnelConfig(saved.configVersion, saved.configJson)
            : null;
        const own = funnel
          ? funnel.steps.map((step) => step.filterDsl)
          : [(JSON.parse(saved.configJson) as Json).filterDsl];
        same ||=
          (funnel?.conversionWindowMs ?? null) === windowMs &&
          JSON.stringify(own) === JSON.stringify(conditions);
      } catch {
        // The name still tells them apart.
      }
      if (same)
        refuse(
          `The ${kind} "${saved.name}" is saved already. Tell the user, or propose something that differs in its name and conditions.`,
        );
    }
  };

  function readAnnotation(entry: Json): {
    change: ProposedChange;
    text: string;
  } {
    const name = textOf(entry.name, "name", MAX_NAME);
    const description =
      entry.text === undefined
        ? ""
        : textOf(entry.text, "text", MAX_DESCRIPTION);
    const at = textOf(entry.at, "at", 40);
    const day = /^\d{4}-\d\d-\d\d$/.test(at);
    const [occurredAt, later] = annotationTimeCandidates(
      day ? `${at}T00:00` : at.replace(" ", "T"),
      input.timeZone,
    );
    if (occurredAt === undefined)
      return refuse(
        `"at" is a day like 2026-12-20 or a minute like 2026-12-20T14:00.`,
      );
    if (later !== undefined && !day)
      refuse(
        "The clocks go back on that day, so this minute comes twice. Take one before or after that hour, or ask the user.",
      );
    return {
      change: {
        kind: "annotation",
        name,
        description,
        occurredAt,
        timeZone: input.timeZone,
      },
      text: `At ${ranges.timeOf(occurredAt)}.`,
    };
  }

  async function read(
    entry: Json,
    site: AgentSite,
  ): Promise<{ change: ProposedChange; text: string }> {
    if (entry.kind === "annotation") return readAnnotation(entry);
    const range = ranges.ofPage(page.from, page.to);
    const { from, to } = range;
    if (entry.kind === "goal") {
      const name = textOf(entry.name, "name", MAX_NAME);
      const filterDsl = filterOf(entry.filter);
      await checkEventNames(site.id, filterDsl);
      await assertNew(site.id, "goal", name, [filterDsl]);
      const { data } = (await toolsFor(
        env,
        agentPrincipal(input.userId, site.teamId, sites, details),
        signal,
        now,
      )("query", {
        type: "goal",
        view: "summary",
        subject: { type: "site", id: site.id },
        timeRange: {
          kind: "absolute",
          from: new Date(from).toISOString(),
          to: new Date(to).toISOString(),
          timeZone: input.timeZone,
        },
        params: { expression: filterDsl },
      })) as {
        data: {
          summary: { sessions: { total: number; converted: number } };
        };
      };
      const { total, converted } = data.summary.sessions;
      return {
        change: {
          kind: "goal",
          name,
          filterDsl,
          result: { from, to, counts: [total, converted] },
        },
        text: `${range.label}: ${converted} of ${total} sessions reach it.`,
      };
    }
    const name = textOf(entry.name, "name", MAX_NAME);
    const steps = listOf(entry.steps)
      .filter(isObject)
      .map((step, index): FunnelStepV2 => {
        const filterDsl = filterOf(step.filter);
        return {
          id: `step-${index + 1}`,
          ...(step.name === undefined
            ? {}
            : { name: textOf(step.name, "name", MAX_NAME) }),
          filterDsl,
        };
      });
    const hours = entry.within_hours;
    if (
      hours !== undefined &&
      !(typeof hours === "number" && hours > 0 && hours <= MAX_WINDOW_HOURS)
    )
      refuse(`"within_hours" is a number of hours up to ${MAX_WINDOW_HOURS}.`);
    const config = {
      filterDslVersion: 1 as const,
      progressionScope:
        hours === undefined ? ("session" as const) : ("visitor" as const),
      conversionWindowMs:
        hours === undefined ? null : Math.round(Number(hours) * HOUR_MS),
      steps,
    };
    const conditions = steps.map(({ filterDsl }) => filterDsl);
    await checkEventNames(site.id, conditions.join(" and "));
    await assertNew(
      site.id,
      "funnel",
      name,
      conditions,
      config.conversionWindowMs,
    );
    const reached = await readSteps(
      env,
      site.id,
      range,
      input.timeZone,
      config,
    );
    const counts = reached.map(({ progression }) => progression.count);
    const who = config.progressionScope === "session" ? "sessions" : "visitors";
    return {
      change: {
        kind: "funnel",
        name,
        progressionScope: config.progressionScope,
        conversionWindowMs: config.conversionWindowMs,
        steps,
        result: { from, to, counts },
      },
      text: `${range.label}: ${counts.map((count, index) => `step ${index + 1}: ${count} ${who}`).join(", ")}${counts[0] ? `; ${round((counts.at(-1)! / counts[0]) * 100, 1)}% complete it` : ""}.`,
    };
  }

  async function make(entry: Json): Promise<string> {
    const { id, kind } = entry;
    if (typeof id !== "string" || !PROPOSAL_ID.test(id))
      return refuse('It needs an "id" of letters and digits, e.g. "signup".');
    const ready = (text: string) =>
      `${String(kind)} ${id} is shown to the user, who decides. ${text}`.trim();
    if (kind === "dashboard") {
      const wanted = [...new Set(listOf(entry.cards).map(String))];
      if (wanted.length === 0)
        refuse('It needs "cards", the ids of cards that you made before.');
      const cards = wanted.map((cardId) => {
        const card = input.card(cardId);
        if (!card)
          return refuse(
            `There is no card "${cardId}" in this conversation. Make it with cards first.`,
          );
        if (!canSaveCard(card))
          refuse(
            `The card "${cardId}" draws a result, which a dashboard cannot read again. Make one with data that it reads itself. When no such data has it, tell the user that a dashboard cannot show this, and stop.`,
          );
        return { card: card.card, size: card.size };
      });
      input.save({
        id,
        site: null,
        change: {
          kind,
          name: textOf(entry.name, "name", DASHBOARD_NAME_MAX),
          cards,
        },
      });
      return ready("");
    }
    if (kind !== "goal" && kind !== "funnel" && kind !== "annotation")
      return refuse('"kind" is goal, funnel, annotation or dashboard.');
    const site = siteOf(
      entry.site === undefined ? undefined : String(entry.site),
    );
    if (!site.canManage)
      refuse(
        `The user may only read ${site.name}. An owner or administrator of its team can add a ${kind}.`,
      );
    const { change, text } = await read(entry, site);
    // Not everything it reads ends with the signal.
    signal.throwIfAborted();
    input.save({ id, site: { id: site.id, name: site.name }, change });
    return ready(text);
  }

  return {
    async exec(value: unknown): Promise<{ text: string; failed: boolean }> {
      const list = listOf(value).filter(isObject);
      if (list.length === 0)
        return { text: 'Error: "proposals" is a list.', failed: true };
      let failed = true;
      const texts: string[] = [];
      for (const entry of list.slice(0, MAX_PROPOSALS)) {
        try {
          signal.throwIfAborted();
          texts.push(await make(entry));
          failed = false;
        } catch (error) {
          if (signal.aborted || !(error instanceof CliUsageError)) throw error;
          texts.push(
            `Error: ${String(entry.id ?? "?")} was not proposed. ${error.message}`,
          );
        }
      }
      if (list.length > MAX_PROPOSALS)
        texts.push(`Only the first ${MAX_PROPOSALS} were proposed.`);
      return { text: texts.join("\n\n"), failed };
    },
  };
}
