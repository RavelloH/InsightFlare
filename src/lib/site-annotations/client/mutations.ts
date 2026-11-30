import { useMutation, useQueryClient } from "@tanstack/react-query";

import {
  type CreateAnnotation,
  type UpdateAnnotation,
  createAnnotation,
  deleteAnnotation,
  updateAnnotation,
} from "@/lib/site-annotations/client/api";
import { invalidateSiteAnnotations } from "@/lib/site-annotations/client/query";

export function useSiteAnnotationMutations(userId: string, siteId: string) {
  const client = useQueryClient();
  const onSuccess = () => invalidateSiteAnnotations(client, userId, siteId);
  const requireAccess = () => {
    if (!userId || !siteId || siteId.startsWith("public:"))
      throw new Error("Private site required");
  };
  const create = useMutation({
    mutationFn: (input: CreateAnnotation) => {
      requireAccess();
      return createAnnotation(siteId, input);
    },
    onSuccess,
  });
  const update = useMutation({
    mutationFn: ({ id, input }: { id: string; input: UpdateAnnotation }) => {
      requireAccess();
      return updateAnnotation(siteId, id, input);
    },
    onSuccess,
  });
  const remove = useMutation({
    mutationFn: (id: string) => {
      requireAccess();
      return deleteAnnotation(siteId, id);
    },
    onSuccess,
  });
  return { create, update, remove };
}
