import { expect, type Locator } from "@playwright/test";

export async function openingNoteSettled(body: Locator): Promise<void> {
  await expect(body).toContainText("Good tools leave room around the work.");
}

export async function replaceOpeningNoteBody(body: Locator, text: string): Promise<void> {
  await openingNoteSettled(body);
  await body.fill(text);
}
