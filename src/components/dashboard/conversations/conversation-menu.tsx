import { useId, useState } from "react";
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@insightflare/ui/alert-dialog";
import { Button } from "@insightflare/ui/button";
import { Clickable } from "@insightflare/ui/clickable";
import { Input } from "@insightflare/ui/input";
import { Label } from "@insightflare/ui/label";
import {
  ResponsiveDialog,
  ResponsiveDialogBody,
  ResponsiveDialogContent,
  ResponsiveDialogFooter,
  ResponsiveDialogHeader,
  ResponsiveDialogTitle,
} from "@insightflare/ui/responsive-dialog";
import {
  ResponsiveDropdownMenu,
  ResponsiveDropdownMenuContent,
  ResponsiveDropdownMenuItem,
  ResponsiveDropdownMenuTrigger,
} from "@insightflare/ui/responsive-dropdown-menu";
import { Spinner } from "@insightflare/ui/spinner";
import { RiDeleteBinLine, RiMoreLine, RiPencilLine } from "@remixicon/react";
import { toast } from "sonner";

import { useConversations } from "@/components/dashboard/conversations/conversations-provider";
import {
  type ConversationSummary,
  MAX_CONVERSATION_TITLE,
} from "@/lib/ai/conversations";
import { formatI18nTemplate } from "@/lib/i18n/template";
import { useRouter } from "@/lib/router";

/** Deletes one conversation, or all of them without one. */
export function DeleteConversationDialog({
  conversation,
  open,
  onOpenChange,
}: {
  conversation?: ConversationSummary;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const { messages, backend, cache, panel, setPanel, opened, hrefOf } =
    useConversations();
  const copy = messages.conversations;
  const router = useRouter();
  const [pending, setPending] = useState(false);
  const remove = async () => {
    const id = conversation?.id ?? null;
    setPending(true);
    try {
      await backend.remove(id);
      cache.apply({ type: "deleted", conversationId: id });
      onOpenChange(false);
      const gone = (other: string | null | undefined) =>
        Boolean(other) && (id === null || other === id);
      if (gone(opened)) router.replace(hrefOf(null), { scroll: false });
      if (panel && gone(panel.id)) setPanel({ ...panel, id: null });
    } catch {
      toast.error(copy.failed);
    } finally {
      setPending(false);
    }
  };
  return (
    <AlertDialog open={open} onOpenChange={onOpenChange}>
      <AlertDialogContent size="sm">
        <AlertDialogHeader>
          <AlertDialogTitle icon={RiDeleteBinLine}>
            {conversation ? copy.delete : copy.deleteAll}
          </AlertDialogTitle>
          <AlertDialogDescription className="break-words">
            {conversation
              ? formatI18nTemplate(copy.deleteConfirm, {
                  title: conversation.title,
                })
              : copy.deleteAllConfirm}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel disabled={pending}>
            {copy.cancel}
          </AlertDialogCancel>
          <Button
            type="button"
            variant="destructive"
            disabled={pending}
            onClick={() => void remove()}
          >
            {pending ? <Spinner /> : null}
            {copy.delete}
          </Button>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

function RenameDialog({
  conversation,
  open,
  onOpenChange,
}: {
  conversation: ConversationSummary;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const { messages, act } = useConversations();
  const copy = messages.conversations;
  const id = useId();
  const [title, setTitle] = useState(conversation.title);
  const [pending, setPending] = useState(false);
  const save = async () => {
    if (pending || !title.trim()) return;
    setPending(true);
    try {
      const result = await act(conversation.id, {
        action: "rename",
        title: title.trim(),
      });
      if (result.ok) onOpenChange(false);
      else toast.error(copy.gone);
    } catch {
      toast.error(copy.failed);
    } finally {
      setPending(false);
    }
  };
  return (
    <ResponsiveDialog open={open} onOpenChange={onOpenChange}>
      <ResponsiveDialogContent
        desktopClassName="max-w-sm"
        aria-describedby={undefined}
      >
        <ResponsiveDialogHeader>
          <ResponsiveDialogTitle icon={RiPencilLine}>
            {copy.rename}
          </ResponsiveDialogTitle>
        </ResponsiveDialogHeader>
        <form
          onSubmit={(event) => {
            event.preventDefault();
            void save();
          }}
        >
          <ResponsiveDialogBody className="space-y-2">
            <Label htmlFor={id}>{copy.name}</Label>
            <Input
              id={id}
              autoFocus
              value={title}
              maxLength={MAX_CONVERSATION_TITLE}
              onChange={(event) => setTitle(event.target.value)}
            />
          </ResponsiveDialogBody>
          <ResponsiveDialogFooter className="mt-4">
            <Button
              type="button"
              variant="outline"
              disabled={pending}
              onClick={() => onOpenChange(false)}
            >
              {copy.cancel}
            </Button>
            <Button type="submit" disabled={pending || !title.trim()}>
              {pending ? <Spinner /> : null}
              {copy.save}
            </Button>
          </ResponsiveDialogFooter>
        </form>
      </ResponsiveDialogContent>
    </ResponsiveDialog>
  );
}

export function ConversationMenu({
  conversation,
}: {
  conversation: ConversationSummary;
}) {
  const { messages } = useConversations();
  const copy = messages.conversations;
  const [open, setOpen] = useState<"rename" | "delete" | null>(null);
  const [renames, setRenames] = useState(0);
  return (
    <>
      <ResponsiveDropdownMenu>
        <ResponsiveDropdownMenuTrigger asChild>
          <Clickable
            className="size-7 shrink-0 text-muted-foreground hover:text-foreground"
            aria-label={`${messages.common.management}: ${conversation.title}`}
          >
            <RiMoreLine className="size-4" />
          </Clickable>
        </ResponsiveDropdownMenuTrigger>
        <ResponsiveDropdownMenuContent align="end" title={conversation.title}>
          <ResponsiveDropdownMenuItem
            onSelect={() => {
              setRenames((count) => count + 1);
              setOpen("rename");
            }}
          >
            <RiPencilLine />
            {copy.rename}
          </ResponsiveDropdownMenuItem>
          <ResponsiveDropdownMenuItem
            variant="destructive"
            onSelect={() => setOpen("delete")}
          >
            <RiDeleteBinLine />
            {copy.delete}
          </ResponsiveDropdownMenuItem>
        </ResponsiveDropdownMenuContent>
      </ResponsiveDropdownMenu>
      <RenameDialog
        key={renames}
        conversation={conversation}
        open={open === "rename"}
        onOpenChange={(next) => setOpen(next ? "rename" : null)}
      />
      <DeleteConversationDialog
        conversation={conversation}
        open={open === "delete"}
        onOpenChange={(next) => setOpen(next ? "delete" : null)}
      />
    </>
  );
}
