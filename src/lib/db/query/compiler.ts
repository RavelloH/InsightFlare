import {
  assertD1StatementBudget,
  D1_MAX_BOUND_PARAMETERS,
} from "@/lib/db/d1-budget";
import {
  concat,
  join,
  parameter,
  parenthesize,
  type SqlFragment,
  text,
} from "@/lib/db/sql/fragment";
import { identifier } from "@/lib/db/sql/identifier";
import type { DatabaseStatement } from "@/lib/db/types";

import type { CompiledQuery } from "./compiled";
import { DatabaseCompilerError } from "./errors";
import type {
  AnyExpression,
  AnyInListExpression,
  RelationScope,
  SqlExpression,
} from "./expression";
import {
  hasSamePhysicalMembershipOptimization,
  lowerLogicalPlan,
  optimizePhysicalMembershipBudget,
  type PhysicalMembershipUsage,
  type PhysicalQueryPlan,
  validatePhysicalQueryPlan,
} from "./physical-plan";
import type { LogicalQueryNode, QuerySource, Relation } from "./plan";
import type { ProjectNode } from "./plan";

interface DirectColumnRef {
  readonly alias: string;
  readonly sqlName: string;
}

export interface ScopeBinding {
  readonly alias: string;
  readonly fieldNames?: readonly string[];
  readonly directColumns?: readonly (DirectColumnRef | undefined)[];
}

interface RenderContext {
  scanAlias: number;
  queryAlias: number;
  leftAlias: number;
  rightAlias: number;
  readonly fuseDerivedTables: boolean;
  readonly sharedRelations: ReadonlyMap<LogicalQueryNode, string>;
  readonly directScanProjections: ReadonlyMap<
    ProjectNode,
    PhysicalQueryPlan<object>["directScanProjections"][number]
  >;
  readonly membershipStrategies?: ReadonlyMap<
    AnyInListExpression,
    { readonly strategy: "native" | "json-text"; readonly jsonText?: string }
  >;
  readonly membershipUsage?: Map<AnyInListExpression, number>;
  bypassSharedNode?: LogicalQueryNode;
}

function nextAlias(
  context: RenderContext,
  prefix: "t" | "q" | "l" | "r",
): string {
  const key =
    prefix === "t"
      ? "scanAlias"
      : prefix === "q"
        ? "queryAlias"
        : prefix === "l"
          ? "leftAlias"
          : "rightAlias";
  const value = context[key];
  context[key]++;
  return `${prefix}${value}`;
}

function column(index: number, alias: string, fieldName?: string): SqlFragment {
  return concat(
    identifier(alias),
    text("."),
    identifier(fieldName ?? `_c${index}`),
  );
}

function outputList(
  width: number,
  alias: string,
  outputOffset = 0,
): SqlFragment[] {
  return Array.from({ length: width }, (_, index) =>
    concat(column(index, alias), text(` AS "_c${index + outputOffset}"`)),
  );
}

function resolveColumn(
  expression: Extract<SqlExpression, { kind: "column" }>,
  scopes: ReadonlyMap<RelationScope, ScopeBinding>,
): SqlFragment {
  const binding = scopes.get(expression.scope);
  if (!binding)
    throw new DatabaseCompilerError(
      "invalid_plan",
      `No SQL scope is available for column "${expression.name}"`,
    );
  const direct = binding.directColumns?.[expression.index];
  if (direct) return column(expression.index, direct.alias, direct.sqlName);
  return column(
    expression.index,
    binding.alias,
    binding.fieldNames?.[expression.index],
  );
}

/**
 * SQLite `char(...)` argument matching ECMAScript `String.prototype.trim()`,
 * used by Filter v1's trimmed-text fields. SQLite's 1-argument `TRIM()` only
 * strips ASCII space (U+0020).
 */
export const SQLITE_ECMASCRIPT_TRIM_CHARS =
  "char(9, 10, 11, 12, 13, 32, 160, 5760, 8192, 8193, 8194, 8195, 8196, 8197, 8198, 8199, 8200, 8201, 8202, 8232, 8233, 8239, 8287, 12288, 65279)";

export function compileD1Expression(
  expression: SqlExpression,
  scopes: ReadonlyMap<RelationScope, ScopeBinding>,
  context: RenderContext = renderContext(new Map()),
): SqlFragment {
  switch (expression.kind) {
    case "column":
      return resolveColumn(expression, scopes);
    case "parameter":
      return parameter(expression.value);
    case "excluded":
      return concat(
        identifier("excluded"),
        text("."),
        identifier(expression.name),
      );
    case "binary":
      return parenthesize(
        concat(
          compileD1Expression(expression.left, scopes, context),
          text(` ${expression.operator} `),
          compileD1Expression(expression.right, scopes, context),
        ),
      );
    case "boolean":
      return parenthesize(
        join(
          expression.expressions.map((item) =>
            compileD1Expression(item, scopes, context),
          ),
          text(` ${expression.operator} `),
        ),
      );
    case "not":
      return concat(
        text("NOT "),
        parenthesize(
          compileD1Expression(expression.expression, scopes, context),
        ),
      );
    case "null-check":
      return concat(
        compileD1Expression(expression.expression, scopes, context),
        text(expression.not ? " IS NOT NULL" : " IS NULL"),
      );
    case "in-list": {
      if (expression.values.length === 0) return text("(0)");
      const operand = compileD1Expression(
        expression.expression,
        scopes,
        context,
      );
      if (context.membershipUsage)
        context.membershipUsage.set(
          expression,
          (context.membershipUsage.get(expression) ?? 0) + 1,
        );
      const strategy = context.membershipStrategies?.get(expression);
      if (strategy?.strategy === "json-text") {
        if (typeof strategy.jsonText !== "string")
          throw new DatabaseCompilerError(
            "invalid_plan",
            "JSON membership strategy is missing its encoded values",
          );
        return concat(
          operand,
          text(" IN (SELECT value FROM json_each("),
          parameter(strategy.jsonText),
          text("))"),
        );
      }
      return concat(
        operand,
        text(" IN ("),
        join(expression.values.map((value) => parameter(value))),
        text(")"),
      );
    }
    case "in-subquery":
      return concat(
        compileD1Expression(expression.expression, scopes, context),
        text(" IN ("),
        compileQuerySource(expression.query, context, scopes),
        text(")"),
      );
    case "function":
      if (expression.name === "trim") {
        // Match ECMAScript String.prototype.trim(), used by Filter v1's
        // trimmed-text fields. SQLite's default TRIM() only removes U+0020.
        return concat(
          text("TRIM("),
          compileD1Expression(expression.arguments[0]!, scopes, context),
          text(`, ${SQLITE_ECMASCRIPT_TRIM_CHARS})`),
        );
      }
      return concat(
        text(expression.name.toUpperCase()),
        text("("),
        join(
          expression.arguments.map((item) =>
            compileD1Expression(item, scopes, context),
          ),
        ),
        text(")"),
      );
    case "aggregate":
      return concat(
        text(expression.name),
        text("("),
        expression.distinct ? text("DISTINCT ") : text(""),
        expression.expression
          ? compileD1Expression(expression.expression, scopes, context)
          : text("*"),
        text(")"),
      );
    case "coalesce":
      return concat(
        text("COALESCE("),
        join(
          expression.expressions.map((item) =>
            compileD1Expression(item, scopes, context),
          ),
        ),
        text(")"),
      );
    case "case":
      return concat(
        text("CASE"),
        ...expression.branches.map((branch) =>
          concat(
            text(" WHEN "),
            compileD1Expression(branch.when, scopes, context),
            text(" THEN "),
            compileD1Expression(branch.then, scopes, context),
          ),
        ),
        ...(expression.else
          ? [
              concat(
                text(" ELSE "),
                compileD1Expression(expression.else, scopes, context),
              ),
            ]
          : []),
        text(" END"),
      );
    case "unixepoch":
      return text("unixepoch()");
    case "scalar-subquery":
      return parenthesize(
        compileQuerySource(expression.query, context, scopes),
      );
  }
}

