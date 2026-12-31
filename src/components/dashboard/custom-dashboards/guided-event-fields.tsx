import type { ReactNode } from "react";
import { Checkbox } from "@insightflare/ui/checkbox";
import { Input } from "@insightflare/ui/input";
import { Label } from "@insightflare/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@insightflare/ui/select";

import {
  answerable,
  answerWith,
  choicesOf,
  type FieldAnswer,
  type FieldRole,
  guessField,
  type GuidedField,
  MEASURE_ROLES,
  privateField,
  resolved,
  rolesFor,
  SCALES,
  scopeFields,
  type SumScope,
  sumScopeResolved,
} from "@/lib/custom-dashboards/presets/guided";
import type { AppMessages } from "@/lib/i18n/messages";
import { formatI18nTemplate } from "@/lib/i18n/template";

const segments = (path: string) =>
  path
    .slice(1)
    .split("/")
    .map((part) => part.replaceAll("~1", "/").replaceAll("~0", "~"));

type Line = { key: string; depth: number } & (
  | { kind: "open"; name: string }
  | { kind: "close" }
  | { kind: "field"; name: string; field: GuidedField }
);

/** The fields written out as the JSON they came from. */
export function jsonLines(fields: readonly GuidedField[]): Line[] {
  type Node = { field?: GuidedField; children: Map<string, Node> };
  const root: Node = { children: new Map() };
  for (const field of fields) {
    if (field.path.length < 2) continue;
    let node = root;
    for (const segment of segments(field.path)) {
      let next = node.children.get(segment);
      if (!next) node.children.set(segment, (next = { children: new Map() }));
      node = next;
    }
    node.field = field;
  }
  const lines: Line[] = [];
  const walk = (node: Node, depth: number, prefix: string) => {
    for (const [name, child] of node.children) {
      const key = `${prefix}/${name}`;
      // An array's elements cannot be summarised, so it stays one line.
      if (child.field?.valueType === "array" || !child.children.size) {
        if (child.field)
          lines.push({
            key,
            depth,
            kind: "field",
            name,
            field: child.field,
          });
        continue;
      }
      lines.push({ key, depth, kind: "open", name });
      walk(child, depth + 1, key);
      lines.push({ key: `${key}/}`, depth, kind: "close" });
    }
  };
  walk(root, 1, "");
  return lines;
}

/** The indentation and guide lines of the shared JSON tree. */
const INDENT_REM = 1.25;

function Code({ depth, children }: { depth: number; children: ReactNode }) {
  return (
    <div
      className="relative flex min-w-0 items-center gap-1.5 self-stretch"
      style={{ paddingLeft: `${depth * INDENT_REM}rem` }}
    >
      {Array.from({ length: depth }, (_, level) => (
        <span
          key={level}
          className="absolute inset-y-0 border-l border-border/70"
          style={{ left: `${level * INDENT_REM + 0.2}rem` }}
          aria-hidden
        />
      ))}
      {children}
    </div>
  );
}

function example(eventKey: string, field: GuidedField) {
  if (field.valueType === "array") return "[ … ]";
  if (field.valueType === "object") return "{ … }";
  if (field.valueType === "null") return "null";
  if (privateField(eventKey, field)) return '"•••"';
  const value = field.values[0]?.value;
  if (value === undefined) return "…";
  return JSON.stringify(value);
}

function FollowUp({
  depth,
  question,
  children,
}: {
  depth: number;
  question: string;
  children: ReactNode;
}) {
  return (
    <fieldset className="flex min-h-8 px-3 font-sans">
      <legend className="sr-only">{question}</legend>
      <Code depth={depth}>
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1 py-1.5 pl-3">
          <span className="text-muted-foreground" aria-hidden>
            ↳ {question}
          </span>
          {children}
        </div>
      </Code>
    </fieldset>
  );
}

function Choices({
  values,
  chosen,
  onChange,
}: {
  values: readonly string[];
  chosen: readonly string[];
  onChange: (chosen: string[]) => void;
}) {
  return values.map((value) => (
    <Label key={value} className="flex gap-2 font-mono">
      <Checkbox
        className="bg-background"
        checked={chosen.includes(value)}
        onCheckedChange={(checked) =>
          onChange(
            checked
              ? [...chosen, value]
              : chosen.filter((item) => item !== value),
          )
        }
      />
      {value}
    </Label>
  ));
}

