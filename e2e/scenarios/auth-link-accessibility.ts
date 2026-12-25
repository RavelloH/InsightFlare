import { expect, type Page, test } from "@playwright/test";

import { apiRequest } from "../support/api";
import { signIn } from "../support/browser";
import type { CreatedTeamInvite, E2eContext } from "../support/flow-context";

const AUTH_OWNER = {
  username: "a11y-auth-owner",
  password: "a11y-auth-owner-password-1",
};

const INVITEE = {
  email: "a11y-invitee@example.test",
  name: "A11y Invitee",
  password: "a11y-invitee-password-1",
  username: "a11y-invitee",
};

async function assertStandaloneAuthLandmarks(page: Page) {
  const summary = await page.evaluate(() => {
    const mains = Array.from(document.querySelectorAll("main"));
    const main = mains[0];
    return {
      mainCount: mains.length,
      mainId: main?.id ?? null,
      mainTabIndex: main?.getAttribute("tabindex") ?? null,
      h1Count: main ? main.querySelectorAll("h1").length : 0,
      skipLinkCount: document.querySelectorAll(
        'a[href="#main-content"], a[data-skip-to-main="true"]',
      ).length,
    };
  });
  expect(summary).toEqual({
    mainCount: 1,
    mainId: "main-content",
    mainTabIndex: "-1",
    h1Count: 1,
    skipLinkCount: 0,
  });
}

async function assertFocusInsideMain(page: Page) {
  const insideMain = await page.evaluate(() => {
    const main = document.getElementById("main-content");
    return Boolean(main && main.contains(document.activeElement));
  });
  expect(insideMain).toBe(true);
}

/**
 * Verifies real keyboard/browser flows for hash-token authentication links
 * (`/invite#token=...` and `/reset-password#token=...`), including initial
 * load, keyboard navigation, reload preservation, landmark accessibility, and
 * hash-preserving skip-link activation on non-token routes.
 */
