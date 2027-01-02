export const AI_REQUEST_LIMITS = { items: 500, bodyBytes: 256 * 1024 };
export const AI_REQUEST_ID_PATTERN = /^[a-zA-Z0-9._:-]{1,128}$/u;

const encoder = new TextEncoder();
export function validAiRequestPath(path: string): boolean {
  return (
    path.startsWith("/") &&
    !path.startsWith("//") &&
    path.length <= 1024 &&
    encoder.encode(path).length <= 3072 &&
    !/[?#\\\p{Cc}\p{Cs}]/u.test(path)
  );
}
