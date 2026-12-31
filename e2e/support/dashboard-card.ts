import { expect, type Page } from "@playwright/test";

/**
 * Waits until a card shows a figure, or the row of a list names it. Only cards
 * near the screen are read, and a page that hydrates can go back to its top,
 * so a card that left the screen is scrolled to again. One that is on the
 * screen has to show its data by itself; what it shows instead is reported.
 */
export async function expectCardText(
  page: Page,
  cardId: string,
  text: string,
  row?: string,
) {
  const card = page.locator(`[data-card-id="${cardId}"]`);
  const shown = row
    ? card.getByRole("listitem").filter({ hasText: row })
    : card;
  await expect(async () => {
    await card.scrollIntoViewIfNeeded({ timeout: 1_000 });
    const figure = shown.getByText(text, { exact: true }).first();
    if (await figure.isVisible()) return;
    const instead = await shown.allInnerTexts();
    throw new Error(`${cardId} does not show ${text}, but: ${instead.join()}`);
  }).toPass({ timeout: 25_000 });
}
