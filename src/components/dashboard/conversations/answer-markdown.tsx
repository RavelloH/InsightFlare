import { Fragment, memo, type ReactNode } from "react";
import { OverlayScrollbar } from "@insightflare/ui/overlay-scrollbar";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@insightflare/ui/table";

import { useConversations } from "@/components/dashboard/conversations/conversations-provider";
import { type Block, type Inline, parseMarkdown } from "@/lib/ai/markdown";
import Link from "@/lib/router";
import { cn } from "@/lib/utils";

const LINK = "text-primary underline underline-offset-2";

function InlineNodes({ nodes }: { nodes: readonly Inline[] }) {
  const { takeAlong } = useConversations();
  return nodes.map((node, index): ReactNode => {
    if (typeof node === "string")
      return <Fragment key={index}>{node}</Fragment>;
    if (node.type === "code")
      return (
        <code key={index} className="bg-muted px-1 py-0.5 text-[0.9em]">
          {node.text}
        </code>
      );
    const children = <InlineNodes nodes={node.children} />;
    if (node.type === "link")
      // Names in the data could make the model write an address that sends
      // something out, so only pages of the dashboard become links.
      return /^\/(?![/\\])/.test(node.href) ? (
        <Link key={index} href={node.href} className={LINK} onClick={takeAlong}>
          {children}
        </Link>
      ) : (
        <Fragment key={index}>{children}</Fragment>
      );
    const Tag = node.type;
    return (
      <Tag key={index} className={Tag === "strong" ? "font-semibold" : ""}>
        {children}
      </Tag>
    );
  });
}

function BlockNodes({ blocks }: { blocks: readonly Block[] }) {
  return blocks.map((block, index): ReactNode => {
    switch (block.type) {
      case "paragraph":
        return (
          <p key={index} className="whitespace-pre-wrap">
            <InlineNodes nodes={block.children} />
          </p>
        );
      case "heading":
        return (
          <p
            key={index}
            role="heading"
            aria-level={Math.min(block.level + 2, 6)}
            className="font-semibold"
          >
            <InlineNodes nodes={block.children} />
          </p>
        );
      case "list": {
        const Tag = block.start === null ? "ul" : "ol";
        return (
          <Tag
            key={index}
            start={block.start ?? undefined}
            className={cn(
              "space-y-1 ps-5",
              Tag === "ul" ? "list-disc" : "list-decimal",
            )}
          >
            {block.items.map((item, position) => (
              <li
                key={position}
                className="space-y-1 marker:text-muted-foreground"
              >
                <BlockNodes blocks={item} />
              </li>
            ))}
          </Tag>
        );
      }
      case "table":
        return (
          <Table key={index}>
            <TableHeader>
              <TableRow>
                {block.head.map((cell, column) => (
                  <TableHead
                    key={column}
                    className={block.numeric[column] ? "text-end" : undefined}
                  >
                    <InlineNodes nodes={cell} />
                  </TableHead>
                ))}
              </TableRow>
            </TableHeader>
            <TableBody>
              {block.rows.map((row, position) => (
                <TableRow key={position}>
                  {row.map((cell, column) => (
                    <TableCell
                      key={column}
                      className={
                        block.numeric[column]
                          ? "text-end tabular-nums"
                          : "break-words whitespace-normal"
                      }
                    >
                      <InlineNodes nodes={cell} />
                    </TableCell>
                  ))}
                </TableRow>
              ))}
            </TableBody>
          </Table>
        );
      case "code":
        return <CodeBlock key={index} text={block.text} />;
      case "quote":
        return (
          <blockquote
            key={index}
            className="space-y-2 border-s-2 border-foreground/20 ps-3 text-muted-foreground"
          >
            <BlockNodes blocks={block.children} />
          </blockquote>
        );
      case "rule":
        return <hr key={index} className="border-border" />;
    }
  });
}

export function CodeBlock({ text }: { text: string }) {
  return (
    <OverlayScrollbar
      axis="both"
      className="bg-muted/60"
      viewportClassName="max-h-60"
    >
      <pre className="w-max min-w-full px-3 py-2 text-xs leading-relaxed text-foreground">
        {text}
      </pre>
    </OverlayScrollbar>
  );
}

/** Never puts HTML of the model into the page. */
export const AnswerMarkdown = memo(function AnswerMarkdown({
  text,
}: {
  text: string;
}) {
  return (
    <div className="min-w-0 space-y-3 text-sm leading-relaxed break-words">
      <BlockNodes blocks={parseMarkdown(text)} />
    </div>
  );
});
