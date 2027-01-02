/** What to look at in an event, and what has to be known for it. */
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { Button } from "@insightflare/ui/button";
import { Checkbox } from "@insightflare/ui/checkbox";
import { Clickable } from "@insightflare/ui/clickable";
import { Label } from "@insightflare/ui/label";
import { RadioGroup, RadioGroupItem } from "@insightflare/ui/radio-group";
import { RiEditLine } from "@remixicon/react";

import {
  answerTo,
  NO_OBJECT,
  type Question,
  SKIP,
} from "@/lib/custom-dashboards/generator/semantics";
import { fieldName } from "@/lib/custom-dashboards/presets/metric-text";
import type { AppMessages } from "@/lib/i18n/messages";
import { formatI18nTemplate } from "@/lib/i18n/template";

import type { AnalysisDesign } from "./use-analysis-plan";

type Copy = AppMessages["customAnalyses"]["metric"];

/** As many questions as can be taken in at once. */
const AT_ONCE = 3;

const valuesOf = ({ path, other, seen }: Question) => ({
  field: fieldName(path ?? ""),
  other: fieldName(other ?? ""),
  count: seen.records ?? "",
  total: seen.total ?? "",
  distinct: seen.distinct ?? "",
  example: seen.examples?.join(", ") ?? "",
  value: seen.examples?.[0] ?? "",
});

/** An option in words; a value of the event is shown as it was recorded. */
function optionText(question: Question, value: string, copy: Copy) {
  const { answers } = copy;
  if (question.kind === "reached") return value;
  if (value === NO_OBJECT) return answers.none;
  // What else is offered there are the fields of the event.
  if (value.startsWith("/")) return fieldName(value);
  if (value.startsWith("by:"))
    return formatI18nTemplate(answers.unitBy, {
      field: fieldName(value.slice(3)),
    });
  if (value === "ms" || value === "s" || value === "min")
    return copy.recordedAs[value];
  return formatI18nTemplate(
    answers[value as keyof typeof answers],
    valuesOf(question),
  );
}

interface Asked {
  readonly question: Question;
  readonly design: AnalysisDesign;
  readonly copy: Copy;
}

/** What the records say against an answer, where they do. */
function Doubt({ question, design, copy }: Asked) {
  const { restart } = design.plan!;
  return question.kind === "carrier" && restart ? (
    <p className="mt-1 text-xs wrap-break-word text-warning-text">
      {formatI18nTemplate(copy.restarted, {
        field: fieldName(restart.path),
        value: restart.value,
        events: restart.events,
        count: restart.carriers,
      })}
    </p>
  ) : null;
}

/** An answered question in one line. */
function Answered({
  question,
  design,
  copy,
  onEdit,
}: Asked & { readonly onEdit: () => void }) {
  const answer = answerTo(question, design.answers);
  const text = formatI18nTemplate(copy.ask[question.kind], valuesOf(question));
  const said =
    answer.state === "known"
      ? answer.values
          .map((value) => optionText(question, value, copy))
          .join(", ")
      : copy.skip;
  return (
    <li className="flex items-center gap-3 px-3 py-2">
      <div className="min-w-0 flex-1 space-y-0.5">
        <p className="text-xs wrap-break-word text-muted-foreground">{text}</p>
        <p className="text-sm wrap-break-word">{said}</p>
        <Doubt question={question} design={design} copy={copy} />
      </div>
      <Clickable
        className="size-7 shrink-0 text-muted-foreground hover:text-foreground"
        aria-label={`${copy.plan.edit}: ${text}`}
        onClick={onEdit}
      >
        <RiEditLine className="size-4" />
      </Clickable>
    </li>
  );
}