function extendScopes(
  outerScopes: ReadonlyMap<RelationScope, ScopeBinding>,
  bindings: readonly (readonly [RelationScope, ScopeBinding])[],
): Map<RelationScope, ScopeBinding> {
  return new Map([...outerScopes, ...bindings]);
}

interface ProjectedColumn {
  readonly expr: SqlFragment;
  readonly directColumn?: DirectColumnRef;
}

interface SelectBlock {
  readonly distinct: boolean;
  readonly hasAggregates: boolean;
  readonly projections: readonly ProjectedColumn[];
  readonly from: SqlFragment;
  readonly where: readonly SqlFragment[];
  readonly groupBy: readonly SqlFragment[];
  readonly orderBy: readonly SqlFragment[];
  readonly limit?: SqlFragment;
  readonly offset?: SqlFragment;
}

type CompiledNodeResult =
  | { readonly kind: "select"; readonly block: SelectBlock }
  | { readonly kind: "sql"; readonly fragment: SqlFragment };

interface CompiledFromItem {
  readonly from: SqlFragment;
  readonly projections: readonly ProjectedColumn[];
  readonly scopeBinding: ScopeBinding;
}

function isBaseFusible(block: SelectBlock): boolean {
  return (
    !block.distinct &&
    !block.hasAggregates &&
    block.groupBy.length === 0 &&
    block.orderBy.length === 0 &&
    block.limit === undefined
  );
}

function directColumnsOf(
  projections: readonly ProjectedColumn[],
): readonly (DirectColumnRef | undefined)[] {
  return projections.map((projection) => projection.directColumn);
}

function allProjectionsDirect(
  projections: readonly ProjectedColumn[],
): boolean {
  return projections.every(
    (projection) => projection.directColumn !== undefined,
  );
}

function expressionReferencedColumnsDirect(
  expression: SqlExpression,
  targetScope: RelationScope,
  directColumns: readonly (DirectColumnRef | undefined)[],
): boolean {
  switch (expression.kind) {
    case "column":
      return (
        expression.scope !== targetScope ||
        directColumns[expression.index] !== undefined
      );
    case "parameter":
    case "excluded":
    case "unixepoch":
      return true;
    case "binary":
      return (
        expressionReferencedColumnsDirect(
          expression.left,
          targetScope,
          directColumns,
        ) &&
        expressionReferencedColumnsDirect(
          expression.right,
          targetScope,
          directColumns,
        )
      );
    case "boolean":
    case "coalesce":
      return expression.expressions.every((item) =>
        expressionReferencedColumnsDirect(item, targetScope, directColumns),
      );
    case "not":
    case "null-check":
    case "in-list":
      return expressionReferencedColumnsDirect(
        expression.expression,
        targetScope,
        directColumns,
      );
    case "function":
      return expression.arguments.every((item) =>
        expressionReferencedColumnsDirect(item, targetScope, directColumns),
      );
    case "aggregate":
      return (
        !expression.expression ||
        expressionReferencedColumnsDirect(
          expression.expression,
          targetScope,
          directColumns,
        )
      );
    case "case":
      return (
        expression.branches.every(
          (branch) =>
            expressionReferencedColumnsDirect(
              branch.when,
              targetScope,
              directColumns,
            ) &&
            expressionReferencedColumnsDirect(
              branch.then,
              targetScope,
              directColumns,
            ),
        ) &&
        (!expression.else ||
          expressionReferencedColumnsDirect(
            expression.else,
            targetScope,
            directColumns,
          ))
      );
    case "in-subquery":
      return (
        expressionReferencedColumnsDirect(
          expression.expression,
          targetScope,
          directColumns,
        ) &&
        nodeReferencedColumnsDirect(
          expression.query.node,
          targetScope,
          directColumns,
        )
      );
    case "scalar-subquery":
      return nodeReferencedColumnsDirect(
        expression.query.node,
        targetScope,
        directColumns,
      );
  }
}

