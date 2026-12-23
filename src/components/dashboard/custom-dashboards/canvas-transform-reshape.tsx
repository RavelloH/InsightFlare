import {
  canCastCanvasColumn,
  canvasRuntimeCastSchema,
} from "@/lib/analytics/canvas-transforms-schema";

import type { ParameterKit } from "./canvas-transform-kit";
import type { ProjectField, Step } from "./canvas-transform-parts";
import { asc, List, NumberField, Pick, Text } from "./canvas-transform-parts";

type KindProps<K extends Step["kind"]> = {
  readonly draft: Extract<Step, { kind: K }>;
  readonly set: (step: Step) => void;
  readonly kit: ParameterKit;
};

export function CastParameters({ draft, set, kit }: KindProps<"cast">) {
  const { field, fields, choose, copy } = kit;
  const p = draft.params;
  const source = fields.find(
    ({ datasetId, column }) =>
      datasetId === draft.inputs[0] && column.id === p.fieldId,
  )?.column;
  // An unread or data-named field can still be entered; preview checks its cells.
  const modes = canvasRuntimeCastSchema.shape.params.shape.mode.options.filter(
    (mode) => source?.unit === undefined || canCastCanvasColumn(source, mode),
  );
  return (
    <div className="grid gap-3 sm:grid-cols-2">
      {field(copy("field"), p.fieldId, (fieldId) =>
        set({ ...draft, params: { ...p, fieldId } }),
      )}
      <Pick
        label={copy("castMode")}
        placeholder={copy("chooseCast")}
        value={modes.includes(p.mode) ? p.mode : ""}
        options={choose("cast", modes)}
        onChange={(value) => {
          const mode = modes.find((item) => item === value);
          if (mode) set({ ...draft, params: { ...p, mode } });
        }}
      />
      <Text
        label={copy("outputName")}
        value={p.as}
        onChange={(as) => set({ ...draft, params: { ...p, as } })}
      />
      {modes.length === 0 && (
        <p className="text-xs text-muted-foreground">
          {copy("castIncompatible")}
        </p>
      )}
    </div>
  );
}

export function NormalizeParameters({
  draft,
  set,
  kit,
}: KindProps<"normalize">) {
  const { copy, field, choose, fieldList, order } = kit;
  const p = draft.params;
  const change = (params: typeof p) => set({ ...draft, params });
  return (
    <>
      <div className="grid gap-3 sm:grid-cols-2">
        <Pick
          label={copy("method")}
          value={p.method}
          options={choose("normalize", [
            "percentOfTotal",
            "minMax",
            "indexBase100",
          ])}
          onChange={(method) => {
            if (method === "indexBase100")
              change({ ...p, method, order: p.order ?? [asc()] });
            else if (method === "minMax")
              change({ ...p, method, order: undefined });
            else if (method === "percentOfTotal")
              change({ ...p, method, order: undefined, partitionBy: [] });
          }}
        />
        {field(copy("field"), p.fieldId, (fieldId) =>
          change({ ...p, fieldId }),
        )}
        <Text
          label={copy("outputName")}
          value={p.as}
          onChange={(as) => change({ ...p, as })}
        />
      </div>
      {p.method === "indexBase100" && p.order
        ? order(p.order, (order) => change({ ...p, order }), copy("baseline"))
        : null}
      {p.method !== "percentOfTotal"
        ? fieldList(
            copy("partitionBy"),
            copy("key"),
            p.partitionBy,
            (partitionBy) => change({ ...p, partitionBy }),
          )
        : null}
    </>
  );
}

export function PivotParameters({ draft, set, kit }: KindProps<"pivot">) {
  const { copy, field, fieldList } = kit;
  return (
    <>
      {field(copy("columnField"), draft.params.columnField, (columnField) =>
        set({ ...draft, params: { ...draft.params, columnField } }),
      )}
      {fieldList(
        copy("rowFields"),
        copy("key"),
        draft.params.rowFields,
        (rowFields) =>
          set({ ...draft, params: { ...draft.params, rowFields } }),
      )}
      {fieldList(
        copy("valueFields"),
        copy("field"),
        draft.params.measures,
        (measures) => set({ ...draft, params: { ...draft.params, measures } }),
        1,
      )}
    </>
  );
}