function Ask({
  question,
  design,
  copy,
  focused,
  onFocused,
  onTouch,
}: Asked & {
  /** It takes the place of what was pressed to change it, once. */
  readonly focused: boolean;
  readonly onFocused: () => void;
  readonly onTouch: () => void;
}) {
  const hint = useId();
  const field = useRef<HTMLFieldSetElement>(null);
  useEffect(() => {
    if (!focused) return;
    const inputs = Array.from(
      field.current!.querySelectorAll<HTMLElement>(
        "[role=radio], [role=checkbox]",
      ),
    );
    (
      inputs.find((input) => input.getAttribute("aria-checked") === "true") ??
      inputs[0]
    )?.focus();
    onFocused();
  }, [focused, onFocused]);
  const answer = answerTo(question, design.answers);
  const chosen =
    answer.state === "known"
      ? answer.values
      : answer.state === "skipped"
        ? [SKIP]
        : [];
  const say = (values: readonly string[]) => {
    onTouch();
    design.answer(question.id, values);
  };
  const text = formatI18nTemplate(copy.ask[question.kind], valuesOf(question));
  return (
    <fieldset
      ref={field}
      data-open={answer.state === "open" || undefined}
      aria-describedby={question.hint ? hint : undefined}
      className="min-w-0 border p-3 data-open:bg-primary/10"
    >
      <legend className="contents">
        <span className="text-sm wrap-break-word">{text}</span>
      </legend>
      {question.hint && (
        <p id={hint} className="mt-1 text-xs text-muted-foreground">
          {formatI18nTemplate(copy.nameSuggests, {
            answer: optionText(question, question.hint, copy),
          })}
        </p>
      )}
      {question.multiple ? (
        <div className="mt-3 flex flex-wrap gap-x-5 gap-y-2">
          {question.options.map(({ value, events }) => (
            <Label key={value} className="flex min-w-0 gap-2">
              <Checkbox
                checked={chosen.includes(value)}
                onCheckedChange={(checked) =>
                  say(
                    checked === true
                      ? [...chosen.filter((item) => item !== SKIP), value]
                      : chosen.filter((item) => item !== value),
                  )
                }
              />
              <span className="min-w-0 font-mono wrap-break-word">{value}</span>
              {events !== undefined && (
                <span className="text-xs text-muted-foreground tabular-nums">
                  {events}
                </span>
              )}
            </Label>
          ))}
          <Label className="flex gap-2 text-muted-foreground">
            <Checkbox
              checked={answer.state === "skipped"}
              onCheckedChange={(checked) => say(checked === true ? [SKIP] : [])}
            />
            {copy.skip}
          </Label>
        </div>
      ) : (
        <RadioGroup
          className="mt-3 flex flex-wrap gap-x-5 gap-y-2"
          aria-label={text}
          value={chosen[0] ?? ""}
          onValueChange={(value) => say([value])}
        >
          {question.options.map(({ value }) => (
            <Label key={value} className="flex min-w-0 gap-2">
              <RadioGroupItem value={value} />
              <span className="min-w-0 wrap-break-word">
                {optionText(question, value, copy)}
              </span>
            </Label>
          ))}
          <Label className="flex gap-2 text-muted-foreground">
            <RadioGroupItem value={SKIP} />
            {copy.skip}
          </Label>
        </RadioGroup>
      )}
      <Doubt question={question} design={design} copy={copy} />
    </fieldset>
  );
}

function FieldChoices({
  kind,
  design,
  copy,
}: {
  readonly kind: "numbers" | "splits";
  readonly design: AnalysisDesign;
  readonly copy: Copy;
}) {
  const choices = design.plan!.fields[kind];
  const chosen = choices.filter((choice) => choice.chosen);
  return (
    <fieldset className="min-w-0 space-y-2">
      <legend className="contents">
        <span className="text-sm">{copy.plan[kind]}</span>
      </legend>
      <div className="flex max-h-32 flex-wrap gap-x-5 gap-y-2 overflow-y-auto border p-3">
        {choices.map(({ path, chosen: checked }) => (
          <Label key={path} className="flex min-w-0 gap-2">
            <Checkbox
              checked={checked}
              // To use none of them, the whole direction is left out.
              disabled={checked && chosen.length === 1}
              onCheckedChange={() => design.toggleField(kind, path)}
            />
            <span className="min-w-0 wrap-break-word">{fieldName(path)}</span>
          </Label>
        ))}
      </div>
    </fieldset>
  );
}

