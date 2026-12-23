import type { CustomDomConfig } from "@insightflare/sdk-config/custom-dom";
import {
  acceptsCustomDom,
  validCustomDom,
} from "@insightflare/sdk-config/custom-dom";
import { expect, it } from "vitest";
const cfg = {
  maxPerMinute: 2,
  rules: [
    {
      source: "if:analytics:article_bookmark",
      target: "article_bookmark",
      fields: [
        {
          from: "state",
          to: "state",
          type: "enum",
          values: ["added", "removed"],
        },
      ],
      fixed: { area: "docs" },
    },
  ],
} satisfies CustomDomConfig;
it("requires explicit names, unique ordinary targets, safe primitives and bounded fixed labels", () => {
  expect(validCustomDom(cfg)).toBe(true);
  const rule = cfg.rules[0];
  for (const changed of [
    { source: "click" },
    { source: "message" },
    { source: "if:analytics:*" },
    { target: "#purchase" },
    { target: "@purchase" },
    { fixed: { privateToken: "x" } },
    { fixed: { state: true } },
    { fixed: { area: { unsafe: 1 } } },
  ])
    expect(validCustomDom({ ...cfg, rules: [{ ...rule, ...changed }] })).toBe(
      false,
    );
});
it("validates fixed labels, enum projection and rejects extra detail at ingest", () => {
  expect(
    acceptsCustomDom(cfg, "article_bookmark", { state: "added", area: "docs" }),
  ).toBe(true);
  for (const data of [
    { state: "added" },
    { area: "docs", state: "secret" },
    { area: "bad" },
    { area: "docs", extra: "private" },
  ])
    expect(acceptsCustomDom(cfg, "article_bookmark", data)).toBe(false);
  expect(acceptsCustomDom(cfg, "@purchase", { area: "docs" })).toBe(false);
});
