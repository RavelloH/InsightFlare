import { z } from "zod";

import {
  DEFAULT_SESSION_PATH_STEPS,
  parseSessionPathAnchor,
  SESSION_PATH_DIRECTIONS,
  SESSION_PATH_DIRECTORIES,
  SESSION_PATH_EXCLUDE_LIMIT,
  SESSION_PATH_NODES,
  SESSION_PATH_STEPS,
} from "@/lib/session-paths/report";
import { sessionPathContext } from "@/lib/session-paths/results";

import { publicRule } from "./public-rule";

const node = z
  .string()
  .max(4096)
  .refine(
    (value) => Boolean(parseSessionPathAnchor(value)),
    publicRule("Expected page:/path or event:custom:name"),
  );
export const sessionPathShape = {
  nodes: z.enum(SESSION_PATH_NODES).default("pages"),
  direction: z.enum(SESSION_PATH_DIRECTIONS).default("forward"),
  start: node.optional(),
  end: node.optional(),
  missed: z.boolean().default(false),
  steps: z.literal([...SESSION_PATH_STEPS]).default(DEFAULT_SESSION_PATH_STEPS),
  mergeIds: z.boolean().default(true),
  directories: z.literal([...SESSION_PATH_DIRECTORIES]).default(0),
  exclude: z.array(node).max(SESSION_PATH_EXCLUDE_LIMIT).default([]),
  through: z
    .array(
      z.strictObject({
        step: z
          .number()
          .int()
          .min(1)
          .max(Math.max(...SESSION_PATH_STEPS)),
        node: node.nullable(),
      }),
    )
    .max(Math.max(...SESSION_PATH_STEPS))
    .default([]),
};

/** What depends on more than one of the parameters. */
export function checkSessionPathInput(
  input: {
    readonly end?: string;
    readonly missed: boolean;
    readonly steps: number;
    readonly through: readonly {
      readonly step: number;
      readonly node: string | null;
    }[];
  },
  context: z.core.$RefinementCtx,
) {
  const issue = (path: (string | number)[], message: string) =>
    context.addIssue({ code: "custom", path, ...publicRule(message) });
  if (input.missed && input.end === undefined)
    issue(["missed"], "missed needs an end that sessions can miss");
  const used = new Set<number>();
  input.through.forEach(({ step, node }, index) => {
    if (step > input.steps)
      issue(["through", index, "step"], "The step is beyond steps");
    if (used.has(step))
      issue(["through", index, "step"], "Use each step only once");
    if (step === 1 && node === null)
      issue(["through", index, "node"], "Every path has a first step");
    used.add(step);
  });
}

/** The sessions behind the report with these options: all with a path, those
 * at one place, or those with exactly one of the paths. */
export const SessionPathSearchDtoSchema = z
  .strictObject({
    ...sessionPathShape,
    at: z
      .strictObject({ step: z.number().int(), node: node.nullable() })
      .optional(),
    path: z
      .strictObject({
        steps: z.array(node).max(Math.max(...SESSION_PATH_STEPS)),
        more: z.boolean().default(false),
      })
      .optional(),
  })
  .superRefine((input, context) => {
    checkSessionPathInput(input, context);
    const issue = (path: string, message: string) =>
      context.addIssue({
        code: "custom",
        path: [path],
        ...publicRule(message),
      });
    if (input.at && input.path) issue("path", "Use either at or path");
    else if (!sessionPathContext(input))
      issue(
        input.at ? "at" : "path",
        input.at
          ? "Expected a step within steps, and a node after the first one"
          : "Expected a path as in the report; more needs as many as steps",
      );
  });
