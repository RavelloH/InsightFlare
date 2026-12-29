import { canEqualWeightAverageCanvasColumn } from "@/lib/analytics/canvas-transforms-schema";

import type { BindableField } from "./canvas-editor-model";
import type {
  Copy,
  Option,
  Options,
  Order,
  Step,
} from "./canvas-transform-parts";
import { asc, List, Pick, Text } from "./canvas-transform-parts";

export type ParameterProps = {
  readonly draft: Step;
  readonly set: (step: Step) => void;
  readonly fields: readonly BindableField[];
  readonly copy: Copy;
  readonly options: Options;
  readonly datasetLabel: (id: string) => string;
};

/** Shared pickers for a step's parameters: fields of its input, choices, lists and sort orders. */
export function parameterKit({
  draft,
  fields,
  copy,
  options,
  datasetLabel,
}: ParameterProps) {
  const fieldsOf = (
    datasetId: string | undefined,
    predicate?: (column: BindableField["column"]) => boolean,
  ): Option[] =>
    fields
      .filter(
        (field) =>
          field.datasetId === datasetId &&
          (!predicate || predicate(field.column)),
      )
      .map(({ column }) => ({
        value: column.id,
        label:
          column.label && column.label !== column.id
            ? `${column.label} (${column.id})`
            : column.id,
      }));
  const known = fieldsOf(draft.inputs[0]);
  const additiveFieldsOf = (datasetId: string | undefined): Option[] =>
    fieldsOf(datasetId, (column) => column.additivity === "additive");
  const additive = additiveFieldsOf(draft.inputs[0]);
  const averageableFieldsOf = (datasetId: string | undefined): Option[] =>
    fieldsOf(datasetId, canEqualWeightAverageCanvasColumn);
  const averageable = averageableFieldsOf(draft.inputs[0]);
  /** Time fields of the input, with the period each value starts. */
  const times = fields.flatMap(({ datasetId, column }) =>
    datasetId === draft.inputs[0] &&
    column.type === "instant" &&
    column.timeInterval
      ? [{ id: column.id, interval: column.timeInterval }]
      : [],
  );
  // Before the input has been read, a field is typed by its ID. When the input
  // schema is known but zero columns are eligible for the chosen operation,
  // keep a disabled selector instead of falling back to raw ID input.
  const field = (
    label: string,
    value: string,
    change: (value: string) => void,
    choices: readonly Option[] = known,
    schemaKnown = choices.length > 0,
  ) =>
    choices.length || schemaKnown ? (
      <Pick
        label={label}
        value={value}
        options={choices}
        placeholder={
          choices.length ? copy("chooseField") : copy("noEligibleFields")
        }
        disabled={!choices.length && !value}
        onChange={change}
      />
    ) : (
      <Text label={label} value={value} onChange={change} />
    );
  const choose = <G extends keyof Options>(
    group: G,
    values: readonly (keyof Options[G] & string)[],
  ): Option[] =>
    values.map((value) => ({
      value,
      label: String(options[group][value]),
    }));
  const fieldList = (
    label: string,
    itemLabel: string,
    values: readonly string[],
    change: (values: string[]) => void,
    minimum = 0,
  ) => (
    <List
      label={label}
      itemLabel={itemLabel}
      items={values}
      min={minimum}
      max={16}
      make={() => ""}
      onChange={change}
      copy={copy}
      columns=""
      render={(value, index, edit) =>
        field(`${itemLabel} ${index + 1}`, value, edit)
      }
    />
  );
  const order = (
    values: readonly Order[],
    change: (values: Order[]) => void,
    label = copy("sortBy"),
  ) => (
    <List
      label={label}
      itemLabel={copy("sortField")}
      items={values}
      min={1}
      max={8}
      make={asc}
      onChange={change}
      copy={copy}
      columns="sm:grid-cols-3"
      render={(item, index, edit) => (
        <>
          {field(`${copy("sortField")} ${index + 1}`, item.fieldId, (fieldId) =>
            edit({ ...item, fieldId }),
          )}
          <Pick
            label={copy("direction")}
            value={item.direction}
            options={choose("direction", ["asc", "desc"])}
            onChange={(direction) =>
              edit({
                ...item,
                direction: direction === "desc" ? "desc" : "asc",
              })
            }
          />
          <Pick
            label={copy("absent")}
            value={item.absent}
            options={choose("absent", ["first", "last"])}
            onChange={(absent) =>
              edit({ ...item, absent: absent === "first" ? "first" : "last" })
            }
          />
        </>
      )}
    />
  );
  return {
    fields,
    copy,
    options,
    datasetLabel,
    field,
    choose,
    fieldList,
    order,
    known,
    additive,
    averageable,
    times,
    fieldsOf,
    additiveFieldsOf,
    averageableFieldsOf,
  };
}

export type ParameterKit = ReturnType<typeof parameterKit>;
