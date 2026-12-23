import { CANVAS_FORMULA_LIMITS } from "@/lib/analytics/canvas-formula";

import type { ParameterKit } from "./canvas-transform-kit";
import type { Step } from "./canvas-transform-parts";
import { List, output, Pick, Text } from "./canvas-transform-parts";

type KindProps<K extends Step["kind"]> = {
  readonly draft: Extract<Step, { kind: K }>;
  readonly set: (step: Step) => void;
  readonly kit: ParameterKit;
};

export function AlignParameters({ draft, set, kit }: KindProps<"align">) {
  const { copy, field, choose, fieldsOf } = kit;
  const p = draft.params;
  const change = (params: typeof p) => set({ ...draft, params });
  const right = fieldsOf(draft.inputs[1]);
  const keyed = p.broadcast === "none";
  return (
    <>
      <div className="grid gap-3 sm:grid-cols-2">
        <Pick
          label={copy("broadcast")}
          value={p.broadcast}
          options={choose("broadcast", ["none", "right", "left"])}
          onChange={(broadcast) => {
            if (broadcast === "none")
              change({
                ...p,
                broadcast,
                keys: p.keys.length ? p.keys : [{ left: "", right: "" }],
              });
            else if (broadcast === "left" || broadcast === "right")
              change({ ...p, broadcast, keys: [], mode: "inner" });
          }}
        />
        {keyed ? (
          <Pick
            label={copy("joinMode")}
            value={p.mode}
            options={choose("join", ["left", "inner", "full"])}
            onChange={(mode) => {
              if (mode === "left" || mode === "inner" || mode === "full")
                change({ ...p, mode });
            }}
          />
        ) : null}
        {keyed ? (
          <Pick
            label={copy("matchAbsent")}
            value={p.matchAbsent}
            options={choose("matchAbsent", ["never", "tagged"])}
            onChange={(matchAbsent) =>
              change({
                ...p,
                matchAbsent: matchAbsent === "tagged" ? "tagged" : "never",
              })
            }
          />
        ) : null}
      </div>
      {keyed ? (
        <List
          label={copy("matchKeys")}
          itemLabel={copy("key")}
          items={p.keys}
          min={1}
          max={8}
          make={() => ({ left: "", right: "" })}
          onChange={(keys) => change({ ...p, keys })}
          copy={copy}
          render={(pair, index, edit) => (
            <>
              {field(`${copy("leftField")} ${index + 1}`, pair.left, (left) =>
                edit({ ...pair, left }),
              )}
              {field(
                `${copy("rightField")} ${index + 1}`,
                pair.right,
                (value) => edit({ ...pair, right: value }),
                right,
              )}
            </>
          )}
        />
      ) : null}
      <List
        label={copy("rightFields")}
        itemLabel={copy("field")}
        items={p.rightFields ?? []}
        min={0}
        max={16}
        make={(index) => ({ fieldId: "", as: `right_${index + 1}` })}
        onChange={(rightFields) =>
          change({
            ...p,
            rightFields: rightFields.length ? rightFields : undefined,
          })
        }
        copy={copy}
        render={(item, index, edit) => (
          <>
            {field(
              `${copy("field")} ${index + 1}`,
              item.fieldId,
              (fieldId) => edit({ ...item, fieldId }),
              right,
            )}
            <Text
              label={copy("outputName")}
              value={item.as}
              onChange={(as) => edit({ ...item, as })}
            />
          </>
        )}
      />
    </>
  );
}

export function FormulaParameters({ draft, set, kit }: KindProps<"formula">) {
  const { copy, datasetLabel, field, known } = kit;
  const source = draft.inputs[0] ?? "";
  return (
    <List
      label={copy("outputs")}
      itemLabel={copy("output")}
      items={draft.params.outputs}
      min={1}
      max={CANVAS_FORMULA_LIMITS.outputs}
      make={output}
      onChange={(outputs) =>
        set({ ...draft, params: { ...draft.params, outputs } })
      }
      copy={copy}
      columns=""
      render={(out, i, edit) => (
        <div className="flex min-w-0 flex-col gap-3">
          <List
            label={copy("variables")}
            itemLabel={copy("variable")}
            items={out.variables}
            min={0}
            max={CANVAS_FORMULA_LIMITS.variables}
            make={(index) => ({
              name: `v${index + 1}`,
              ref: { datasetId: source, fieldId: "" },
            })}
            onChange={(variables) => edit({ ...out, variables })}
            copy={copy}
            columns={i > 0 ? "sm:grid-cols-3" : "sm:grid-cols-2"}
            render={(v, index, put) => {
              // Later outputs may also read the ones before them.
              const earlier = draft.params.outputs
                .slice(0, i)
                .map((o) => ({ value: o.fieldId, label: o.fieldId }));
              return (
                <>
                  <Text
                    label={`${copy("variable")} ${index + 1}`}
                    value={v.name}
                    onChange={(name) => put({ ...v, name })}
                  />
                  {i > 0 ? (
                    <Pick
                      label={copy("from")}
                      value={v.ref.datasetId}
                      options={[
                        { value: source, label: datasetLabel(source) },
                        { value: draft.id, label: copy("earlierResults") },
                      ]}
                      onChange={(datasetId) =>
                        put({ ...v, ref: { datasetId, fieldId: "" } })
                      }
                    />
                  ) : null}
                  {field(
                    `${copy("field")} · ${v.name || index + 1}`,
                    v.ref.fieldId,
                    (fieldId) => put({ ...v, ref: { ...v.ref, fieldId } }),
                    v.ref.datasetId === draft.id ? earlier : known,
                  )}
                </>
              );
            }}
          />
          <Text
            label={copy("expression")}
            value={out.expression}
            placeholder={
              out.variables.length
                ? out.variables
                    .map((v) => v.name)
                    .filter(Boolean)
                    .join(" + ")
                : copy("expressionPlaceholder")
            }
            onChange={(expression) => edit({ ...out, expression })}
          />
          <div className="grid gap-2 sm:grid-cols-2">
            <Text
              label={copy("outputName")}
              value={out.fieldId}
              onChange={(fieldId) => edit({ ...out, fieldId })}
            />
            <Text
              label={copy("displayName")}
              value={out.label ?? ""}
              onChange={(label) =>
                edit(
                  label
                    ? { ...out, label }
                    : {
                        fieldId: out.fieldId,
                        expression: out.expression,
                        variables: out.variables,
                      },
                )
              }
            />
          </div>
        </div>
      )}
    />
  );
}
