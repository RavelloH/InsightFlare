const MAX_FINDINGS = 4;
const MAX_FINDING_LENGTH = 400;

const MONTHS = [
  "january",
  "february",
  "march",
  "april",
  "may",
  "june",
  "july",
  "august",
  "september",
  "october",
  "november",
  "december",
];
const MONTH_NAME =
  "(jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\\.?";
/** Other four-digit numbers after a date are values: "On May 3, 1834 views". */
const YEAR = "(?:,?\\s*((?:19|20)\\d{2})\\b)?";

/** Plain sentences: list markers and Markdown emphasis are dropped. */
export function parseFindings(text: string): string[] {
  return text
    .split(/\r?\n/)
    .map((line) =>
      line
        .replace(/^\s*(?:[-*•]|\d{1,2}[.)、](?!\d))\s*/u, "")
        .replace(/\*\*|__|`/g, "")
        .trim(),
    )
    .filter((line) => line !== "" && !/^#/.test(line))
    .slice(0, MAX_FINDINGS)
    .map((line) => line.slice(0, MAX_FINDING_LENGTH));
}

/** Digit groups are left as "1,834", which tells them from a year. */
function normalize(text: string): string {
  return (
    text
      .replace(/[０-９]+(?:，[０-９]{3})*/g, (digits) =>
        digits.normalize("NFKC"),
      )
      .replace(/，/g, ", ")
      .replace(/(\d)(?! )\p{Zs}(?=\d{3}(?!\d))/gu, "$1,")
      .normalize("NFKC")
      // Long dashes are punctuation. The others may be a minus sign.
      .replace(/[—―〜〰]/g, " ")
      .replace(/\p{Pd}|−/gu, "-")
  );
}

interface Quoted {
  /** "2026-12-16", or only the parts that were written: "12-16" or "16". */
  dates: string[];
  /** Dates after a month name, whose year may be a value: "May 3, 2000 views". */
  looseDates: Set<string>;
  times: string[];
  numbers: string[];
}

function readQuoted(source: string): Quoted {
  const dates: string[] = [];
  const looseDates = new Set<string>();
  const times: string[] = [];
  const numbers: string[] = [];
  const day = (
    year: string | undefined,
    month: string | number,
    date: string,
  ) => {
    dates.push([...(year ? [year] : []), month, date].map(Number).join("-"));
    return " ";
  };
  const looseDay = (year: string | undefined, name: string, date: string) => {
    day(year, month(name.toLowerCase()), date);
    looseDates.add(dates.at(-1)!);
    return " ";
  };
  const month = (name: string) =>
    MONTHS.findIndex((full) => full.startsWith(name.slice(0, 3))) + 1;
  const rest = normalize(source)
    .replace(/\b(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})(?!\d)/g, (_, y, m, d) =>
      day(y, m, d),
    )
    .replace(
      /(?:(\d{4})\s*年\s*)?(\d{1,2})\s*月\s*(\d{1,2})\s*日/g,
      (_, y, m, d) => day(y, m, d),
    )
    .replace(
      new RegExp(
        `\\b${MONTH_NAME}\\s+(\\d{1,2})(?!,\\d{3}(?!\\d))(?:st|nd|rd|th)?\\b${YEAR}`,
        "gi",
      ),
      (_, name: string, d, y) => looseDay(y, name, d),
    )
    .replace(
      new RegExp(
        `\\b(\\d{1,2})(?:st|nd|rd|th)?\\s+${MONTH_NAME}\\b${YEAR}`,
        "gi",
      ),
      (_, d, name: string, y) => looseDay(y, name, d),
    )
    .replace(/(\d{1,2})\s*日(?!間|间)/g, (_, d) => {
      dates.push(String(Number(d)));
      return " ";
    })
    .replace(/\b(\d{1,2}):(\d{2})\b/g, (_, h, m) => {
      times.push(`${Number(h)}:${m}`);
      return " ";
    })
    .replace(/(\d),(?=\d{3}(?!\d))/g, "$1");
  // "-5" and "-$5" are negative. "3-5" is a range.
  for (const [, minus, digits, unit] of rest.matchAll(
    /(?:(?<![a-z0-9%)])(-)(?:[a-z]{0,3}\p{Sc})?)?(\d+(?:\.\d+)?)\s*(万|萬|億|亿|[km]\b|%|percent\b|パーセント)?/giu,
  )) {
    const value = `${minus ?? ""}${Number(digits)}`;
    // An abbreviated number is a rounded one, so it never matches.
    numbers.push(
      unit && /^(%|percent|パーセント)$/i.test(unit)
        ? `${value}%`
        : `${value}${unit ?? ""}`,
    );
  }
  return { dates, looseDates, times, numbers };
}

/**
 * Returns the numbers, dates and times in an answer that the data does not
 * contain. Rounding to a whole number or one decimal is accepted, and so are
 * counts of the listed rows ("the top 3"), but not as percentages. It does not
 * check that a number is told about the right row.
 */
export function findUnknownNumbers(
  findings: readonly string[],
  facts: string,
  rowCount = 0,
): string[] {
  const known = readQuoted(facts);
  const dates = new Set(
    known.dates.flatMap((date) => {
      const parts = date.split("-");
      return parts.map((_, index) => parts.slice(index).join("-"));
    }),
  );
  const times = new Set(known.times);
  const numbers = new Set<string>();
  // The data gives the size of a fall without a sign: "-93.8%" is the same.
  const falls = [
    ...facts.matchAll(
      /"direction":"down"(?:,"changeAmount":([\d.]+))?(?:,"changePercent":"([\d.]+%)")?/g,
    ),
  ].flatMap(([, ...sizes]) => sizes.filter(Boolean).map((size) => `-${size}`));
  for (const raw of [...known.numbers, ...falls]) {
    numbers.add(raw);
    const sign = raw.startsWith("-") ? "-" : "";
    const value = Number(raw.replace(/^-|%$/g, ""));
    if (!Number.isFinite(value)) continue;
    for (const form of [
      String(value),
      String(Math.round(value)),
      String(+value.toFixed(1)),
    ]) {
      numbers.add(sign + form);
      // A percentage may only repeat a percentage.
      if (raw.endsWith("%")) numbers.add(`${sign}${form}%`);
    }
  }
  const unknown = new Set<string>();
  for (const finding of findings) {
    const quoted = readQuoted(finding);
    for (const date of quoted.dates) {
      // "On December 17, 2000 views": the year is a value of the data.
      const [, count = "", day = ""] = /^(\d{4})-(.+)$/.exec(date) ?? [];
      const yearIsCount =
        quoted.looseDates.has(date) && dates.has(day) && numbers.has(count);
      if (!dates.has(date) && !yearIsCount) unknown.add(date);
    }
    for (const time of quoted.times) if (!times.has(time)) unknown.add(time);
    for (const number of quoted.numbers) {
      const isCount = /^[1-9]\d*$/.test(number) && Number(number) <= rowCount;
      if (!isCount && !numbers.has(number)) unknown.add(number);
    }
  }
  return [...unknown];
}