function nodeReferencedColumnsDirect(
  node: LogicalQueryNode,
  targetScope: RelationScope,
  directColumns: readonly (DirectColumnRef | undefined)[],
): boolean {
  switch (node.kind) {
    case "scan":
      return true;
    case "filter":
      return (
        expressionReferencedColumnsDirect(
          node.predicate,
          targetScope,
          directColumns,
        ) &&
        nodeReferencedColumnsDirect(node.input.node, targetScope, directColumns)
      );
    case "project":
      return (
        node.projections.every((projection) =>
          expressionReferencedColumnsDirect(
            projection.expression,
            targetScope,
            directColumns,
          ),
        ) &&
        nodeReferencedColumnsDirect(node.input.node, targetScope, directColumns)
      );
    case "join":
    case "semi-join":
    case "anti-join":
      return (
        expressionReferencedColumnsDirect(
          node.condition,
          targetScope,
          directColumns,
        ) &&
        nodeReferencedColumnsDirect(
          node.left.node,
          targetScope,
          directColumns,
        ) &&
        nodeReferencedColumnsDirect(node.right.node, targetScope, directColumns)
      );
    case "aggregate":
      return (
        node.groups.every((group) =>
          expressionReferencedColumnsDirect(
            group.expression,
            targetScope,
            directColumns,
          ),
        ) &&
        node.aggregates.every((agg) =>
          expressionReferencedColumnsDirect(
            agg.expression,
            targetScope,
            directColumns,
          ),
        ) &&
        nodeReferencedColumnsDirect(node.input.node, targetScope, directColumns)
      );
    case "distinct":
      return nodeReferencedColumnsDirect(
        node.input.node,
        targetScope,
        directColumns,
      );
    case "sort":
      return (
        node.keys.every((key) =>
          expressionReferencedColumnsDirect(
            key.expression,
            targetScope,
            directColumns,
          ),
        ) &&
        nodeReferencedColumnsDirect(node.input.node, targetScope, directColumns)
      );
    case "limit":
      return (
        expressionReferencedColumnsDirect(
          node.count,
          targetScope,
          directColumns,
        ) &&
        (!node.offset ||
          expressionReferencedColumnsDirect(
            node.offset,
            targetScope,
            directColumns,
          )) &&
        nodeReferencedColumnsDirect(node.input.node, targetScope, directColumns)
      );
    case "union":
      return (
        nodeReferencedColumnsDirect(
          node.left.node,
          targetScope,
          directColumns,
        ) &&
        nodeReferencedColumnsDirect(node.right.node, targetScope, directColumns)
      );
  }
}

function allReferencedColumnsDirect(
  expressions: readonly SqlExpression[],
  targetScope: RelationScope,
  directColumns: readonly (DirectColumnRef | undefined)[],
): boolean {
  return expressions.every((expression) =>
    expressionReferencedColumnsDirect(expression, targetScope, directColumns),
  );
}

function expressionContainsAggregate(expression: SqlExpression): boolean {
  switch (expression.kind) {
    case "aggregate":
      return true;
    case "column":
    case "parameter":
    case "excluded":
    case "unixepoch":
    case "scalar-subquery":
      return false;
    case "binary":
      return (
        expressionContainsAggregate(expression.left) ||
        expressionContainsAggregate(expression.right)
      );
    case "boolean":
    case "coalesce":
      return expression.expressions.some(expressionContainsAggregate);
    case "not":
    case "null-check":
    case "in-list":
    case "in-subquery":
      return expressionContainsAggregate(expression.expression);
    case "function":
      return expression.arguments.some(expressionContainsAggregate);
    case "case":
      return (
        expression.branches.some(
          (branch) =>
            expressionContainsAggregate(branch.when) ||
            expressionContainsAggregate(branch.then),
        ) ||
        (expression.else !== undefined &&
          expressionContainsAggregate(expression.else))
      );
  }
}

function combinePredicates(predicates: readonly SqlFragment[]): SqlFragment {
  return predicates.length === 1
    ? predicates[0]!
    : join(
        predicates.map((predicate) => parenthesize(predicate)),
        text(" AND "),
      );
}

function renderSelectBlock(
  block: SelectBlock,
  outputNames?: readonly string[],
): SqlFragment {
  const selections = block.projections.map((projection, index) =>
    concat(
      projection.expr,
      text(" AS "),
      outputNames ? identifier(outputNames[index]!) : text(`"_c${index}"`),
    ),
  );
  return concat(
    text(block.distinct ? "SELECT DISTINCT " : "SELECT "),
    join(selections),
    text(" FROM "),
    block.from,
    ...(block.where.length === 0
      ? []
      : [text(" WHERE "), combinePredicates(block.where)]),
    ...(block.groupBy.length === 0
      ? []
      : [text(" GROUP BY "), join(block.groupBy)]),
    ...(block.orderBy.length === 0
      ? []
      : [text(" ORDER BY "), join(block.orderBy)]),
    ...(block.limit === undefined
      ? []
      : [
          text(" LIMIT "),
          block.limit,
          ...(block.offset === undefined
            ? []
            : [text(" OFFSET "), block.offset]),
        ]),
  );
}

function renderCompiledNode(result: CompiledNodeResult): SqlFragment {
  return result.kind === "select"
    ? renderSelectBlock(result.block)
    : result.fragment;
}

function projectionsForDirectColumns(
  directColumns: readonly DirectColumnRef[],
): readonly ProjectedColumn[] {
  return directColumns.map((directColumn, index) => ({
    expr: column(index, directColumn.alias, directColumn.sqlName),
    directColumn,
  }));
}

function selectBlockFromFromItem(item: CompiledFromItem): SelectBlock {
  return {
    distinct: false,
    hasAggregates: false,
    projections: item.projections,
    from: item.from,
    where: [],
    groupBy: [],
    orderBy: [],
  };
}

function wrapCompiledAsFromItem(
  compiled: CompiledNodeResult,
  width: number,
  context: RenderContext,
  prefix: "q" | "l" | "r",
): CompiledFromItem {
  const alias = nextAlias(context, prefix);
  const directColumns: DirectColumnRef[] = Array.from(
    { length: width },
    (_, index) => ({ alias, sqlName: `_c${index}` }),
  );
  return {
    from: concat(
      parenthesize(renderCompiledNode(compiled)),
      text(" AS "),
      identifier(alias),
    ),
    projections: projectionsForDirectColumns(directColumns),
    scopeBinding: { alias },
  };
}

function isDirectFromNode(
  node: LogicalQueryNode,
  context: RenderContext,
): boolean {
  const sharedName = context.sharedRelations.get(node);
  if (sharedName && context.bypassSharedNode !== node) return true;
  if (node.kind === "scan") return true;
  if (node.kind === "project" && context.directScanProjections.has(node))
    return true;
  return false;
}