/** Which records add up, asked once for every summed field. */
export function GuidedSumScope({
  fields,
  answers,
  scope,
  onChange,
  messages,
}: {
  fields: readonly GuidedField[];
  answers: Readonly<Record<string, FieldAnswer>>;
  scope: SumScope | undefined;
  onChange: (scope: SumScope) => void;
  messages: AppMessages;
}) {
  const copy = messages.customAnalyses.guided;
  const candidates = scopeFields(fields, answers);
  const label = (path: string) => segments(path).join(" / ");
  const chosen =
    scope && scope !== "all"
      ? candidates.find(({ path }) => path === scope.path)
      : undefined;
  const pending = !sumScopeResolved(scope);
  return (
    <fieldset
      className={"space-y-2 border p-3" + (pending ? " bg-primary/10" : "")}
    >
      <legend className="sr-only">{copy.sumScope}</legend>
      <div className="flex flex-wrap items-center gap-3">
        <span className="text-sm font-medium" aria-hidden>
          {copy.sumScope}
        </span>
        <Select
          value={scope === "all" ? "all" : (chosen?.path ?? "")}
          onValueChange={(path) =>
            onChange(path === "all" ? "all" : { path, values: [] })
          }
        >
          <SelectTrigger
            size="sm"
            className="w-56 bg-background"
            aria-label={copy.sumScope}
          >
            <SelectValue placeholder={copy.chooseRecords} />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="all">{copy.allRecords}</SelectItem>
            {candidates.map(({ path }) => (
              <SelectItem key={path} value={path}>
                {formatI18nTemplate(copy.sumScopeBy, { field: label(path) })}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>
      {chosen && scope && scope !== "all" && (
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs">
          <span className="text-muted-foreground">
            {formatI18nTemplate(copy.sumScopeValues, {
              field: label(chosen.path),
            })}
          </span>
          <Choices
            values={choicesOf(chosen)}
            chosen={scope.values}
            onChange={(values) => onChange({ path: chosen.path, values })}
          />
        </div>
      )}
    </fieldset>
  );
}

const ROW =
  "grid min-h-8 grid-cols-[minmax(0,1fr)_9rem] items-center gap-x-3 px-3 sm:grid-cols-[minmax(0,34rem)_9rem_minmax(0,1fr)]";

export function GuidedEventFields({
  eventKey,
  fields,
  answers,
  onAnswer,
  messages,
}: {
  eventKey: string;
  fields: readonly GuidedField[];
  answers: Readonly<Record<string, FieldAnswer>>;
  onAnswer: (path: string, answer: FieldAnswer) => void;
  messages: AppMessages;
}) {
  const copy = messages.customAnalyses.guided;
  const punctuation = (key: string, depth: number, text: string) => (
    <div key={key} className={`${ROW} min-h-6!`}>
      <Code depth={depth}>
        <span className="text-muted-foreground">{text}</span>
      </Code>
    </div>
  );
  return (
    <div className="border bg-muted/20 py-2 font-mono text-xs">
      {punctuation("{", 0, "{")}
      {jsonLines(fields).map((line) => {
        if (line.kind !== "field")
          return punctuation(
            line.key,
            line.depth,
            line.kind === "open" ? `"${line.name}": {` : "}",
          );
        const { field, depth } = line;
        const usable = answerable(field);
        const answer = answers[field.path];
        const guess = usable ? guessField(eventKey, field, fields) : undefined;
        const pending = usable && !resolved(answer);
        const muted = !usable || answer?.role === "ignore";
        const others =
          usable && !privateField(eventKey, field)
            ? field.values.slice(1, 4).map(({ value }) => JSON.stringify(value))
            : [];
        const note = pending
          ? copy.needsAnswer
          : !usable
            ? copy.reasons.unsupported
            : answer?.role === guess?.role && guess?.reason
              ? copy.reasons[guess.reason]
              : answer?.role && MEASURE_ROLES.includes(answer.role)
                ? copy.roleNotes[answer.role as keyof typeof copy.roleNotes]
                : "";
        return (
          <div
            key={line.key}
            data-pending={pending || undefined}
            className="data-pending:bg-primary/10"
          >
            <div className={ROW}>
              <Code depth={depth}>
                <span className="shrink-0 text-muted-foreground">
                  {`"${line.name}":`}
                </span>
                <span
                  className={
                    "max-w-64 shrink-0 truncate " +
                    (muted
                      ? "text-muted-foreground"
                      : "font-medium text-primary")
                  }
                >
                  {example(eventKey, field)}
                </span>
                {others.length > 0 && (
                  <span
                    className="ml-2 min-w-0 truncate text-muted-foreground/60"
                    title={field.values
                      .slice(0, 8)
                      .map(({ value }) => JSON.stringify(value))
                      .join(", ")}
                  >
                    {`// ${others.join(", ")}`}
                    {(field.values.length > 4 || field.moreValues) && ", …"}
                  </span>
                )}
              </Code>
              <div className="font-sans">
                {usable && (
                  <Select
                    value={answer?.role ?? ""}
                    onValueChange={(role) =>
                      onAnswer(
                        field.path,
                        answerWith(role as FieldRole, guess!, answer),
                      )
                    }
                  >
                    <SelectTrigger
                      size="sm"
                      className={
                        "w-full bg-background" +
                        (pending ? " border-primary" : "") +
                        (muted ? " text-muted-foreground" : "")
                      }
                      aria-label={line.name}
                    >
                      <SelectValue placeholder={copy.choose} />
                    </SelectTrigger>
                    <SelectContent>
                      {rolesFor(field.valueType).map((role) => (
                        <SelectItem key={role} value={role}>
                          {copy.roles[role]}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                )}
              </div>
              <span
                className={
                  "hidden truncate font-sans sm:block " +
                  (pending ? "text-primary" : "text-muted-foreground")
                }
              >
                {note}
              </span>
            </div>
            {usable && answer?.role === "status" && (
              <FollowUp
                depth={depth}
                question={formatI18nTemplate(copy.successQuestion, {
                  field: line.name,
                })}
              >
                <Choices
                  values={choicesOf(field)}
                  chosen={answer.success ?? []}
                  onChange={(success) =>
                    onAnswer(field.path, { role: "status", success })
                  }
                />
              </FollowUp>
            )}
            {usable && answer?.role && MEASURE_ROLES.includes(answer.role) && (
              <FollowUp
                depth={depth}
                question={formatI18nTemplate(copy.unitQuestion, {
                  field: line.name,
                })}
              >
                <Select
                  value={
                    answer.unitField === ""
                      ? "single"
                      : (answer.unitField ?? "")
                  }
                  onValueChange={(unitField) =>
                    onAnswer(field.path, {
                      ...answer,
                      unitField: unitField === "single" ? "" : unitField,
                    })
                  }
                >
                  <SelectTrigger
                    size="sm"
                    className="w-56 bg-background"
                    aria-label={copy.unitSource}
                  >
                    <SelectValue placeholder={copy.unitSource} />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="single">{copy.singleUnit}</SelectItem>
                    {fields
                      .filter(
                        (entry) =>
                          entry.valueType === "string" &&
                          answerable(entry) &&
                          !privateField(eventKey, entry),
                      )
                      .map(({ path }) => (
                        <SelectItem key={path} value={path}>
                          {formatI18nTemplate(copy.unitBy, {
                            field: segments(path).join(" / "),
                          })}
                        </SelectItem>
                      ))}
                  </SelectContent>
                </Select>
                {answer.unitField === "" && (
                  <Input
                    className="h-7 w-32 bg-background text-xs"
                    value={answer.unit ?? ""}
                    maxLength={16}
                    placeholder={copy.unitName}
                    aria-label={copy.unitName}
                    onChange={(event) =>
                      onAnswer(field.path, {
                        ...answer,
                        unit: event.target.value,
                      })
                    }
                  />
                )}
                <Select
                  value={answer.scale ? String(answer.scale) : ""}
                  onValueChange={(scale) =>
                    onAnswer(field.path, { ...answer, scale: Number(scale) })
                  }
                >
                  <SelectTrigger
                    size="sm"
                    className="w-56 bg-background"
                    aria-label={copy.scaleQuestion}
                  >
                    <SelectValue placeholder={copy.scaleQuestion} />
                  </SelectTrigger>
                  <SelectContent>
                    {SCALES.map((scale) => (
                      <SelectItem key={scale} value={String(scale)}>
                        {copy.scales[`by${scale}`]}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </FollowUp>
            )}
          </div>
        );
      })}
      {punctuation("}", 0, "}")}
    </div>
  );
}
