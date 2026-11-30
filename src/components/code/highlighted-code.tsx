import {
  createHighlighter,
  type HighlightTokenClass,
} from "@tanstack/highlight/core";
import { jsx } from "@tanstack/highlight/languages/jsx";

const highlighter = createHighlighter({ languages: [jsx] });

const TOKEN_CLASSES: Partial<Record<HighlightTokenClass, string>> = {
  attr: "text-foreground",
  comment: "text-syntax-comment",
  deleted: "text-danger-text",
  function: "text-syntax-keyword",
  inserted: "text-success-text",
  keyword: "text-syntax-keyword",
  literal: "text-syntax-literal",
  meta: "text-muted-foreground",
  number: "text-syntax-literal",
  operator: "text-muted-foreground",
  property: "text-foreground",
  selector: "text-foreground",
  string: "text-syntax-literal",
  tag: "text-syntax-keyword",
  type: "text-foreground",
  variable: "text-syntax-literal",
};

export function HighlightedCode({
  source,
  className,
}: {
  source: string;
  className?: string;
}) {
  const tokens = highlighter.highlight(source, { lang: "jsx" }).tokens;

  return (
    <code className={className}>
      {tokens.map((token, index) => {
        const tokenClass = token.className
          ? TOKEN_CLASSES[token.className]
          : undefined;
        return tokenClass ? (
          <span key={index} className={tokenClass}>
            {token.value}
          </span>
        ) : (
          token.value
        );
      })}
    </code>
  );
}