function compileFromItem(
  node: LogicalQueryNode,
  context: RenderContext,
  outerScopes: ReadonlyMap<RelationScope, ScopeBinding>,
  prefix: "t" | "q" | "l" | "r",
): CompiledFromItem {
  const sharedName = context.sharedRelations.get(node);
  if (sharedName && context.bypassSharedNode !== node) {
    const alias = nextAlias(context, prefix === "t" ? "q" : prefix);
    const directColumns: DirectColumnRef[] = Array.from(
      { length: node.fields.length },
      (_, index) => ({ alias, sqlName: `_c${index}` }),
    );
    return {
      from: concat(identifier(sharedName), text(" AS "), identifier(alias)),
      projections: projectionsForDirectColumns(directColumns),
      scopeBinding: { alias },
    };
  }
  if (node.kind === "scan") {
    const alias = nextAlias(context, "t");
    const sqlNames = Object.values(node.table.columns).map(
      (item) => item.sqlName,
    );
    const directColumns: DirectColumnRef[] = sqlNames.map((sqlName) => ({
      alias,
      sqlName,
    }));
    return {
      from: concat(
        identifier(node.table.name),
        text(" AS "),
        identifier(alias),
      ),
      projections: projectionsForDirectColumns(directColumns),
      scopeBinding: { alias, fieldNames: sqlNames },
    };
  }
  if (node.kind === "project") {
    const directScanProjection = context.directScanProjections.get(node);
    if (directScanProjection) {
      const alias = nextAlias(context, "t");
      const directColumns: DirectColumnRef[] =
        directScanProjection.sqlColumnNames.map((sqlName) => ({
          alias,
          sqlName,
        }));
      return {
        from: concat(
          identifier(directScanProjection.scan.table.name),
          text(" AS "),
          identifier(alias),
        ),
        projections: projectionsForDirectColumns(directColumns),
        scopeBinding: {
          alias,
          fieldNames: directScanProjection.sqlColumnNames,
        },
      };
    }
  }
  const compiled = compileNodeResult(node, context, outerScopes);
  return wrapCompiledAsFromItem(
    compiled,
    node.fields.length,
    context,
    prefix === "t" ? "q" : prefix,
  );
}

