import {
  growthToOverage,
  listPrice,
  listTotal,
  monthlyAccountUsage,
  overage,
  overageTotal,
  type Snapshot,
  STEP_LABELS,
  type Usage,
  windowDays,
  withLogStorage,
  WRITE_STEPS,
  writeUsage,
} from "./model";
import {
  BASE_FEE_USD,
  PRICING_AS_OF,
  rateOf,
  type Resource,
  RESOURCES,
  STORAGE_RATES,
} from "./pricing";

const number = (value: number, digits = 0) =>
  value.toLocaleString("en-US", {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  });
const quantity = (value: number) =>
  number(value, Math.abs(value) < 10 ? 3 : Math.abs(value) < 1000 ? 1 : 0);
const usd = (value: number) => `$${value.toFixed(4)}`;
const cents = (value: number) => `$${value.toFixed(2)}`;
const percent = (value: number, total: number) =>
  total ? `${((value / total) * 100).toFixed(1)}%` : "-";
const change = (before: number, after: number) =>
  before
    ? `${after >= before ? "+" : ""}${((after / before - 1) * 100).toFixed(1)}%`
    : "-";

function table(head: string[], rows: string[][]): string {
  const line = (cells: string[]) => `| ${cells.join(" | ")} |`;
  return [
    line(head),
    line(head.map((_, index) => (index ? "---:" : "---"))),
    ...rows.map(line),
  ].join("\n");
}

const rateText = (resource: Resource) => {
  const rate = rateOf(resource);
  return `$${rate.usd} / ${rate.per === 1 ? "" : "M "}${rate.unit}`;
};

const title = (snapshot: Snapshot) =>
  `${snapshot.from} to ${snapshot.to}, ${number(snapshot.records)} records`;

function byResource(usage: Usage, records: number): string {
  const total = listTotal(usage);
  const ranked = RESOURCES.filter((resource) => usage[resource]).sort(
    (a, b) =>
      Number(Boolean(rateOf(a).planned)) - Number(Boolean(rateOf(b).planned)) ||
      listPrice(usage, b) - listPrice(usage, a),
  );
  return table(
    [
      "Resource",
      "Used",
      "Unit price",
      "List price",
      "Share",
      "Per 1,000 records",
    ],
    [
      ...ranked.map((resource) => {
        const price = listPrice(usage, resource);
        const planned = rateOf(resource).planned;
        return [
          rateOf(resource).label + (planned ? " (not charged yet)" : ""),
          quantity(usage[resource]!),
          rateText(resource),
          usd(price),
          planned ? "-" : percent(price, total),
          `$${((price / records) * 1000).toFixed(6)}`,
        ];
      }),
      [
        "**Total charged**",
        "",
        "",
        `**${usd(total)}**`,
        "",
        `**$${((total / records) * 1000).toFixed(6)}**`,
      ],
    ],
  );
}

function byStep(snapshot: Snapshot): string {
  const total = listTotal(writeUsage(snapshot));
  return table(
    ["Step", "List price", "Share", "Largest items"],
    WRITE_STEPS.map((step) => ({
      step,
      usage: withLogStorage(snapshot.steps[step]),
    }))
      .sort((a, b) => listTotal(b.usage) - listTotal(a.usage))
      .map(({ step, usage }) => [
        STEP_LABELS[step],
        usd(listTotal(usage)),
        percent(listTotal(usage), total),
        RESOURCES.filter((resource) => !rateOf(resource).planned)
          .sort((a, b) => listPrice(usage, b) - listPrice(usage, a))
          .slice(0, 3)
          .filter((resource) => listPrice(usage, resource) > 0)
          .map(
            (resource) =>
              `${rateOf(resource).label} ${usd(listPrice(usage, resource))}`,
          )
          .join(", "),
      ]),
  );
}

export function forecastReport(snapshot: Snapshot, growths: number[]): string {
  const now = monthlyAccountUsage(snapshot);
  const resources = RESOURCES.filter((resource) => !rateOf(resource).planned);
  const used = resources
    .map((resource) => ({
      resource,
      share: (now[resource] ?? 0) / rateOf(resource).included,
      growth: growthToOverage(snapshot, resource),
    }))
    .sort((a, b) => b.share - a.share);
  const months = growths.map((growth) => monthlyAccountUsage(snapshot, growth));
  return [
    "## Bill: a 30-day month at this pace, whole account",
    "",
    table(
      [
        "Resource",
        "Month",
        "Included",
        "Used of included",
        "Charged from write growth",
      ],
      used.map(({ resource, share, growth }) => [
        rateOf(resource).label,
        quantity(now[resource] ?? 0),
        number(rateOf(resource).included),
        `${(share * 100).toFixed(2)}%`,
        growth === null ? "-" : `${number(growth, 1)}x`,
      ]),
    ),
    "",
    `Usage charges on top of the $${BASE_FEE_USD} plan when only the write path grows:`,
    "",
    table(
      ["Resource", ...growths.map((growth) => `${growth}x`)],
      [
        ...resources
          .filter((resource) =>
            months.some((month) => overage(month, resource)),
          )
          .map((resource) => [
            rateOf(resource).label,
            ...months.map((month) => cents(overage(month, resource))),
          ]),
        [
          "**Total**",
          ...months.map((month) => `**${cents(overageTotal(month))}**`),
        ],
      ],
    ),
  ].join("\n");
}

