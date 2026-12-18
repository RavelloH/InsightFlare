import { Button } from "@insightflare/ui/button";
import { Card, CardContent } from "@insightflare/ui/card";
import { Input } from "@insightflare/ui/input";
import { Label } from "@insightflare/ui/label";
import { Spinner } from "@insightflare/ui/spinner";
import { Switch } from "@insightflare/ui/switch";

import {
  DEFAULT_DEFERRED,
  DEFAULT_QUEUE,
  isTrackerFeatureSettings,
  TRACKER_BOOLEAN_FEATURES,
  type TrackerFeatureSettings,
} from "@/lib/tracker-settings";

type DeliveryField = keyof typeof DEFAULT_DEFERRED | keyof typeof DEFAULT_QUEUE;

export function TrackerPlugins({
  value,
  onChange,
  onSave,
  disabled,
  dirty,
  saving,
  saveLabel,
  unavailable,
  ready,
  labels,
  descriptions,
  fields,
  invalid,
}: {
  value: TrackerFeatureSettings;
  onChange: (settings: TrackerFeatureSettings) => void;
  onSave: () => void;
  disabled: boolean;
  dirty: boolean;
  saving: boolean;
  saveLabel: string;
  unavailable: string;
  ready: boolean;
  fields: Record<DeliveryField, string>;
  invalid: string;
  descriptions: Record<
    (typeof TRACKER_BOOLEAN_FEATURES)[number] | "deferred" | "queue",
    string
  >;
  labels: Record<
    (typeof TRACKER_BOOLEAN_FEATURES)[number] | "deferred" | "queue",
    string
  >;
}) {
  const valid = isTrackerFeatureSettings(value);
  return (
    <Card className="lg:col-span-2">
      <CardContent className="space-y-4">
        {disabled ? (
          <p className="text-muted-foreground">{unavailable}</p>
        ) : !ready ? null : (
          <fieldset className="space-y-4" disabled={saving}>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              {TRACKER_BOOLEAN_FEATURES.map((feature) => (
                <div
                  className="flex items-center justify-between gap-3 border p-3"
                  key={feature}
                >
                  <div className="min-w-0 space-y-1">
                    <Label htmlFor={`tracker-plugin-${feature}`}>
                      {labels[feature]}
                    </Label>
                    <p
                      id={`tracker-plugin-${feature}-help`}
                      className="text-sm text-muted-foreground"
                    >
                      {descriptions[feature]}
                    </p>
                  </div>
                  <Switch
                    id={`tracker-plugin-${feature}`}
                    aria-describedby={`tracker-plugin-${feature}-help`}
                    checked={value[feature]}
                    onCheckedChange={(checked) =>
                      onChange({ ...value, [feature]: checked })
                    }
                  />
                </div>
              ))}
            </div>
            {(["deferred", "queue"] as const).map((feature) => {
              const config = value[feature];
              const defaults =
                feature === "deferred" ? DEFAULT_DEFERRED : DEFAULT_QUEUE;
              return (
                <div className="space-y-3 border p-3" key={feature}>
                  <div className="flex items-center justify-between gap-3">
                    <div className="min-w-0 space-y-1">
                      <Label htmlFor={`tracker-plugin-${feature}`}>
                        {labels[feature]}
                      </Label>
                      <p
                        id={`tracker-plugin-${feature}-help`}
                        className="text-sm text-muted-foreground"
                      >
                        {descriptions[feature]}
                      </p>
                    </div>
                    <Switch
                      id={`tracker-plugin-${feature}`}
                      aria-describedby={`tracker-plugin-${feature}-help`}
                      checked={config !== false}
                      onCheckedChange={(checked) =>
                        onChange({
                          ...value,
                          [feature]: checked ? defaults : false,
                        })
                      }
                    />
                  </div>
                  {config && (
                    <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                      {Object.entries(config).map(([key, current]) => (
                        <Label className="grid gap-2" key={key}>
                          {fields[key as DeliveryField]}
                          <Input
                            type="number"
                            step={1}
                            value={Number.isNaN(current) ? "" : current}
                            onChange={(event) =>
                              onChange({
                                ...value,
                                [feature]: {
                                  ...config,
                                  [key]: event.currentTarget.valueAsNumber,
                                },
                              })
                            }
                          />
                        </Label>
                      ))}
                    </div>
                  )}
                </div>
              );
            })}
            {!valid && (
              <p role="alert" className="text-sm text-destructive">
                {invalid}
              </p>
            )}
            <Button type="button" disabled={!dirty || !valid} onClick={onSave}>
              {saving && <Spinner aria-hidden="true" />}
              {saveLabel}
            </Button>
          </fieldset>
        )}
      </CardContent>
    </Card>
  );
}