function compileNodeResult(
  node: LogicalQueryNode,
  context: RenderContext,
  outerScopes: ReadonlyMap<RelationScope, ScopeBinding>,
): CompiledNodeResult {
  if (!context.fuseDerivedTables) {
    return {
      kind: "sql",
      fragment: compileNodeUnfused(node, context, outerScopes),
    };
  }
  const sharedName = context.sharedRelations.get(node);
  if (sharedName && context.bypassSharedNode !== node) {
    return {
      kind: "select",
      block: selectBlockFromFromItem(
        compileFromItem(node, context, outerScopes, "q"),
      ),
    };
  }
  switch (node.kind) {
    case "scan":
      return {
        kind: "select",
        block: selectBlockFromFromItem(
          compileFromItem(node, context, outerScopes, "t"),
        ),
      };
    case "filter": {
      const child = compileNodeResult(node.input.node, context, outerScopes);
      if (child.kind === "select" && isBaseFusible(child.block)) {
        const directColumns = directColumnsOf(child.block.projections);
        if (
          allReferencedColumnsDirect(
            [node.predicate],
            node.input.scope,
            directColumns,
          )
        ) {
          const scopes = extendScopes(outerScopes, [
            [node.input.scope, { alias: "", directColumns }],
          ]);
          const predicate = compileD1Expression(
            node.predicate,
            scopes,
            context,
          );
          return {
            kind: "select",
            block: {
              ...child.block,
              where: [...child.block.where, predicate],
            },
          };
        }
      }
      const fromItem = wrapCompiledAsFromItem(
        child,
        node.input.fields.length,
        context,
        "q",
      );
      const scopes = extendScopes(outerScopes, [
        [node.input.scope, fromItem.scopeBinding],
      ]);
      const predicate = compileD1Expression(node.predicate, scopes, context);
      return {
        kind: "select",
        block: {
          ...selectBlockFromFromItem(fromItem),
          where: [predicate],
        },
      };
    }
    case "project": {
      if (context.directScanProjections.has(node)) {
        return {
          kind: "select",
          block: selectBlockFromFromItem(
            compileFromItem(node, context, outerScopes, "t"),
          ),
        };
      }
      const child = compileNodeResult(node.input.node, context, outerScopes);
      const hasAggregates = node.projections.some((projection) =>
        expressionContainsAggregate(projection.expression),
      );
      if (
        child.kind === "select" &&
        isBaseFusible(child.block) &&
        allProjectionsDirect(child.block.projections)
      ) {
        const directColumns = directColumnsOf(child.block.projections);
        if (
          allReferencedColumnsDirect(
            node.projections.map((projection) => projection.expression),
            node.input.scope,
            directColumns,
          )
        ) {
          const scopes = extendScopes(outerScopes, [
            [node.input.scope, { alias: "", directColumns }],
          ]);
          const projections: ProjectedColumn[] = node.projections.map(
            (projection) => {
              const expr = compileD1Expression(
                projection.expression,
                scopes,
                context,
              );
              const directColumn =
                projection.expression.kind === "column" &&
                projection.expression.scope === node.input.scope
                  ? directColumns[projection.expression.index]
                  : undefined;
              return directColumn ? { expr, directColumn } : { expr };
            },
          );
          return {
            kind: "select",
            block: {
              ...child.block,
              hasAggregates,
              projections,
            },
          };
        }
      }
      const fromItem = wrapCompiledAsFromItem(
        child,
        node.input.fields.length,
        context,
        "q",
      );
      const scopes = extendScopes(outerScopes, [
        [node.input.scope, fromItem.scopeBinding],
      ]);
      const fromDirectColumns = directColumnsOf(fromItem.projections);
      const projections: ProjectedColumn[] = node.projections.map(
        (projection) => {
          const expr = compileD1Expression(
            projection.expression,
            scopes,
            context,
          );
          const directColumn =
            projection.expression.kind === "column" &&
            projection.expression.scope === node.input.scope
              ? fromDirectColumns[projection.expression.index]
              : undefined;
          return directColumn ? { expr, directColumn } : { expr };
        },
      );
      return {
        kind: "select",
        block: {
          ...selectBlockFromFromItem(fromItem),
          hasAggregates,
          projections,
        },
      };
    }
    case "join": {
      const leftItem = compileFromItem(
        node.left.node,
        context,
        outerScopes,
        "l",
      );
      const rightItem = compileFromItem(
        node.right.node,
        context,
        outerScopes,
        "r",
      );
      const scopes = extendScopes(outerScopes, [
        [node.left.scope, leftItem.scopeBinding],
        [node.right.scope, rightItem.scopeBinding],
      ]);
      const from = concat(
        leftItem.from,
        text(node.joinType === "left" ? " LEFT JOIN " : " INNER JOIN "),
        rightItem.from,
        text(" ON "),
        compileD1Expression(node.condition, scopes, context),
      );
      return {
        kind: "select",
        block: {
          distinct: false,
          hasAggregates: false,
          projections: [...leftItem.projections, ...rightItem.projections],
          from,
          where: [],
          groupBy: [],
          orderBy: [],
        },
      };
    }
    case "semi-join":
    case "anti-join": {
      const leftChild = compileNodeResult(node.left.node, context, outerScopes);
      let leftBlock: SelectBlock;
      let leftScopeBinding: ScopeBinding;
      if (leftChild.kind === "select" && isBaseFusible(leftChild.block)) {
        const leftDirectColumns = directColumnsOf(leftChild.block.projections);
        if (
          allReferencedColumnsDirect(
            [node.condition],
            node.left.scope,
            leftDirectColumns,
          )
        ) {
          leftBlock = leftChild.block;
          leftScopeBinding = { alias: "", directColumns: leftDirectColumns };
        } else {
          const leftItem = wrapCompiledAsFromItem(
            leftChild,
            node.left.fields.length,
            context,
            "l",
          );
          leftBlock = selectBlockFromFromItem(leftItem);
          leftScopeBinding = leftItem.scopeBinding;
        }
      } else {
        const leftItem = wrapCompiledAsFromItem(
          leftChild,
          node.left.fields.length,
          context,
          "l",
        );
        leftBlock = selectBlockFromFromItem(leftItem);
        leftScopeBinding = leftItem.scopeBinding;
      }

      let rightFrom: SqlFragment;
      let rightWhere: readonly SqlFragment[] = [];
      let rightScopeBinding: ScopeBinding;
      if (isDirectFromNode(node.right.node, context)) {
        const rightItem = compileFromItem(
          node.right.node,
          context,
          outerScopes,
          "r",
        );
        rightFrom = rightItem.from;
        rightScopeBinding = rightItem.scopeBinding;
      } else {
        const rightChild = compileNodeResult(
          node.right.node,
          context,
          outerScopes,
        );
        if (
          rightChild.kind === "select" &&
          isBaseFusible(rightChild.block) &&
          allProjectionsDirect(rightChild.block.projections)
        ) {
          const rightDirectColumns = directColumnsOf(
            rightChild.block.projections,
          );
          if (
            allReferencedColumnsDirect(
              [node.condition],
              node.right.scope,
              rightDirectColumns,
            )
          ) {
            rightFrom = rightChild.block.from;
            rightWhere = rightChild.block.where;
            rightScopeBinding = {
              alias: "",
              directColumns: rightDirectColumns,
            };
          } else {
            const rightItem = wrapCompiledAsFromItem(
              rightChild,
              node.right.fields.length,
              context,
              "r",
            );
            rightFrom = rightItem.from;
            rightScopeBinding = rightItem.scopeBinding;
          }
        } else {
          const rightItem = wrapCompiledAsFromItem(
            rightChild,
            node.right.fields.length,
            context,
            "r",
          );
          rightFrom = rightItem.from;
          rightScopeBinding = rightItem.scopeBinding;
        }
      }

      const scopes = extendScopes(outerScopes, [
        [node.left.scope, leftScopeBinding],
        [node.right.scope, rightScopeBinding],
      ]);
      const condition = compileD1Expression(node.condition, scopes, context);
      const existsPredicate = concat(
        text(
          node.kind === "semi-join"
            ? "EXISTS (SELECT 1 FROM "
            : "NOT EXISTS (SELECT 1 FROM ",
        ),
        rightFrom,
        text(" WHERE "),
        combinePredicates([...rightWhere, condition]),
        text(")"),
      );
      return {
        kind: "select",
        block: {
          ...leftBlock,
          where: [...leftBlock.where, existsPredicate],
        },
      };
    }
    case "aggregate": {
      const child = compileNodeResult(node.input.node, context, outerScopes);
      const aggregateExpressions = [
        ...node.groups.map((group) => group.expression),
        ...node.aggregates.map((agg) => agg.expression),
      ];
      if (
        child.kind === "select" &&
        isBaseFusible(child.block) &&
        allProjectionsDirect(child.block.projections)
      ) {
        const directColumns = directColumnsOf(child.block.projections);
        if (
          allReferencedColumnsDirect(
            aggregateExpressions,
            node.input.scope,
            directColumns,
          )
        ) {
          const scopes = extendScopes(outerScopes, [
            [node.input.scope, { alias: "", directColumns }],
          ]);
          const projections: ProjectedColumn[] = [
            ...node.groups,
            ...node.aggregates,
          ].map((projection) => ({
            expr: compileD1Expression(projection.expression, scopes, context),
          }));
          const groupBy = node.groups.map((group) =>
            compileD1Expression(group.expression, scopes, context),
          );
          return {
            kind: "select",
            block: {
              ...child.block,
              hasAggregates: true,
              projections,
              groupBy,
            },
          };
        }
      }
      const fromItem = wrapCompiledAsFromItem(
        child,
        node.input.fields.length,
        context,
        "q",
      );
      const scopes = extendScopes(outerScopes, [
        [node.input.scope, fromItem.scopeBinding],
      ]);
      const projections: ProjectedColumn[] = [
        ...node.groups,
        ...node.aggregates,
      ].map((projection) => ({
        expr: compileD1Expression(projection.expression, scopes, context),
      }));
      const groupBy = node.groups.map((group) =>
        compileD1Expression(group.expression, scopes, context),
      );
      return {
        kind: "select",
        block: {
          ...selectBlockFromFromItem(fromItem),
          hasAggregates: true,
          projections,
          groupBy,
        },
      };
    }
    case "distinct": {
      const child = compileNodeResult(node.input.node, context, outerScopes);
      if (
        child.kind === "select" &&
        !child.block.hasAggregates &&
        child.block.groupBy.length === 0 &&
        child.block.orderBy.length === 0 &&
        child.block.limit === undefined
      ) {
        return {
          kind: "select",
          block: {
            ...child.block,
            distinct: true,
          },
        };
      }
      const fromItem = wrapCompiledAsFromItem(
        child,
        node.input.fields.length,
        context,
        "q",
      );
      return {
        kind: "select",
        block: {
          ...selectBlockFromFromItem(fromItem),
          distinct: true,
        },
      };
    }
    case "sort": {
      const child = compileNodeResult(node.input.node, context, outerScopes);
      const hasAggregates = node.keys.some((key) =>
        expressionContainsAggregate(key.expression),
      );
      if (child.kind === "select" && isBaseFusible(child.block)) {
        const directColumns = directColumnsOf(child.block.projections);
        if (
          allReferencedColumnsDirect(
            node.keys.map((key) => key.expression),
            node.input.scope,
            directColumns,
          )
        ) {
          const scopes = extendScopes(outerScopes, [
            [node.input.scope, { alias: "", directColumns }],
          ]);
          const orderBy = node.keys.map((key) =>
            concat(
              compileD1Expression(key.expression, scopes, context),
              text(` ${key.direction}`),
            ),
          );
          return {
            kind: "select",
            block: {
              ...child.block,
              hasAggregates,
              orderBy,
            },
          };
        }
      }
      const fromItem = wrapCompiledAsFromItem(
        child,
        node.input.fields.length,
        context,
        "q",
      );
      const scopes = extendScopes(outerScopes, [
        [node.input.scope, fromItem.scopeBinding],
      ]);
      const orderBy = node.keys.map((key) =>
        concat(
          compileD1Expression(key.expression, scopes, context),
          text(` ${key.direction}`),
        ),
      );
      return {
        kind: "select",
        block: {
          ...selectBlockFromFromItem(fromItem),
          hasAggregates,
          orderBy,
        },
      };
    }
    case "limit": {
      const child = compileNodeResult(node.input.node, context, outerScopes);
      const limitExpr = compileD1Expression(node.count, outerScopes, context);
      const offsetExpr = node.offset
        ? compileD1Expression(node.offset, outerScopes, context)
        : undefined;
      if (child.kind === "select" && child.block.limit === undefined) {
        return {
          kind: "select",
          block: {
            ...child.block,
            limit: limitExpr,
            ...(offsetExpr === undefined ? {} : { offset: offsetExpr }),
          },
        };
      }
      const fromItem = wrapCompiledAsFromItem(
        child,
        node.input.fields.length,
        context,
        "q",
      );
      return {
        kind: "select",
        block: {
          ...selectBlockFromFromItem(fromItem),
          limit: limitExpr,
          ...(offsetExpr === undefined ? {} : { offset: offsetExpr }),
        },
      };
    }
    case "union": {
      const compileBranch = (
        branchNode: LogicalQueryNode,
        prefix: "l" | "r",
      ): SqlFragment => {
        const compiled = compileNodeResult(branchNode, context, outerScopes);
        if (
          compiled.kind === "select" &&
          compiled.block.orderBy.length === 0 &&
          compiled.block.limit === undefined
        ) {
          return renderSelectBlock(compiled.block);
        }
        const alias = nextAlias(context, prefix);
        return concat(
          text("SELECT "),
          join(outputList(node.fields.length, alias)),
          text(" FROM "),
          parenthesize(renderCompiledNode(compiled)),
          text(" AS "),
          identifier(alias),
        );
      };
      const leftBranch = compileBranch(node.left.node, "l");
      const rightBranch = compileBranch(node.right.node, "r");
      return {
        kind: "sql",
        fragment: concat(
          leftBranch,
          text(node.all ? " UNION ALL " : " UNION "),
          rightBranch,
        ),
      };
    }
  }
}

