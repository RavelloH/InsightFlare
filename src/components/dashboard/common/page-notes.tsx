import { AutoResizer } from "@insightflare/ui/auto-resizer";
import { AutoTransition } from "@insightflare/ui/auto-transition";
import { RiInformationLine } from "@remixicon/react";

/** What to know about the numbers of a page, right below its heading. */
export function PageNotes({ notes }: { readonly notes: readonly string[] }) {
  return (
    <AutoResizer initial={false} duration={0.2}>
      <AutoTransition
        initial={false}
        duration={0.15}
        transitionKey={notes.join("\n")}
        role="status"
      >
        {notes.length ? (
          // The gap to the heading, which goes away with the notes.
          <div className="space-y-1.5 pt-6 text-xs text-muted-foreground">
            {notes.map((note) => (
              <p key={note} className="flex items-start gap-1.5">
                <RiInformationLine className="mt-0.5 size-3.5 shrink-0" />
                <span>{note}</span>
              </p>
            ))}
          </div>
        ) : null}
      </AutoTransition>
    </AutoResizer>
  );
}
