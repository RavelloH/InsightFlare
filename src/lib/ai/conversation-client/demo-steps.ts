import type {
  AnswerCard,
  AnswerStep,
  ConversationPage,
} from "@/lib/ai/conversations";

/** A step of a preset answer with what it found. */
export type DemoStep = Pick<AnswerStep, "tool" | "why" | "input"> & {
  output: string;
};

interface DemoTable {
  columns: readonly string[];
  rows: readonly (readonly (string | number)[])[];
}

const MAX_ROWS = 12;

/** One point would say nothing about a single day. */
export const demoInterval = ({
  from,
  to,
}: Pick<ConversationPage, "from" | "to">) =>
  to - from <= 2 * 86_400_000 ? "hour" : "day";

/** What a card is drawn from. `names` are those that a command has for what the
 * rows are about and for the value. */
export function demoCardTables(
  { datasets, reference, window }: AnswerCard,
  names?: readonly [by: string, value: string],
): DemoTable[] {
  const time = new Intl.DateTimeFormat("en-CA", {
    timeZone: window.timeZone,
    dateStyle: "short",
    ...(window.interval === "hour" && { timeStyle: "short", hour12: false }),
  });
  return datasets.map((dataset) => {
    const before = reference.find(({ id }) => id === dataset.id);
    const columns = dataset.columns.filter(
      ({ id, semanticType }) =>
        semanticType !== "display-label" &&
        id !== "canvas-other" &&
        // The same as the column that the command names.
        !(
          names &&
          id === "value" &&
          dataset.columns.some((other) => other.id === names[1])
        ),
    );
    const nameOf = ({ id, role }: (typeof columns)[number]) =>
      !names
        ? id
        : role === "dimension"
          ? names[0]
          : id === "value"
            ? names[1]
            : id;
    const measured = columns.filter(({ role }) => role !== "dimension");
    const cell = (
      { values }: (typeof dataset.rows)[number],
      { id, type }: (typeof columns)[number],
    ) => {
      const found = values[id];
      if (found?.kind !== "value") return "-";
      const { value } = found;
      if (typeof value !== "number") return String(value) || '""';
      return type === "instant"
        ? time.format(value).replace(",", "")
        : Math.round(value * 10_000) / 10_000;
    };
    return {
      columns: [
        ...columns.map(nameOf),
        ...(before ? measured.map((column) => `${nameOf(column)}_before`) : []),
      ],
      rows: dataset.rows.map((row, index) => [
        ...columns.map((column) => cell(row, column)),
        ...(before
          ? measured.map((column) => {
              const other = before.rows[index];
              return other ? cell(other, column) : "-";
            })
          : []),
      ]),
    };
  });
}

/** Prints results like the commands of the agent, with their numbers. */
export function demoPrinter(head: string) {
  let count = 0;
  return (title: string, { columns, rows }: DemoTable): string => {
    const id = `r${++count}`;
    return [
      `[${id}] ${title}`,
      head,
      columns.join(" | "),
      ...rows.slice(0, MAX_ROWS).map((cells) => cells.join(" | ")),
      ...(rows.length > MAX_ROWS
        ? [
            `Rows 1-${MAX_ROWS} of ${rows.length}. More: show ${id} --from ${MAX_ROWS + 1}`,
          ]
        : []),
    ].join("\n");
  };
}
