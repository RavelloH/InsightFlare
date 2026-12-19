import {
  createHighlighter,
  type HighlightTokenClass,
} from "@tanstack/highlight/core";
import { html } from "@tanstack/highlight/languages/html";
import { js } from "@tanstack/highlight/languages/js";
import { jsx } from "@tanstack/highlight/languages/jsx";

const highlighter = createHighlighter({ languages: [jsx, js, html] });

const LANGUAGES = {
  jsx: "jsx",
  javascript: "js",
  html: "html",
} as const;

export type HighlightedCodeLanguage = keyof typeof LANGUAGES;

const TOKEN_CLASSES: Partial<Record<HighlightTokenClass, string>> = {
  attr: "text-syntax-name",
  comment: "text-syntax-comment",
  deleted: "text-danger-text",
  function: "text-syntax-keyword",
  inserted: "text-success-text",
  keyword: "text-syntax-keyword",
  literal: "text-syntax-literal",
  meta: "text-muted-foreground",
  number: "text-syntax-literal",
  operator: "text-muted-foreground",
  property: "text-syntax-name",
  selector: "text-foreground",
  string: "text-syntax-literal",
  tag: "text-syntax-keyword",
  type: "text-foreground",
  variable: "text-syntax-literal",
};

export function HighlightedCode({
  source,
  language = "jsx",
  className,
}: {
  source: string;
  language?: HighlightedCodeLanguage;
  className?: string;
}) {
  const tokens = highlighter.highlight(source, {
    lang: LANGUAGES[language],
  }).tokens;

  return (
    <code className={className} data-language={language}>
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
