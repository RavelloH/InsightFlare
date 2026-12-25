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

function normalize(text: string): string {
  return text
    .replace(/(\d)(?:,|(?! )\p{Zs})(?=\d{3}(?!\d))/gu, "$1")
    .normalize("NFKC")
    .replace(/\p{Pd}|−/gu, "-");
}

interface Quoted {
  /** "12-16", or "16" when only the day was written. */
  dates: string[];
  times: string[];
  numbers: string[];
}

function readQuoted(source: string): Quoted {
  const dates: string[] = [];
  const times: string[] = [];
  const numbers: string[] = [];
  const day = (month: string | number, date: string) => {
    dates.push(`${Number(month)}-${Number(date)}`);
    return " ";
  };
  const month = (name: string) =>
    MONTHS.findIndex((full) => full.startsWith(name.slice(0, 3))) + 1;
  const rest = normalize(source)
    .replace(/\b\d{4}[-/.](\d{1,2})[-/.](\d{1,2})(?!\d)/g, (_, m, d) =>
      day(m, d),
    )
    .replace(/(?:\d{4}\s*年\s*)?(\d{1,2})\s*月\s*(\d{1,2})\s*日/g, (_, m, d) =>
      day(m, d),
    )
    .replace(
      new RegExp(
        `\\b${MONTH_NAME}\\s+(\\d{1,2})(?:st|nd|rd|th)?\\b(?:,?\\s*\\d{4})?`,
        "gi",
      ),
      (_, name: string, d) => day(month(name.toLowerCase()), d),
    )
    .replace(
      new RegExp(
        `\\b(\\d{1,2})(?:st|nd|rd|th)?\\s+${MONTH_NAME}\\b(?:,?\\s*\\d{4})?`,
        "gi",
      ),
      (_, d, name: string) => day(month(name.toLowerCase()), d),
    )
    .replace(/(\d{1,2})\s*日(?!間|间)/g, (_, d) => {
      dates.push(String(Number(d)));
      return " ";
    })
    .replace(/\b(\d{1,2}):(\d{2})\b/g, (_, h, m) => {
      times.push(`${Number(h)}:${m}`);
      return " ";
    });
  for (const [, digits, unit] of rest.matchAll(
    /(\d+(?:\.\d+)?)\s*(万|萬|億|亿|[km]\b|%|percent\b|パーセント)?/gi,
  )) {
    const value = String(Number(digits));
    // An abbreviated number is a rounded one, so it never matches.
    numbers.push(
      unit && /^(%|percent|パーセント)$/i.test(unit)
        ? `${value}%`
        : `${value}${unit ?? ""}`,
    );
  }
  return { dates, times, numbers };
}

/**
 * Returns the numbers, dates and times in an answer that the data does not
 * contain. Rounding to a whole number or one decimal is accepted, and so are
 * counts of the listed rows ("the top 3"), but not as percentages.
 */
export function findUnknownNumbers(
  findings: readonly string[],
  facts: string,
  rowCount = 0,
): string[] {
  const known = readQuoted(facts);
  const dates = new Set(
    known.dates.flatMap((date) => [date, date.slice(date.indexOf("-") + 1)]),
  );
  const times = new Set(known.times);
  const numbers = new Set<string>();
  for (const raw of known.numbers) {
    numbers.add(raw);
    const value = Number(raw.replace("%", ""));
    if (!Number.isFinite(value)) continue;
    for (const form of [
      String(value),
      String(Math.round(value)),
      String(+value.toFixed(1)),
    ]) {
      numbers.add(form);
      // A percentage may only repeat a percentage.
      if (raw.endsWith("%")) numbers.add(`${form}%`);
    }
  }
  const unknown = new Set<string>();
  for (const finding of findings) {
    const quoted = readQuoted(finding);
    for (const date of quoted.dates) if (!dates.has(date)) unknown.add(date);
    for (const time of quoted.times) if (!times.has(time)) unknown.add(time);
    for (const number of quoted.numbers) {
      const isCount = /^\d+$/.test(number) && Number(number) <= rowCount;
      if (!isCount && !numbers.has(number)) unknown.add(number);
    }
  }
  return [...unknown];
}
