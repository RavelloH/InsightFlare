import { looksPersonal } from "./privacy-personal";

export const PAGE_TEXT_MAX_LENGTH = 200;

export const oneLine = (value: string) =>
  value.replace(/[\s\p{Cc}]+/gu, " ").trim();

/** Text shown by the site, on one line. */
export function cleanText(
  value: string,
  max = 200,
  strict = false,
): string | undefined {
  const text = oneLine(value);
  return text && !looksPersonal(text, strict)
    ? Array.from(text).slice(0, max).join("").trimEnd()
    : undefined;
}
