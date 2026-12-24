import type { DataSource } from "@/lib/custom-dashboards/contract/config";
import type {
  DashboardPreset,
  DashboardPresetSources,
} from "@/lib/custom-dashboards/presets/dashboards";
import { presetChoiceValues } from "@/lib/custom-dashboards/presets/instantiate";
import type {
  CardPresetDefinition,
  CardPresetValue,
} from "@/lib/custom-dashboards/presets/types";

export const SOURCES: Readonly<Record<DataSource["type"], DataSource>> = {
  site: { type: "site", siteId: "site-a" },
  sites: { type: "sites", siteIds: ["site-a", "site-b"] },
  team: { type: "team", teamId: "team-a" },
};

type Answers = Readonly<Record<string, CardPresetValue>>;

/** Every combination of source kind and choice a preset offers. */
export function presetAnswers(preset: CardPresetDefinition): Answers[] {
  return preset.params.reduce<Answers[]>(
    (combinations, param) =>
      combinations.flatMap((values) => {
        const options = (): readonly CardPresetValue[] => {
          switch (param.kind) {
            case "source":
              return param.id === "baseline"
                ? [{ type: "site", siteId: "site-b" }]
                : param.accepts.map((kind) => SOURCES[kind]);
            case "choice":
              return presetChoiceValues(param, values);
            case "number":
              return [param.initial ?? 100];
            case "event":
              return ["custom:signup"];
            case "property":
              return [param.valueType === "string" ? "/plan" : "/" + param.id];
            default:
              return [param.kind + "-1"];
          }
        };
        return options().map((option) => ({ ...values, [param.id]: option }));
      }),
    [{}],
  );
}

/** Every way the slots of a dashboard preset can be filled. */
export const dashboardSources = ({
  slots,
}: DashboardPreset): DashboardPresetSources[] =>
  slots.reduce<DashboardPresetSources[]>(
    (all, { id, accepts }) =>
      all.flatMap((sources) =>
        accepts.map((kind) => ({
          ...sources,
          [id]:
            id === "secondary"
              ? { type: "site" as const, siteId: "site-b" }
              : SOURCES[kind],
        })),
      ),
    [{}],
  );
