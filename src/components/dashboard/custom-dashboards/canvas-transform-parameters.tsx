import { AlignParameters, FormulaParameters } from "./canvas-transform-combine";
import { parameterKit, type ParameterProps } from "./canvas-transform-kit";
import {
  CastParameters,
  NormalizeParameters,
  PivotParameters,
  ProjectParameters,
  SeriesSplitParameters,
  UnpivotParameters,
} from "./canvas-transform-reshape";
import {
  FilterParameters,
  GapFillParameters,
  GroupParameters,
  SortParameters,
  UnionParameters,
  WindowParameters,
} from "./canvas-transform-rows";

export type { ParameterProps } from "./canvas-transform-kit";

/** The parameter form for one step, by its kind. */
export function Parameters(
  props: ParameterProps & { readonly singleProjectField?: boolean },
) {
  const { draft, set } = props;
  const kit = parameterKit(props);
  switch (draft.kind) {
    case "sort":
      return <SortParameters draft={draft} set={set} kit={kit} />;
    case "filter":
      return <FilterParameters draft={draft} set={set} kit={kit} />;
    case "group":
      return <GroupParameters draft={draft} set={set} kit={kit} />;
    case "gapFill":
      return <GapFillParameters draft={draft} set={set} kit={kit} />;
    case "window":
      return <WindowParameters draft={draft} set={set} kit={kit} />;
    case "cast":
      return <CastParameters draft={draft} set={set} kit={kit} />;
    case "normalize":
      return <NormalizeParameters draft={draft} set={set} kit={kit} />;
    case "pivot":
      return <PivotParameters draft={draft} set={set} kit={kit} />;
    case "unpivot":
      return <UnpivotParameters draft={draft} set={set} kit={kit} />;
    case "seriesSplit":
      return <SeriesSplitParameters draft={draft} set={set} kit={kit} />;
    case "project":
      return (
        <ProjectParameters
          draft={draft}
          set={set}
          kit={kit}
          maxFields={props.singleProjectField ? 1 : 32}
        />
      );
    case "union":
      return <UnionParameters draft={draft} set={set} kit={kit} />;
    case "align":
      return <AlignParameters draft={draft} set={set} kit={kit} />;
    case "formula":
      return <FormulaParameters draft={draft} set={set} kit={kit} />;
  }
}
