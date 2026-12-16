import { expect, it } from "vitest";

import type { ExploreColumn, ExploreRow } from "./operations/explore";
import { orderExploreRows } from "./event-explore-presentation";

function row(key: string, amount: string | null): ExploreRow {
  return { key, dimensions: {}, measures: { amount } };
}

it("sorts large integer measures exactly and resolves numerical ties deterministically", () => {
  const columns: ExploreColumn[] = [
    {
      id: "amount",
      role: "measure",
      valueType: "decimal",
      nullable: true,
      unit: "minor-unit",
    },
  ];
  const rows = [
    row("c", "9007199254740993"),
    row("b", "9007199254740992"),
    row("z", null),
    row("a", "9007199254740992"),
  ];
  expect(
    orderExploreRows([...rows], columns, {
      id: "amount",
      direction: "asc",
    }).map(({ key }) => key),
  ).toEqual(["a", "b", "c", "z"]);
  expect(
    orderExploreRows(rows, columns, { id: "amount", direction: "desc" }).map(
      ({ key }) => key,
    ),
  ).toEqual(["z", "c", "a", "b"]);
});

it("orders decimals numerically and text dimensions lexically without conflating them", () => {
  const columns: ExploreColumn[] = [
    {
      id: "amount",
      role: "measure",
      valueType: "decimal",
      nullable: false,
      unit: null,
    },
    {
      id: "label",
      role: "dimension",
      valueType: "string",
      nullable: true,
      unit: null,
    },
  ];
  const rows: ExploreRow[] = [
    {
      ...row("y", "2.5"),
      dimensions: { label: { kind: "value", value: "2" } },
    },
    {
      ...row("x", "10.2"),
      dimensions: { label: { kind: "value", value: "10" } },
    },
    row("m", "20"),
  ];
  expect(
    orderExploreRows([...rows], columns, {
      id: "amount",
      direction: "asc",
    }).map(({ key }) => key),
  ).toEqual(["y", "x", "m"]);
  expect(
    orderExploreRows(rows, columns, { id: "label", direction: "asc" }).map(
      ({ key }) => key,
    ),
  ).toEqual(["x", "y", "m"]);
});
