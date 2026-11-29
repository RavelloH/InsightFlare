import { AutoResizer } from "@insightflare/ui/auto-resizer";
import { AutoTransition } from "@insightflare/ui/auto-transition";
import { Input } from "@insightflare/ui/input";
import { Label } from "@insightflare/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@insightflare/ui/select";

import type { DashboardVisibility } from "@/lib/custom-dashboards/contract/resource";
import type { AppMessages } from "@/lib/i18n/messages";

export interface DashboardSettingsForm {
  readonly name: string;
  readonly description: string;
  readonly visibility: DashboardVisibility;
}

/**
 * Name, description and sharing. Personal dashboards never show sharing;
 * choosing "team" explains that the whole config and later edits are shared.
 */
export function DashboardSettingsFields({
  form,
  onChange,
  canShare,
  messages,
}: {
  readonly form: DashboardSettingsForm;
  readonly onChange: (form: DashboardSettingsForm) => void;
  readonly canShare: boolean;
  readonly messages: AppMessages;
}) {
  const copy = messages.customDashboards.settings;
  return (
    <div className="space-y-4">
      <div className="space-y-1.5">
        <Label htmlFor="dashboard-name">{copy.name}</Label>
        <Input
          id="dashboard-name"
          maxLength={120}
          value={form.name}
          onChange={(event) => onChange({ ...form, name: event.target.value })}
        />
      </div>
      <div className="space-y-1.5">
        <Label htmlFor="dashboard-description">{copy.description}</Label>
        <textarea
          id="dashboard-description"
          maxLength={2_000}
          value={form.description}
          onChange={(event) =>
            onChange({ ...form, description: event.target.value })
          }
          className="flex min-h-16 w-full resize-y border border-input bg-transparent px-2 py-1.5 text-xs outline-none focus-visible:border-ring focus-visible:ring-1 focus-visible:ring-ring/50"
        />
      </div>
      {canShare ? (
        <div className="space-y-1.5">
          <Label>{copy.visibility}</Label>
          <Select
            value={form.visibility}
            onValueChange={(visibility) =>
              onChange({
                ...form,
                visibility: visibility as DashboardVisibility,
              })
            }
          >
            <SelectTrigger className="w-full">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="private">{copy.private}</SelectItem>
              <SelectItem value="team">{copy.team}</SelectItem>
            </SelectContent>
          </Select>
          <AutoResizer initial={false} duration={0.18}>
            <AutoTransition
              transitionKey={form.visibility}
              type="fade"
              duration={0.18}
              initial={false}
            >
              {form.visibility === "team" ? (
                <p className="text-xs text-muted-foreground">{copy.teamHint}</p>
              ) : null}
            </AutoTransition>
          </AutoResizer>
        </div>
      ) : null}
    </div>
  );
}
