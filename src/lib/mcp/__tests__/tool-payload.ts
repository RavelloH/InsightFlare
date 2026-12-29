type ToolResult = {
  content?: readonly { text?: string }[];
  structuredContent?: unknown;
};

/** What a tool returned: the JSON in the text of the result, or the structured
 * content when the text only points there. */
export function toolPayload(result: ToolResult | undefined): any {
  if (result?.structuredContent !== undefined) return result.structuredContent;
  const text = result?.content?.[0]?.text;
  if (text === undefined) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** A tool result with its payload beside it, for matching both at once. */
export function withPayload<T extends ToolResult>(result: T) {
  return { ...result, payload: toolPayload(result) };
}
