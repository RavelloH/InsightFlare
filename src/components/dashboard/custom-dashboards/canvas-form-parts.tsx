import { Input } from "@insightflare/ui/input";
import { Label } from "@insightflare/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@insightflare/ui/select";

export type Option = { readonly id: string; readonly label: string };

/** A labelled select over a few named options. */
export function Choice({
  label,
  value,
  options,
  placeholder,
  hideLabel = false,
  onChange,
}: {
  readonly label: string;
  readonly value: string;
  readonly options: readonly Option[];
  readonly placeholder?: string;
  /** For rows under a group heading that already names them. */
  readonly hideLabel?: boolean;
  readonly onChange: (value: string) => void;
}) {
  return (
    <Label className="grid min-w-0 gap-1.5">
      <span className={hideLabel ? "sr-only" : undefined}>{label}</span>
      <Select value={value} onValueChange={onChange}>
        <SelectTrigger aria-label={label} className="w-full">
          <SelectValue placeholder={placeholder} />
        </SelectTrigger>
        <SelectContent>
          {options.map((item) => (
            <SelectItem key={item.id} value={item.id}>
              {item.label}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </Label>
  );
}

/** A labelled text field; `invalid` marks it for assistive technology. */
export function TextField({
  label,
  value,
  placeholder,
  hideLabel = false,
  invalid = false,
  maxLength,
  onChange,
  onBlur,
}: {
  readonly label: string;
  readonly value: string;
  readonly placeholder?: string;
  readonly hideLabel?: boolean;
  readonly invalid?: boolean;
  readonly maxLength?: number;
  readonly onChange: (value: string) => void;
  readonly onBlur?: (value: string) => void;
}) {
  return (
    <Label className="grid min-w-0 gap-1.5">
      <span className={hideLabel ? "sr-only" : undefined}>{label}</span>
      <Input
        aria-label={label}
        aria-invalid={invalid || undefined}
        value={value}
        placeholder={placeholder}
        maxLength={maxLength}
        onChange={(event) => onChange(event.target.value)}
        onBlur={(event) => onBlur?.(event.target.value)}
      />
    </Label>
  );
}
