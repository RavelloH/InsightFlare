import { writeFile } from "node:fs/promises";

import { expect, test } from "@playwright/test";

import { assertP3LocalOrigin } from "./support/p3-canvas-browser";

const enabled = process.env.P3_RUN_ISOLATED_DEMO === "1";
const dashboard = "00000000-0000-4000-8000-00000000c001";
type Evidence = {
  method: string;
  data: unknown;
  status: number;
  cardId: string | null;
};
function observe(dashboardId: string) {
  const capture: Evidence[] = [];
  Object.defineProperty(window, "__p3TransformEvidence", { value: capture });
  const original = Worker.prototype.postMessage;
  const workers = new WeakMap<
    Worker,
    Map<number, Pick<Evidence, "method" | "cardId">>
  >();
  Worker.prototype.postMessage = function (
    this: Worker,
    ...args: [
      message: unknown,
      transfer?: Transferable[] | StructuredSerializeOptions,
    ]
  ) {
    const message = args[0] as { id?: number; url?: string; method?: string };
    if (typeof message?.id === "number" && typeof message?.url === "string") {
      const url = new URL(message.url, location.origin);
      if (
        url.origin === location.origin &&
        url.pathname === `/api/private/dashboards/${dashboardId}` &&
        url.searchParams.get("configVersion") === "2"
      ) {
        let entries = workers.get(this);
        if (!entries) {
          const own = new Map<number, Pick<Evidence, "method" | "cardId">>();
          entries = own;
          workers.set(this, own);
          this.addEventListener(
            "message",
            (
              event: MessageEvent<{
                id: number;
                result?: { status: number; payload: unknown };
              }>,
            ) => {
              const meta = own.get(event.data.id);
              if (!meta) return;
              own.delete(event.data.id);
              if (event.data.result && capture.length < 100)
                capture.push({
                  ...meta,
                  status: event.data.result.status,
                  data: event.data.result.payload,
                });
            },
          );
        }
        entries.set(message.id, {
          method: message.method ?? "GET",
          cardId: url.searchParams.get("cardId"),
        });
      }
    }
    return Reflect.apply(original, this, args);
  };
}

test("P3 Standard: author two formula outputs, preview real data, save and reopen", async ({
  page,
  baseURL,
}, info) => {
  test.skip(!enabled, "Opt in only on a local production-format Demo.");
  test.setTimeout(90_000);
  const origin = assertP3LocalOrigin(baseURL ?? "");
  await page.addInitScript(observe, dashboard);
  const getEvidence = () =>
    page.evaluate(
      () =>
        (window as unknown as { __p3TransformEvidence: Evidence[] })
          .__p3TransformEvidence,
    );
  const res = await page.goto(
    new URL(`/en/app/dashboards/${dashboard}`, origin).href,
  );
  expect(res?.status()).toBe(200);
  const grid = page.locator("[data-dashboard-columns]");
  const card = grid.locator('[data-card-id="metric"]');
  const openEditor = async () => {
    await page.getByRole("button", { name: "Edit", exact: true }).click();
    await card.getByRole("heading", { level: 3 }).dblclick();
    const dialog = page.getByRole("dialog").last();
    await dialog.getByRole("button", { name: "Standard", exact: true }).click();
    return dialog;
  };
  const dialog = await openEditor();
  await expect(
    dialog.getByText("Transform definition (JSON)", { exact: false }),
  ).toHaveCount(0);
  await dialog
    .getByRole("button", { name: "Add transform", exact: true })
    .click();
  await dialog
    .getByRole("button", { name: "Apply transform", exact: true })
    .click();
  await expect(dialog.getByRole("alert")).toContainText("expression");
  await dialog.locator('input[aria-label="Expression"]').fill("runs * 2");
  await dialog.getByRole("button", { name: "+ Operand", exact: true }).click();
  await dialog
    .getByRole("textbox", { name: "Operand", exact: true })
    .fill("runs");

  await dialog.locator('input[aria-label="Field"]').fill("count");
  await dialog
    .getByRole("button", { name: "+ Output field ID", exact: true })
    .click();
  await dialog.locator('input[aria-label="Expression"]').nth(1).fill("42");
  const id = await dialog
    .getByRole("textbox", { name: "Output dataset ID", exact: true })
    .inputValue();
  await dialog
    .getByRole("button", { name: "Apply transform", exact: true })
    .click();
  await dialog
    .getByRole("button", { name: "Preview data", exact: true })
    .click();
  await expect
    .poll(
      async () =>
        (await getEvidence()).some(({ method, status, cardId, data }) => {
          if (method !== "POST" || status !== 200 || cardId !== "metric")
            return false;
          const reply = data as {
            data?: {
              datasets?: {
                id: string;
                columns: { id: string }[];
                rows: {
                  values: Record<
                    string,
                    { kind: string; value?: string | number }
                  >;
                }[];
              }[];
            };
          };
          const table = reply.data?.datasets?.find((d) => d.id === id);
          const original = reply.data?.datasets?.find((d) => d.id === "q");
          const source = original?.rows[0]?.values.count;
          const first = table?.rows[0]?.values.result_1;
          const second = table?.rows[0]?.values.result_2;
          return Boolean(
            table?.columns.some((c) => c.id === "result_1") &&
            table.columns.some((c) => c.id === "result_2") &&
            source?.kind === "value" &&
            Number(source.value) > 0 &&
            first?.kind === "value" &&
            Number(first.value) === Number(source.value) * 2 &&
            second?.kind === "value" &&
            Number(second.value) === 42,
          );
        }),
      { timeout: 15_000 },
    )
    .toBe(true);
  await dialog
    .locator('[data-slot="dialog-footer"],[data-slot="drawer-footer"]')
    .getByRole("button", { name: "Apply", exact: true })
    .click();
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect
    .poll(
      async () =>
        (await getEvidence()).some(
          (entry) => entry.method === "PATCH" && entry.status === 200,
        ),
      { timeout: 15_000 },
    )
    .toBe(true);
  const saved = (await getEvidence()).find(
    (entry) => entry.method === "PATCH" && entry.status === 200,
  );
  expect((await page.reload({ waitUntil: "networkidle" }))?.status()).toBe(200);
  const reopened = await openEditor();
  await reopened
    .getByRole("button", { name: "Edit transform", exact: true })
    .click();
  await expect(
    reopened.locator('input[aria-label="Expression"]').first(),
  ).toHaveValue("runs * 2");
  await expect(
    reopened.locator('input[aria-label="Expression"]').nth(1),
  ).toHaveValue("42");
  await reopened.screenshot({
    path: info.outputPath("p3-standard-formula-reopened.png"),
  });
  await writeFile(
    info.outputPath("p3-standard-formula-proof.json"),
    JSON.stringify(
      {
        dashboard,
        preview: ["result_1 = 2 × real q.count", "result_2 = 42"],
        saveStatus: saved?.status,
        documentReload: true,
        reopenedExpressions: await reopened
          .locator('input[aria-label="Expression"]')
          .evaluateAll((inputs) =>
            inputs.map((input) => (input as HTMLInputElement).value),
          ),
      },
      null,
      2,
    ) + "\n",
  );
});