function compileNode(
  node: LogicalQueryNode,
  context: RenderContext,
  outerScopes: ReadonlyMap<RelationScope, ScopeBinding>,
): SqlFragment {
  return renderCompiledNode(compileNodeResult(node, context, outerScopes));
}

function compileNodeUnfused(
  node: LogicalQueryNode,
  context: RenderContext,
  outerScopes: ReadonlyMap<RelationScope, ScopeBinding>,
): SqlFragment {
  const sharedName = context.sharedRelations.get(node);
  if (sharedName && context.bypassSharedNode !== node) {
    const alias = nextAlias(context, "q");
    return concat(
      text("SELECT "),
      join(outputList(node.fields.length, alias)),
      text(" FROM "),
      identifier(sharedName),
      text(" AS "),
      identifier(alias),
    );
  }
  switch (node.kind) {
    case "scan": {
      const alias = nextAlias(context, "t");
      const columns = Object.values(node.table.columns);
      const selections = columns.map((item, index) =>
        concat(
          identifier(alias),
          text("."),
          identifier(item.sqlName),
          text(` AS "_c${index}"`),
        ),
      );
      return concat(
        text("SELECT "),
        join(selections),
        text(" FROM "),
        identifier(node.table.name),
        text(" AS "),
        identifier(alias),
      );
    }
    case "filter": {
      const source = compileNode(node.input.node, context, outerScopes);
      const alias = nextAlias(context, "q");
      const scopes = extendScopes(outerScopes, [[node.input.scope, { alias }]]);
      return concat(
        text("SELECT "),
        join(outputList(node.fields.length, alias)),
        text(" FROM "),
        parenthesize(source),
        text(" AS "),
        identifier(alias),
        text(" WHERE "),
        compileD1Expression(node.predicate, scopes, context),
      );
    }
    case "project": {
      const directScanProjection = context.directScanProjections.get(node);
      if (directScanProjection) {
        const alias = nextAlias(context, "t");
        const selections = directScanProjection.sqlColumnNames.map(
          (sqlColumnName, index) =>
            concat(
              identifier(alias),
              text("."),
              identifier(sqlColumnName),
              text(` AS "_c${index}"`),
            ),
        );
        return concat(
          text("SELECT "),
          join(selections),
          text(" FROM "),
          identifier(directScanProjection.scan.table.name),
          text(" AS "),
          identifier(alias),
        );
      }
      const source = compileNode(node.input.node, context, outerScopes);
      const alias = nextAlias(context, "q");
      const scopes = extendScopes(outerScopes, [[node.input.scope, { alias }]]);
      const selections = node.projections.map((projection, index) =>
        concat(
          compileD1Expression(projection.expression, scopes, context),
          text(` AS "_c${index}"`),
        ),
      );
      return concat(
        text("SELECT "),
        join(selections),
        text(" FROM "),
        parenthesize(source),
        text(" AS "),
        identifier(alias),
      );
    }
    case "join": {
      const leftSql = compileNode(node.left.node, context, outerScopes);
      const rightSql = compileNode(node.right.node, context, outerScopes);
      const leftAlias = nextAlias(context, "l");
      const rightAlias = nextAlias(context, "r");
      const scopes = extendScopes(outerScopes, [
        [node.left.scope, { alias: leftAlias }],
        [node.right.scope, { alias: rightAlias }],
      ]);
      const selections = [
        ...outputList(node.left.fields.length, leftAlias),
        ...outputList(
          node.right.fields.length,
          rightAlias,
          node.left.fields.length,
        ),
      ];
      return concat(
        text("SELECT "),
        join(selections),
        text(" FROM "),
        parenthesize(leftSql),
        text(" AS "),
        identifier(leftAlias),
        text(node.joinType === "left" ? " LEFT JOIN " : " INNER JOIN "),
        parenthesize(rightSql),
        text(" AS "),
        identifier(rightAlias),
        text(" ON "),
        compileD1Expression(node.condition, scopes, context),
      );
    }
    case "semi-join":
    case "anti-join": {
      const leftSql = compileNode(node.left.node, context, outerScopes);
      const rightSql = compileNode(node.right.node, context, outerScopes);
      const leftAlias = nextAlias(context, "l");
      const rightAlias = nextAlias(context, "r");
      const scopes = extendScopes(outerScopes, [
        [node.left.scope, { alias: leftAlias }],
        [node.right.scope, { alias: rightAlias }],
      ]);
      return concat(
        text("SELECT "),
        join(outputList(node.fields.length, leftAlias)),
        text(" FROM "),
        parenthesize(leftSql),
        text(" AS "),
        identifier(leftAlias),
        text(
          node.kind === "semi-join"
            ? " WHERE EXISTS (SELECT 1 FROM "
            : " WHERE NOT EXISTS (SELECT 1 FROM ",
        ),
        parenthesize(rightSql),
        text(" AS "),
        identifier(rightAlias),
        text(" WHERE "),
        compileD1Expression(node.condition, scopes, context),
        text(")"),
      );
    }
    case "aggregate": {
      const source = compileNode(node.input.node, context, outerScopes);
      const alias = nextAlias(context, "q");
      const scopes = extendScopes(outerScopes, [[node.input.scope, { alias }]]);
      const projected = [...node.groups, ...node.aggregates].map(
        (projection, index) =>
          concat(
            compileD1Expression(projection.expression, scopes, context),
            text(` AS "_c${index}"`),
          ),
      );
      return concat(
        text("SELECT "),
        join(projected),
        text(" FROM "),
        parenthesize(source),
        text(" AS "),
        identifier(alias),
        ...(node.groups.length === 0
          ? []
          : [
              text(" GROUP BY "),
              join(
                node.groups.map((group) =>
                  compileD1Expression(group.expression, scopes, context),
                ),
              ),
            ]),
      );
    }
    case "distinct": {
      const source = compileNode(node.input.node, context, outerScopes);
      const alias = nextAlias(context, "q");
      return concat(
        text("SELECT DISTINCT "),
        join(outputList(node.fields.length, alias)),
        text(" FROM "),
        parenthesize(source),
        text(" AS "),
        identifier(alias),
      );
    }
    case "sort": {
      const source = compileNode(node.input.node, context, outerScopes);
      const alias = nextAlias(context, "q");
      const scopes = extendScopes(outerScopes, [[node.input.scope, { alias }]]);
      return concat(
        text("SELECT "),
        join(outputList(node.fields.length, alias)),
        text(" FROM "),
        parenthesize(source),
        text(" AS "),
        identifier(alias),
        text(" ORDER BY "),
        join(
          node.keys.map((key) =>
            concat(
              compileD1Expression(key.expression, scopes, context),
              text(` ${key.direction}`),
            ),
          ),
        ),
      );
    }
    case "limit": {
      const source = compileNode(node.input.node, context, outerScopes);
      const alias = nextAlias(context, "q");
      return concat(
        text("SELECT "),
        join(outputList(node.fields.length, alias)),
        text(" FROM "),
        parenthesize(source),
        text(" AS "),
        identifier(alias),
        text(" LIMIT "),
        compileD1Expression(node.count, outerScopes, context),
        ...(node.offset
          ? [
              text(" OFFSET "),
              compileD1Expression(node.offset, outerScopes, context),
            ]
          : []),
      );
    }
    case "union": {
      const leftSql = compileNode(node.left.node, context, outerScopes);
      const rightSql = compileNode(node.right.node, context, outerScopes);
      const leftAlias = nextAlias(context, "l");
      const rightAlias = nextAlias(context, "r");
      return concat(
        text("SELECT "),
        join(outputList(node.fields.length, leftAlias)),
        text(" FROM "),
        parenthesize(leftSql),
        text(" AS "),
        identifier(leftAlias),
        text(node.all ? " UNION ALL " : " UNION "),
        text("SELECT "),
        join(outputList(node.fields.length, rightAlias)),
        text(" FROM "),
        parenthesize(rightSql),
        text(" AS "),
        identifier(rightAlias),
      );
    }
  }
}