export function registerAuthLinkAccessibilityScenario(context: E2eContext) {
  test("auth link keyboard flows preserve #token fragments across load, reload, and completion", async ({
    page,
  }) => {
    test.setTimeout(90_000);

    await signIn(page, "admin", context.adminPassword);

    const createdUser = await apiRequest<{
      id: string;
      team: { id: string; slug: string };
    }>(page, "POST", "/api/private/admin/users", {
      email: `${AUTH_OWNER.username}@example.test`,
      name: "A11y Auth Owner",
      password: AUTH_OWNER.password,
      systemRole: "user",
      teamName: "A11y Auth Team",
      teamSlug: "a11y-auth-team",
      username: AUTH_OWNER.username,
    });
    expect(createdUser.status, JSON.stringify(createdUser.payload)).toBe(200);
    const ownerId = createdUser.payload.data?.id ?? "";
    const teamId = createdUser.payload.data?.team.id ?? "";
    expect(ownerId).not.toBe("");
    expect(teamId).not.toBe("");

    const createdInvite = await apiRequest<CreatedTeamInvite>(
      page,
      "POST",
      "/api/private/admin/team-invites",
      {
        email: INVITEE.email,
        expiresInHours: 24,
        role: "member",
        siteIds: [],
        teamId,
      },
    );
    expect(createdInvite.status, JSON.stringify(createdInvite.payload)).toBe(
      200,
    );
    const inviteHash = new URL(createdInvite.payload.data?.url || "").hash;
    expect(inviteHash).toMatch(/^#token=.+/);

    const createdReset = await apiRequest<{ url: string; expiresAt: number }>(
      page,
      "POST",
      "/api/private/admin/account-links",
      {
        type: "password_reset",
        userId: ownerId,
      },
    );
    expect(createdReset.status, JSON.stringify(createdReset.payload)).toBe(200);
    const resetHash = new URL(createdReset.payload.data?.url || "").hash;
    expect(resetHash).toMatch(/^#token=.+/);

    // 1. Invite link flow: initial load, keyboard Tab, reload, landmarks, and completion.
    await page.context().clearCookies();
    const inviteInspectInitial = page.waitForResponse(
      (response) =>
        response.url().includes("/api/public/account-links/inspect") &&
        response.request().method() === "POST",
    );
    await page.goto(`/en/invite${inviteHash}`, {
      waitUntil: "domcontentloaded",
    });
    await page.keyboard.press("Tab");
    expect((await inviteInspectInitial).status()).toBe(200);
    await expect(page.locator("#invite-username")).toBeVisible();
    expect(await page.evaluate(() => window.location.hash)).toBe(inviteHash);
    await assertStandaloneAuthLandmarks(page);
    await assertFocusInsideMain(page);

    const inviteInspectReload = page.waitForResponse(
      (response) =>
        response.url().includes("/api/public/account-links/inspect") &&
        response.request().method() === "POST",
    );
    await page.reload({ waitUntil: "domcontentloaded" });
    expect((await inviteInspectReload).status()).toBe(200);
    await expect(page.locator("#invite-username")).toBeVisible();
    expect(await page.evaluate(() => window.location.hash)).toBe(inviteHash);
    await assertStandaloneAuthLandmarks(page);

    await page.locator("#invite-username").fill(INVITEE.username);
    await page.locator("#invite-name").fill(INVITEE.name);
    await page.locator("#invite-password").fill(INVITEE.password);
    const inviteComplete = page.waitForResponse(
      (response) =>
        response.url().includes("/api/public/account-links/complete") &&
        response.request().method() === "POST",
    );
    await page.locator('button[type="submit"]').click();
    expect((await inviteComplete).status()).toBe(200);
    await expect(page).toHaveURL(/\/en\/login\?next=/);

    // 2. Password reset link flow: initial load, keyboard Tab, reload, landmarks, and completion.
    await page.context().clearCookies();
    const resetInspectInitial = page.waitForResponse(
      (response) =>
        response.url().includes("/api/public/account-links/inspect") &&
        response.request().method() === "POST",
    );
    await page.goto(`/en/reset-password${resetHash}`, {
      waitUntil: "domcontentloaded",
    });
    await page.keyboard.press("Tab");
    expect((await resetInspectInitial).status()).toBe(200);
    await expect(page.locator("#reset-password")).toBeVisible();
    expect(await page.evaluate(() => window.location.hash)).toBe(resetHash);
    await assertStandaloneAuthLandmarks(page);
    await assertFocusInsideMain(page);

    const resetInspectReload = page.waitForResponse(
      (response) =>
        response.url().includes("/api/public/account-links/inspect") &&
        response.request().method() === "POST",
    );
    await page.reload({ waitUntil: "domcontentloaded" });
    expect((await resetInspectReload).status()).toBe(200);
    await expect(page.locator("#reset-password")).toBeVisible();
    expect(await page.evaluate(() => window.location.hash)).toBe(resetHash);
    await assertStandaloneAuthLandmarks(page);

    const nextPassword = "a11y-auth-owner-password-2";
    await page.locator("#reset-password").fill(nextPassword);
    await page.locator("#reset-confirm-password").fill(nextPassword);
    const resetComplete = page.waitForResponse(
      (response) =>
        response.url().includes("/api/public/account-links/complete") &&
        response.request().method() === "POST",
    );
    await page.locator('button[type="submit"]').click();
    expect((await resetComplete).status()).toBe(200);
    await expect(page).toHaveURL(/\/en\/login\/?$/);

    // 3. Non-token route skip link: moves focus to #main-content without clobbering an existing hash.
    await page.goto("/en/ui/button#preserved-hash", {
      waitUntil: "domcontentloaded",
    });
    await expect(page.locator("#main-content")).toBeVisible();
    const skipLink = page.locator('a[data-skip-to-main="true"]');
    await expect(skipLink).toHaveCount(1);
    await page.keyboard.press("Tab");
    await expect(skipLink).toBeFocused();
    await expect(skipLink).toBeVisible();
    await page.keyboard.press("Enter");
    await expect(page.locator("#main-content")).toBeFocused();
    expect(await page.evaluate(() => window.location.hash)).toBe(
      "#preserved-hash",
    );
    const shellLandmarks = await page.evaluate(() => {
      const mains = Array.from(document.querySelectorAll("main"));
      const main = mains[0];
      const header = document.querySelector("header");
      const aside = document.querySelector(
        'aside[data-slot="sidebar-container"]',
      );
      return {
        mainCount: mains.length,
        mainId: main?.id ?? null,
        headerOutsideMain: Boolean(header && main && !main.contains(header)),
        hasDesktopAside: Boolean(aside),
      };
    });
    expect(shellLandmarks).toEqual({
      mainCount: 1,
      mainId: "main-content",
      headerOutsideMain: true,
      hasDesktopAside: true,
    });
  });
}
