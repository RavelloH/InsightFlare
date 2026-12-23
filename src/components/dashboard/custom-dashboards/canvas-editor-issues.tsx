import type {
  CanvasTransformIssue,
  CanvasTransformIssueCode,
} from "@/lib/analytics/canvas-transforms-support";
import type { VisualIssue } from "@/lib/custom-dashboards/contract/visualization-v2";
import type { Locale } from "@/lib/i18n/config";
import type { AppMessages } from "@/lib/i18n/messages";
import { getRuntimeMessages } from "@/lib/i18n/runtime-messages";
import { formatI18nTemplate } from "@/lib/i18n/template";
import { cn } from "@/lib/utils";

import { canvasRoleLabel } from "./canvas-editor-copy";

type IssueMessages = AppMessages["customDashboards"]["canvas"]["issues"];

/**
 * One problem in the editor's own words: where it is and what is wrong.
 * `detail` keeps the validator's original text for the advanced mode.
 */
export interface EditorIssue {
  readonly where?: string;
  readonly what: string;
  readonly detail?: string;
  /** Where in the card the problem is, so the editor can show that control. */
  readonly path?: readonly PropertyKey[];
}

/** The parts of a zod issue the editor reads. */
interface SchemaIssue {
  readonly code: string;
  readonly path: readonly PropertyKey[];
  readonly message: string;
}

function issueCopy(locale: Locale): IssueMessages {
  const messages: AppMessages = getRuntimeMessages(locale);
  return messages.customDashboards.canvas.issues;
}

/** Names a place inside a card, query or chart definition. */
export function issuePlace(
  path: readonly PropertyKey[],
  locale: Locale,
): string | undefined {
  const copy = issueCopy(locale);
  const fields: Readonly<Record<string, string | undefined>> = copy.fields;
  const parts: string[] = [];
  for (let index = 0; index < path.length; index += 1) {
    const key = path[index];
    const next = path[index + 1];
    if (
      (key === "queries" || key === "transforms") &&
      typeof next === "number"
    ) {
      parts.push(
        formatI18nTemplate(
          key === "queries" ? copy.queryAt : copy.transformAt,
          { index: next + 1 },
        ),
      );
      index += 1;
      continue;
    }
    if (key === "bindings" && typeof next === "string") {
      parts.push(`${copy.fields.bindings} · ${canvasRoleLabel(next, locale)}`);
      index += typeof path[index + 2] === "number" ? 2 : 1;
      continue;
    }
    if (typeof key === "number") {
      parts.push(`#${key + 1}`);
      continue;
    }
    parts.push(fields[String(key)] ?? String(key));
  }
  return parts.length ? parts.join(" · ") : undefined;
}

function schemaWhat(issue: SchemaIssue, copy: IssueMessages) {
  switch (issue.code) {
    case "invalid_type":
      return /received undefined/i.test(issue.message)
        ? copy.missing
        : copy.wrongType;
    case "too_small":
      // An empty text or list where one is needed reads as missing.
      return /(>=1 (character|item)|at least 1)/i.test(issue.message)
        ? copy.missing
        : copy.outOfRange;
    case "too_big":
      return copy.outOfRange;
    case "invalid_format":
    case "invalid_string":
      return copy.badFormat;
    case "invalid_value":
    case "invalid_enum_value":
    case "invalid_literal":
      return copy.badValue;
    case "unrecognized_keys":
      return copy.unknownKeys;
    default:
      return copy.invalid;
  }
}

/** Schema problems, such as a card or a pasted definition that does not parse. */
export function schemaIssues(
  issues: readonly SchemaIssue[],
  locale: Locale,
  prefix: readonly PropertyKey[] = [],
): EditorIssue[] {
  const copy = issueCopy(locale);
  return issues.map((issue) => ({
    where: issuePlace([...prefix, ...issue.path], locale),
    what: schemaWhat(issue, copy),
    detail: issue.message,
    path: [...prefix, ...issue.path],
  }));
}

const VISUAL_COPY: Record<VisualIssue["code"], keyof IssueMessages["visual"]> =
  {
    ROLE_REQUIRED: "roleRequired",
    ROLE_FORBIDDEN: "roleForbidden",
    ROLE_CARDINALITY: "roleCardinality",
    FIELD_UNKNOWN: "fieldUnknown",
    FIELD_TYPE: "fieldType",
    SIZE_NOT_SUPPORTED: "sizeNotSupported",
    SCALE_DOMAIN: "scaleDomain",
    INCOMPATIBLE_UNIT: "incompatibleUnit",
    MIXED_DATASETS: "mixedDatasets",
    UNGROUPED_DIMENSION: "ungroupedDimension",
    MARK_NOT_SUPPORTED: "markNotSupported",
    INVALID_LAYOUT: "invalidLayout",
  };

