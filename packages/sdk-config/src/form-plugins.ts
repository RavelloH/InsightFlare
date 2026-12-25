import { boolean, configured, list, pattern } from "./config-checks";

export interface FormFieldConfig {
  /** Fields to leave out, by the name they are reported with. */
  excludeFields: string[];
}

export interface FileSelectionConfig {
  recordSize: boolean;
}

export const DEFAULT_FORM_FIELD: FormFieldConfig = { excludeFields: [] };

export const DEFAULT_FILE_SELECTION: FileSelectionConfig = {
  recordSize: true,
};

export const fieldName = pattern(/^[\p{L}\p{N}][\p{L}\p{N}_.:[\]-]{0,63}$/u);

export const isFormFieldConfig = (value: unknown) =>
  configured(value, { excludeFields: list(fieldName) });

export const isFileSelectionConfig = (value: unknown) =>
  configured(value, { recordSize: boolean });