function storedReport(snapshot: Snapshot): string[] {
  const { stored } = snapshot;
  if (!stored) return [];
  const added = (stored.d1Added / windowDays(snapshot)) * 30;
  const left = STORAGE_RATES.d1.includedGb - stored.accountD1;
  const year = stored.d1Added * 12 * STORAGE_RATES.d1.usdPerGbMonth;
  return [
    "",
    "## Stored data",
    "",
    table(
      ["Store", "This Worker, GB", "Account, GB", "Included, GB", "Unit price"],
      (
        [
          ["d1", stored.d1, stored.accountD1],
          ["objects", stored.objects, stored.accountObjects],
        ] as const
      ).map(([store, own, account]) => [
        STORAGE_RATES[store].label,
        number(own, 3),
        number(account, 3),
        number(STORAGE_RATES[store].includedGb),
        `$${STORAGE_RATES[store].usdPerGbMonth} / GB-month`,
      ]),
    ),
    "",
    `D1 grew by ${number(stored.d1Added * 1000, 1)} MB in this window. ` +
      `Keeping that for a year lists at ${usd(year)}.` +
      (added > 0 && left > 0
        ? ` At this pace the account passes the included ${STORAGE_RATES.d1.includedGb} GB in about ${number(left / added)} months.`
        : ""),
  ];
}

export function costReport(snapshot: Snapshot): string {
  const usage = writeUsage(snapshot);
  const tables = Object.entries(snapshot.d1Tables ?? {}).slice(0, 12);
  return [
    `# Write path cost of ${snapshot.script}`,
    "",
    `${title(snapshot)}. Prices as of ${PRICING_AS_OF}.`,
    "",
    "## List price by resource",
    "",
    "Every unit billed, as if the included amounts were already used up.",
    "",
    byResource(usage, snapshot.records),
    "",
    "## List price by step",
    "",
    byStep(snapshot),
    "",
    forecastReport(snapshot, [1, 2, 5, 10, 50]),
    ...storedReport(snapshot),
    ...(tables.length
      ? [
          "",
          "## D1 rows written by table (all statements)",
          "",
          table(
            ["Table", "Rows"],
            tables.map(([name, rows]) => [name, number(rows)]),
          ),
        ]
      : []),
    "",
    "## Checks",
    "",
    table(
      ["Measure", "Value"],
      Object.entries(snapshot.checks).map(([name, value]) => [
        name,
        typeof value === "number" ? number(value) : value,
      ]),
    ),
    "",
  ].join("\n");
}

export function compareReport(before: Snapshot, after: Snapshot): string {
  const usages = [before, after].map(writeUsage) as [Usage, Usage];
  const daily = (snapshot: Snapshot, usage: Usage, resource: Resource) =>
    listPrice(usage, resource) / windowDays(snapshot);
  const perThousand = (snapshot: Snapshot, value: number) =>
    (value / snapshot.records) * 1000;
  const resources = RESOURCES.filter((resource) =>
    usages.some((usage) => usage[resource]),
  );
  const row = (
    label: string,
    prices: [number, number],
    days: [number, number],
  ) => [
    label,
    usd(days[0]),
    usd(days[1]),
    change(days[0], days[1]),
    `$${perThousand(before, prices[0]).toFixed(6)}`,
    `$${perThousand(after, prices[1]).toFixed(6)}`,
    change(perThousand(before, prices[0]), perThousand(after, prices[1])),
  ];
  const head = [
    "",
    "Before / day",
    "After / day",
    "Change",
    "Before / 1,000 records",
    "After / 1,000 records",
    "Change",
  ];
  const totals = usages.map((usage) => listTotal(usage)) as [number, number];
  const steps = (step: (typeof WRITE_STEPS)[number]) =>
    [before, after].map((snapshot) =>
      listTotal(withLogStorage(snapshot.steps[step])),
    ) as [number, number];
  const perDay = (prices: [number, number]): [number, number] => [
    prices[0] / windowDays(before),
    prices[1] / windowDays(after),
  ];
  return [
    "# Write path cost, before and after",
    "",
    `- Before: ${title(before)}`,
    `- After: ${title(after)}`,
    "",
    "List prices. Compare per 1,000 records when the traffic differs.",
    "",
    table(
      ["Resource", ...head.slice(1)],
      [
        ...resources.map((resource) =>
          row(
            rateOf(resource).label +
              (rateOf(resource).planned ? " (not charged yet)" : ""),
            [listPrice(usages[0], resource), listPrice(usages[1], resource)],
            [
              daily(before, usages[0], resource),
              daily(after, usages[1], resource),
            ],
          ),
        ),
        row("**Total charged**", totals, perDay(totals)),
      ],
    ),
    "",
    table(
      ["Step", ...head.slice(1)],
      WRITE_STEPS.map((step) =>
        row(STEP_LABELS[step], steps(step), perDay(steps(step))),
      ),
    ),
    "",
    "Usage charges for the whole account in a 30-day month: " +
      `${cents(overageTotal(monthlyAccountUsage(before)))} before, ` +
      `${cents(overageTotal(monthlyAccountUsage(after)))} after.`,
    "",
  ].join("\n");
}

/** Price usage typed in by hand or taken from a bill, without a snapshot. */
export function priceReport(input: Usage): string {
  const usage =
    input.logStorageGbMonth === undefined ? withLogStorage(input) : input;
  return [
    table(
      ["Resource", "Used", "List price", "Above included amount"],
      [
        ...RESOURCES.filter((resource) => usage[resource]).map((resource) => [
          rateOf(resource).label +
            (rateOf(resource).planned ? " (not charged yet)" : ""),
          quantity(usage[resource]!),
          usd(listPrice(usage, resource)),
          cents(overage(usage, resource)),
        ]),
        [
          "**Total charged**",
          "",
          `**${usd(listTotal(usage))}**`,
          `**${cents(overageTotal(usage))}**`,
        ],
      ],
    ),
    "",
  ].join("\n");
}