function compileQuerySource(
  source: QuerySource,
  context: RenderContext,
  outerScopes: ReadonlyMap<RelationScope, ScopeBinding>,
): SqlFragment {
  if (context.fuseDerivedTables) {
    const compiled = compileNodeResult(source.node, context, outerScopes);
    if (compiled.kind === "select") {
      return renderSelectBlock(
        compiled.block,
        source.fields.map((field) => field.name),
      );
    }
    const alias = nextAlias(context, "q");
    const projections = source.fields.map((field, index) =>
      concat(column(index, alias), text(" AS "), identifier(field.name)),
    );
    return concat(
      text("SELECT "),
      join(projections),
      text(" FROM "),
      parenthesize(compiled.fragment),
      text(" AS "),
      identifier(alias),
    );
  }
  const inner = compileNode(source.node, context, outerScopes);
  const alias = nextAlias(context, "q");
  const projections = source.fields.map((field, index) =>
    concat(column(index, alias), text(" AS "), identifier(field.name)),
  );
  return concat(
    text("SELECT "),
    join(projections),
    text(" FROM "),
    parenthesize(inner),
    text(" AS "),
    identifier(alias),
  );
}

function renderContext(
  sharedRelations: ReadonlyMap<LogicalQueryNode, string>,
  membershipStrategies?: RenderContext["membershipStrategies"],
  membershipUsage?: RenderContext["membershipUsage"],
  directScanProjections: RenderContext["directScanProjections"] = new Map(),
  fuseDerivedTables = false,
): RenderContext {
  return {
    scanAlias: 0,
    queryAlias: 0,
    leftAlias: 0,
    rightAlias: 0,
    fuseDerivedTables,
    sharedRelations,
    directScanProjections,
    ...(membershipStrategies ? { membershipStrategies } : {}),
    ...(membershipUsage ? { membershipUsage } : {}),
  };
}

export interface D1CompileOptions {
  readonly tag?: string;
}

export function compileD1Query<
  Row extends object,
  Columns extends Readonly<Record<string, AnyExpression>>,
