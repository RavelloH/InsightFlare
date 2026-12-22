import type {
  CollectBatchV1,
  CollectRecordV1,
} from "@insightflare/sdk-core/collect-batch-v1";
import { expect, type Page, type Request } from "@playwright/test";

type ApiEnvelope<T> = {
  data?: T;
  ok?: boolean;
};

export async function signIn(
  page: Page,
  username: string,
  password: string,
): Promise<void> {
  await page.context().clearCookies();
  const securityConfig = page.waitForResponse(
    (response) =>
      response.url().includes("/api/public/login-security") &&
      response.request().method() === "GET",
  );
  await page.goto("/zh/login", { waitUntil: "domcontentloaded" });
  expect((await securityConfig).status()).toBe(200);
  await expect(page.locator('button[type="submit"]')).toBeEnabled();
  await page.locator("#username").fill(username);
  await page.locator("#password").fill(password);
  const loginResponse = page.waitForResponse(
    (response) =>
      response.url().includes("/api/public/session") &&
      response.request().method() === "POST",
  );
  await page.locator('button[type="submit"]').click();
  expect((await loginResponse).status()).toBe(200);
  await expect(page).toHaveURL(/\/(?:api\/public\/session|zh\/app)\/?$/);
}

/** Records of one browser SDK batch; empty for any other request. */
export function collectRecords(request: Request): CollectRecordV1[] {
  if (!request.url().endsWith("/submit") || request.method() !== "POST")
    return [];
  try {
    return (request.postDataJSON() as CollectBatchV1).records ?? [];
  } catch {
    return [];
  }
}

export function waitForCollectResponse(
  page: Page,
  expected: { kind: CollectRecordV1["kind"]; pathname: string; name?: string },
) {
  return page.waitForResponse((response) =>
    collectRecords(response.request()).some(
      (record) =>
        record.kind === expected.kind &&
        record.context.pathname === expected.pathname &&
        (expected.name === undefined ||
          (record.kind === "event" && record.name === expected.name)),
    ),
  );
}

/** The signed token the served SDK renews through its script endpoint. */
export async function readCollectToken(
  page: Page,
  siteId: string,
): Promise<string> {
  const token = await page.evaluate(async (siteId) => {
    const response = await fetch(
      `/script.js?siteId=${encodeURIComponent(siteId)}&if_refresh=1`,
      { cache: "no-store" },
    );
    return response.headers.get("x-insightflare-collect-token") || "";
  }, siteId);
  expect(token).toMatch(/^eyJ/);
  return token;
}

export async function createSiteThroughUi(
  page: Page,
  input: {
    domain: string;
    name: string;
    publicSlug: string;
    teamSlug: string;
  },
): Promise<void> {
  await page.goto(`/zh/app/${input.teamSlug}/manage/sites`, {
    waitUntil: "domcontentloaded",
  });
  // The shared creation flow starts with the type selector. Assert that Web is
  // the usable default and that future types cannot be selected from this
  // entry point before proceeding to the Web-specific details form.
  const webType = page.getByRole("radio", { name: /网站|Web/ });
  await expect(webType).toBeVisible({ timeout: 45_000 });
  await expect(webType).toBeChecked();
  await expect(page.getByRole("radio", { name: /应用|App/ })).toBeDisabled();
  await expect(page.getByRole("radio", { name: /服务|Server/ })).toBeDisabled();
  await page.getByRole("button", { name: "下一步" }).click();

  const projectName = page.getByRole("textbox", { name: "项目名称" });
  const domain = page.getByRole("textbox", { name: "域名" });
  const publicSlug = page.getByRole("textbox", { name: /公开.*Slug/ });
  await expect(projectName).toBeEditable();
  await expect(domain).toHaveAttribute("required", "");
  await projectName.fill(input.name);
  await domain.fill(input.domain);
  await publicSlug.fill(input.publicSlug);
  const created = page.waitForResponse(
    (response) =>
      response.url().includes("/api/private/admin/sites") &&
      response.request().method() === "POST",
  );
  await page.getByRole("button", { name: "创建项目" }).click();
  const createResponse = await created;
  expect(createResponse.status()).toBe(200);
  const payload = (await createResponse.json()) as ApiEnvelope<{
    domain: string;
    name: string;
    projectSlug: string;
    projectType: "web" | "app" | "server";
  }>;
  expect(payload).toMatchObject({
    data: { domain: input.domain, name: input.name, projectType: "web" },
    ok: true,
  });
  const routeSlug = payload.data?.projectSlug;
  expect(routeSlug).toBeTruthy();
  await expect(page).toHaveURL(
    new RegExp(`/zh/app/${input.teamSlug}/${routeSlug}/settings$`),
  );
}

/** Open a system event in the generic event detail and check its count. */
export async function verifySystemEventDetail(
  page: Page,
  eventsUrl: string,
  name: string,
  events: number,
  open: () => Promise<unknown> = () =>
    page.goto(
      eventsUrl + "?" + new URLSearchParams({ detail: "system:" + name }),
    ),
): Promise<void> {
  const [response] = await Promise.all([
    page.waitForResponse(
      (candidate) => {
        const url = new URL(candidate.url());
        return (
          url.pathname === "/api/private/event-type-detail" &&
          url.searchParams.get("eventKey") === "system:" + name
        );
      },
      { timeout: 25_000 },
    ),
    open(),
  ]);
  expect(response.status(), name + " detail").toBe(200);
  const payload = (await response.json()) as { summary: { events: number } };
  expect(payload.summary.events, name + " count").toBe(events);
  expect(new URL(page.url()).searchParams.get("detail")).toBe("system:" + name);
  await expect(
    page.getByRole("heading", { name, exact: true }).first(),
  ).toBeVisible();
}
