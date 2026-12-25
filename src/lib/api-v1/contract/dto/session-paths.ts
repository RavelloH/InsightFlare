import { z } from "zod";

import { SiteAnalyticsQueryBaseDtoSchema } from "./analytics";
import {
  checkSessionPathInput,
  sessionPathShape,
} from "./session-path-options";

export const SiteSessionPathsQueryDtoSchema =
  SiteAnalyticsQueryBaseDtoSchema.extend({
    ...sessionPathShape,
    limit: z.number().int().min(1).max(200).default(20),
  })
    .strict()
    .superRefine(checkSessionPathInput);
