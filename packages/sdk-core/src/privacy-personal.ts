/** Email addresses, phone, card and ID numbers, and long tokens. `strict` is
 * for typed text, where a wrong hit only costs one search term. */
export function looksPersonal(input: string, strict = false): boolean {
  const text = input.normalize("NFKC");
  if (/[^\s@]@[^\s@]+\.[^\s@.]/u.test(text)) return true;
  const tokens = text.match(/[a-z0-9_-]{20,}/gi) ?? [];
  if (
    tokens.some(
      (token) =>
        /\d/.test(token) &&
        /[a-z]/i.test(token) &&
        (strict ||
          /[a-z0-9]{20}/i.test(token) ||
          (/[a-z]/.test(token) && /[A-Z]/.test(token)) ||
          /[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}/i.test(token)),
    )
  )
    return true;
  const numbers =
    text
      // Dates and year ranges are not phone numbers.
      .replace(
        /(^|\D)(?:19|20)\d\d(?:([-/.])\d{1,2}\2\d{1,2}|-(?:19|20)\d\d)(?!\d)/g,
        "$1 x ",
      )
      .match(/\p{Nd}(?:[\s().-]*\p{Nd})*/gu) ?? [];
  return numbers.some(
    (number) =>
      number.replace(/\P{Nd}/gu, "").length >=
      (strict && !/\s/.test(number) ? 7 : 9),
  );
}