const Heading = ({ title, hint }: { title: string; hint: string }) => (
  <div className="space-y-1">
    <h2 className="text-sm font-medium">{title}</h2>
    <p className="text-xs text-muted-foreground">{hint}</p>
  </div>
);

/**
 * The questions that matter most, and what was answered in short. The one that
 * was answered last stays as it is, so that it can be changed, by keys as well,
 * before the next one is looked at.
 */
function Questions({
  design,
  copy,
}: {
  readonly design: AnalysisDesign;
  readonly copy: Copy;
}) {
  const [touched, setTouched] = useState<string>();
  const [edited, setEdited] = useState<string>();
  const focusGiven = useCallback(() => setEdited(undefined), []);
  const [all, setAll] = useState(false);
  const { asked, questions } = design.plan!;
  const open = questions.filter(({ id }) => id !== touched);
  const shown = new Set(
    (all ? open : open.slice(0, AT_ONCE)).map(({ id }) => id),
  );
  const answered = asked.filter(
    (question) => question.id !== touched && !open.includes(question),
  );
  const more = open.length - shown.size;
  return (
    <section className="space-y-3" aria-label={copy.questions}>
      <Heading title={copy.questions} hint={copy.questionsHint} />
      {answered.length > 0 && (
        <ul className="divide-y border" aria-label={copy.plan.confirmed}>
          {answered.map((question) => (
            <Answered
              key={question.id}
              question={question}
              design={design}
              copy={copy}
              onEdit={() => {
                setTouched(question.id);
                setEdited(question.id);
              }}
            />
          ))}
        </ul>
      )}
      {asked
        .filter(({ id }) => id === touched || shown.has(id))
        .map((question) => (
          <Ask
            key={question.id}
            question={question}
            design={design}
            copy={copy}
            focused={question.id === edited}
            onFocused={focusGiven}
            onTouch={() => setTouched(question.id)}
          />
        ))}
      {more > 0 && (
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={() => setAll(true)}
        >
          {formatI18nTemplate(copy.plan.more, { count: more })}
        </Button>
      )}
    </section>
  );
}

export function PlanQuestions({
  design,
  messages,
}: {
  readonly design: AnalysisDesign;
  readonly messages: AppMessages;
}) {
  const copy = messages.customAnalyses.metric;
  const plan = design.plan!;
  const offered = design.directions;
  const fields = (["numbers", "splits"] as const).filter(
    (kind) =>
      (kind === "numbers"
        ? offered.includes("numbers") || offered.includes("states")
        : offered.includes("categories")) &&
      // With everything in use there is nothing to choose, only to take back.
      (design.pickedFields(kind) ||
        plan.fields[kind].some(({ chosen }) => !chosen)),
  );
  return (
    <div className="space-y-6">
      <section className="space-y-3" aria-label={copy.plan.look}>
        <Heading title={copy.plan.look} hint={copy.plan.lookHint} />
        <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
          {plan.directions.map((direction) => {
            const { name, hint } = copy.plan.directions[direction];
            return (
              <Label
                key={direction}
                className="flex cursor-pointer items-start gap-3 border p-3 transition-colors hover:bg-accent/40 has-data-[state=checked]:border-primary has-data-[state=checked]:bg-primary/5"
              >
                <Checkbox
                  aria-label={name}
                  checked={offered.includes(direction)}
                  onCheckedChange={() => design.toggleDirection(direction)}
                />
                <span className="min-w-0 flex-1 space-y-1">
                  <span className="block">{name}</span>
                  <span className="block text-xs/relaxed font-normal text-muted-foreground">
                    {hint}
                  </span>
                </span>
              </Label>
            );
          })}
        </div>
        {fields.length > 0 && (
          <div className="space-y-3">
            {fields.map((kind) => (
              <FieldChoices
                key={kind}
                kind={kind}
                design={design}
                copy={copy}
              />
            ))}
            <p className="text-xs text-muted-foreground">
              {copy.plan.fieldsHint}
            </p>
          </div>
        )}
      </section>
      {plan.asked.length > 0 && (
        <Questions key={design.eventKey} design={design} copy={copy} />
      )}
    </div>
  );
}
