import { expect, type Page } from "@playwright/test";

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

export function waitForCollectResponse(
  page: Page,
  expected: { kind: string; pathname: string },
) {
  return page.waitForResponse((response) => {
    if (!response.url().endsWith("/collect")) return false;
    const request = response.request();
    if (request.method() !== "POST") return false;
    try {
      const payload = JSON.parse(request.postData() || "{}") as {
        kind?: string;
        pathname?: string;
      };
      return (
        payload.kind === expected.kind && payload.pathname === expected.pathname
      );
    } catch {
      return false;
    }
  });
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
    projectType: "web" | "app" | "server";
  }>;
  expect(payload).toMatchObject({
    data: { domain: input.domain, name: input.name, projectType: "web" },
    ok: true,
  });
  const routeSlug = input.name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  await expect(page).toHaveURL(
    new RegExp(`/zh/app/${input.teamSlug}/${routeSlug}/settings$`),
  );
}