export function UnpivotParameters({ draft, set, kit }: KindProps<"unpivot">) {
  const { copy, fieldList } = kit;
  return (
    <>
      {fieldList(
        copy("keyFields"),
        copy("key"),
        draft.params.keyFields,
        (keyFields) =>
          set({ ...draft, params: { ...draft.params, keyFields } }),
      )}
      {fieldList(
        copy("valueFields"),
        copy("field"),
        draft.params.fields,
        (values) =>
          set({ ...draft, params: { ...draft.params, fields: values } }),
        1,
      )}
      <div className="grid gap-3 sm:grid-cols-2">
        <Text
          label={copy("nameField")}
          value={draft.params.nameField}
          onChange={(nameField) =>
            set({ ...draft, params: { ...draft.params, nameField } })
          }
        />
        <Text
          label={copy("valueField")}
          value={draft.params.valueField}
          onChange={(valueField) =>
            set({ ...draft, params: { ...draft.params, valueField } })
          }
        />
      </div>
    </>
  );
}

export function SeriesSplitParameters({
  draft,
  set,
  kit,
}: KindProps<"seriesSplit">) {
  const { copy, field, choose, fieldList, fieldsOf } = kit;
  const p = draft.params;
  const change = (params: typeof p) => set({ ...draft, params });
  const rankingFields = fieldsOf(draft.inputs[1]);
  return (
    <>
      <div className="grid gap-3 sm:grid-cols-2">
        {field(copy("seriesField"), p.seriesField, (seriesField) =>
          change({ ...p, seriesField }),
        )}
        {field(copy("weightField"), p.weightField, (weightField) =>
          change({ ...p, weightField }),
        )}
        <NumberField
          label={copy("topN")}
          value={p.limit}
          min={1}
          max={20}
          onChange={(limit) => change({ ...p, limit })}
        />
        <Pick
          label={copy("other")}
          value={p.other}
          options={choose("other", ["off", "verified"])}
          onChange={(other) =>
            change({
              ...p,
              other: other === "verified" ? "verified" : "off",
            })
          }
        />
        {p.ranking
          ? field(
              copy("rankingSeries"),
              p.ranking.seriesField,
              (seriesField) =>
                change({
                  ...p,
                  ranking: {
                    weightField: p.ranking?.weightField ?? "",
                    seriesField,
                  },
                }),
              rankingFields,
            )
          : null}
        {p.ranking
          ? field(
              copy("rankingWeight"),
              p.ranking.weightField,
              (weightField) =>
                change({
                  ...p,
                  ranking: {
                    seriesField: p.ranking?.seriesField ?? "",
                    weightField,
                  },
                }),
              rankingFields,
            )
          : null}
      </div>
      {fieldList(copy("periodKeys"), copy("key"), p.periodKeys, (periodKeys) =>
        change({ ...p, periodKeys }),
      )}
    </>
  );
}

export function ProjectParameters({
  draft,
  set,
  kit,
  maxFields = 32,
}: KindProps<"project"> & { readonly maxFields?: number }) {
  const { copy, field } = kit;
  return (
    <List<ProjectField>
      label={copy("fields")}
      itemLabel={copy("field")}
      items={draft.params.fields}
      min={1}
      max={maxFields}
      make={(): ProjectField => ({ fieldId: "" })}
      onChange={(list) => set({ ...draft, params: { fields: list } })}
      copy={copy}
      columns="sm:grid-cols-2"
      render={(item, index, edit) => (
        <>
          {field(`${copy("field")} ${index + 1}`, item.fieldId, (fieldId) =>
            edit({ ...item, fieldId }),
          )}
          <Text
            label={copy("displayName")}
            value={item.label ?? ""}
            onChange={(label) =>
              edit(
                label
                  ? { ...item, label }
                  : { fieldId: item.fieldId, as: item.as },
              )
            }
          />
        </>
      )}
    />
  );
}
