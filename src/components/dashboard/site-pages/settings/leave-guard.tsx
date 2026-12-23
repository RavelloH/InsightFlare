import { useEffect, useRef } from "react";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@insightflare/ui/alert-dialog";
import { RiErrorWarningLine } from "@remixicon/react";
import { useBlocker } from "@tanstack/react-router";

import type { AppMessages } from "@/lib/i18n/messages";
import { holdPageTransition } from "@/lib/page-transition";

/** Asks before unsaved settings are lost to another page, a reload or a close. */
export function useLeaveGuard(dirty: boolean) {
  const allowedPath = useRef<string | null>(null);
  const blocker = useBlocker({
    shouldBlockFn: ({ current, next }) =>
      dirty &&
      current.pathname !== next.pathname &&
      next.pathname !== allowedPath.current,
    enableBeforeUnload: dirty,
    withResolver: true,
  });
  // The exit animation would hide the page behind the question.
  useEffect(() => (dirty ? holdPageTransition() : undefined), [dirty]);
  return {
    blocker,
    /** A completed rename, transfer or deletion leaves without asking. */
    allowLeavingTo: (path: string) => {
      allowedPath.current = path;
    },
  };
}

export function LeaveDialog({
  blocker,
  copy,
}: {
  blocker: ReturnType<typeof useLeaveGuard>["blocker"];
  copy: AppMessages["siteSettings"]["unsaved"];
}) {
  return (
    <AlertDialog
      open={blocker.status === "blocked"}
      onOpenChange={(open) => {
        if (!open) blocker.reset?.();
      }}
    >
      <AlertDialogContent size="sm">
        <AlertDialogHeader>
          <AlertDialogTitle icon={RiErrorWarningLine}>
            {copy.leaveTitle}
          </AlertDialogTitle>
          <AlertDialogDescription>
            {copy.leaveDescription}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>{copy.stay}</AlertDialogCancel>
          <AlertDialogAction
            variant="destructive"
            onClick={(event) => {
              event.preventDefault();
              blocker.proceed?.();
            }}
          >
            {copy.leave}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