/** Problems the chart compiler finds in a visualization that parsed. */
export function visualIssues(
  issues: readonly VisualIssue[],
  locale: Locale,
): EditorIssue[] {
  const copy = issueCopy(locale);
  return issues.map((issue) => ({
    where: issuePlace(issue.path, locale),
    what: copy.visual[VISUAL_COPY[issue.code]],
    detail: issue.suggestion,
    path: ["visualization", ...issue.path],
  }));
}

const TRANSFORM_COPY: Record<
  CanvasTransformIssueCode,
  keyof IssueMessages["transform"]
> = {
  invalid_transform: "invalidTransform",
  unknown_dataset: "unknownDataset",
  unknown_field: "unknownField",
  duplicate_field: "duplicateField",
  unsupported_shape: "unsupportedShape",
  incompatible_keys: "incompatibleKeys",
  non_unique_key: "nonUniqueKey",
  incomplete_data: "incompleteData",
  invalid_formula: "invalidFormula",
  precision: "precision",
  budget: "budget",
  aborted: "aborted",
};

/** The parts of a card read that can carry problems for the preview. */
export interface ReadWithIssues {
  readonly transformIssues: readonly {
    readonly side: "current" | "reference";
    readonly issue: CanvasTransformIssue;
  }[];
  readonly queries: readonly (
    | { readonly status: "ok" | "partial"; readonly queryId: string }
    | {
        readonly status: "error";
        readonly queryId: string;
        readonly code: string;
      }
  )[];
}

/** Problems in the preview's data: queries that failed and transforms that could not run. */
export function readIssues(
  read: ReadWithIssues,
  queryLabel: (queryId: string) => string,
  locale: Locale,
): EditorIssue[] {
  const copy = issueCopy(locale);
  const queries = read.queries.flatMap((query) =>
    query.status === "error"
      ? [
          {
            where: queryLabel(query.queryId),
            what: copy.queryFailed,
            detail: query.code,
          },
        ]
      : [],
  );
  const transforms = read.transformIssues.map(({ side, issue }) => {
    const place = issuePlace(issue.path, locale);
    return {
      where:
        side === "reference"
          ? [copy.reference, place].filter(Boolean).join(" · ")
          : place,
      what: copy.transform[TRANSFORM_COPY[issue.code]],
      detail: issue.message,
    };
  });
  return [...queries, ...transforms];
}

/**
 * A list of problems, styled like the filter editor's error line. Each line
 * says where first, so a long list stays scannable.
 */
export function EditorIssueList({
  issues,
  locale,
  showDetail = false,
  id,
  className,
  autoFocus = false,
  onLocate,
}: {
  readonly issues: readonly EditorIssue[];
  readonly locale: Locale;
  /** Shows the validator's own text after each line, for deeper debugging. */
  readonly showDetail?: boolean;
  readonly id?: string;
  readonly className?: string;
  /** Moves focus to the list when it appears, so it is read out at once. */
  readonly autoFocus?: boolean;
  /** Shows the control a located problem is about. */
  readonly onLocate?: (path: readonly PropertyKey[]) => void;
}) {
  if (!issues.length) return null;
  const copy = issueCopy(locale);
  return (
    <div
      id={id}
      role="alert"
      tabIndex={autoFocus ? -1 : undefined}
      ref={autoFocus ? (node) => node?.focus() : undefined}
      className={cn(
        "grid gap-1 border-l-2 border-destructive px-2 text-xs text-destructive outline-none",
        className,
      )}
    >
      {issues.length > 1 ? (
        <p className="font-medium">
          {formatI18nTemplate(copy.summary, { count: issues.length })}
        </p>
      ) : null}
      <ul className="grid gap-1">
        {issues.map((issue, index) => (
          <li key={index} className="break-words">
            {issue.where && onLocate && issue.path ? (
              <button
                type="button"
                className="font-medium underline underline-offset-2 hover:no-underline focus-visible:outline-1 focus-visible:outline-ring"
                onClick={() => onLocate(issue.path!)}
              >
                {formatI18nTemplate(copy.where, { where: issue.where })}
              </button>
            ) : issue.where ? (
              <span className="font-medium">
                {formatI18nTemplate(copy.where, { where: issue.where })}
              </span>
            ) : null}
            {issue.what}
            {showDetail && issue.detail ? (
              <span className="ml-1 font-mono text-muted-foreground">
                ({issue.detail})
              </span>
            ) : null}
          </li>
        ))}
      </ul>
    </div>
  );
}