>(
  relation: Relation<Row, Columns>,
  options?: D1CompileOptions,
): CompiledQuery<Row>;
export function compileD1Query<Row extends object>(
  plan: PhysicalQueryPlan<Row>,
  options?: D1CompileOptions,
): CompiledQuery<Row>;
export function compileD1Query(
  plan:
    | Relation<object, Readonly<Record<string, AnyExpression>>>
    | PhysicalQueryPlan<object>,
  options: D1CompileOptions = {},
): CompiledQuery<object> {
  return compileD1QueryInternal(plan, options, true);
}

/** Internal, budget-checked expansion path for compiler differential tests. */
export function compileD1QueryUnoptimizedForTest(
  plan:
    | Relation<object, Readonly<Record<string, AnyExpression>>>
    | PhysicalQueryPlan<object>,
  options: D1CompileOptions = {},
): CompiledQuery<object> {
  return compileD1QueryInternal(plan, options, false);
}

function compileD1QueryInternal(
  plan:
    | Relation<object, Readonly<Record<string, AnyExpression>>>
    | PhysicalQueryPlan<object>,
  options: D1CompileOptions,
  includeSharedRelations: boolean,
): CompiledQuery<object> {
  const physical: PhysicalQueryPlan<object> =
    "kind" in plan && plan.kind === "physical-query"
      ? plan
      : lowerLogicalPlan(plan);
  validatePhysicalQueryPlan(physical);
  const { physical: canonicalPhysical, nativeQuery } =
    optimizeForFinalShape(physical);
  if (
    physical.membershipOptimization !== undefined &&
    !hasSamePhysicalMembershipOptimization(
      physical.membershipOptimization,
      canonicalPhysical.membershipOptimization!,
    )
  )
    throw new DatabaseCompilerError(
      "invalid_plan",
      "Physical query membership strategy does not match its measured budget",
    );

  if (includeSharedRelations) {
    const membershipOptimization = canonicalPhysical.membershipOptimization!;
    const hasJsonStrategy = membershipOptimization.strategies.some(
      (strategy) => strategy.strategy === "json-text",
    );
    if (!hasJsonStrategy) return compileAndBudget(nativeQuery, options);
    return renderAndBudget(
      canonicalPhysical,
      options,
      true,
      membershipOptimization.strategies,
      membershipOptimization.selectedBindingCount,
    );
  }

  return renderAndBudget(physical, options, false);
}

function optimizeForFinalShape(physical: PhysicalQueryPlan<object>): {
  readonly physical: PhysicalQueryPlan<object>;
  readonly nativeQuery: SqlFragment;
} {
  const source: QuerySource = {
    node: physical.root,
    scope: physical.scope,
    fields: physical.fields,
  };
  const sharedRelations = physical.sharedRelations;
  const sharedNames = new Map(
    sharedRelations.map(({ node, name }) => [node, name] as const),
  );
  const directScanProjections = new Map(
    physical.directScanProjections.map(
      (choice) => [choice.project, choice] as const,
    ),
  );
  const membershipUsage = new Map<AnyInListExpression, number>();
  const context = renderContext(
    sharedNames,
    undefined,
    membershipUsage,
    directScanProjections,
    true,
  );
  const definitions = sharedRelations.map((shared) => {
    context.bypassSharedNode = shared.node;
    const body = compileNode(shared.node, context, new Map());
    context.bypassSharedNode = undefined;
    return concat(identifier(shared.name), text(" AS ("), body, text(")"));
  });
  const main = compileQuerySource(source, context, new Map());
  const query =
    definitions.length === 0
      ? main
      : concat(text("WITH "), join(definitions, text(", ")), text(" "), main);
  return {
    physical: optimizePhysicalMembershipBudget(
      physical,
      {
        nativeBindingCount: query.bindings.length,
        usage: [...membershipUsage].map(
          ([expression, occurrences]) =>
            ({
              expression,
              occurrences,
            }) satisfies PhysicalMembershipUsage,
        ),
      },
      D1_MAX_BOUND_PARAMETERS,
    ),
    nativeQuery: query,
  };
}

function renderAndBudget(
  physical: PhysicalQueryPlan<object>,
  options: D1CompileOptions,
  includeSharedRelations: boolean,
  strategies?: NonNullable<
    PhysicalQueryPlan<object>["membershipOptimization"]
  >["strategies"],
  expectedBindingCount?: number,
): CompiledQuery<object> {
  const source: QuerySource = {
    node: physical.root,
    scope: physical.scope,
    fields: physical.fields,
  };
  const sharedRelations = includeSharedRelations
    ? physical.sharedRelations
    : [];
  const sharedNames = new Map(
    sharedRelations.map(({ node, name }) => [node, name] as const),
  );
  const directScanProjections = new Map(
    physical.directScanProjections.map(
      (choice) => [choice.project, choice] as const,
    ),
  );
  const membershipStrategies = strategies
    ? new Map(
        strategies.map(
          (item) =>
            [
              item.expression,
              {
                strategy: item.strategy,
                ...(item.jsonText === undefined
                  ? {}
                  : { jsonText: item.jsonText }),
              },
            ] as const,
        ),
      )
    : undefined;
  const context = includeSharedRelations
    ? renderContext(
        sharedNames,
        membershipStrategies,
        undefined,
        directScanProjections,
        true,
      )
    : renderContext(
        sharedNames,
        membershipStrategies,
        undefined,
        new Map(),
        false,
      );
  const definitions = sharedRelations.map((shared) => {
    context.bypassSharedNode = shared.node;
    const body = compileNode(shared.node, context, new Map());
    context.bypassSharedNode = undefined;
    return concat(identifier(shared.name), text(" AS ("), body, text(")"));
  });
  const main = compileQuerySource(source, context, new Map());
  const query =
    definitions.length === 0
      ? main
      : concat(text("WITH "), join(definitions, text(", ")), text(" "), main);
  return compileAndBudget(query, options, expectedBindingCount);
}

function compileAndBudget(
  query: SqlFragment,
  options: D1CompileOptions,
  expectedBindingCount?: number,
): CompiledQuery<object> {
  if (
    expectedBindingCount !== undefined &&
    query.bindings.length !== expectedBindingCount
  )
    throw new DatabaseCompilerError(
      "invalid_plan",
      "Physical membership strategy binding cost does not match its SQL",
    );
  const statement: DatabaseStatement = {
    sql: query.text,
    bindings: query.bindings,
    ...(options.tag === undefined ? {} : { tag: options.tag }),
  };
  assertD1StatementBudget(statement);
  return { ...statement, kind: "query" };
}
