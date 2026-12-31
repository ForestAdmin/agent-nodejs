import type { ForestServerActionFormLayoutElement } from '@forestadmin/forestadmin-client';

export type ResponseBody = {
  fields: PlainField[];
  layout?: ForestServerActionFormLayoutElement[];
};

export type PlainFieldOption = {
  label: string;
  value: string;
};

export type PlainField = {
  field: string;
  label?: string;
  // Agents emit list types as a single-element array, e.g. ['File'] or ['String'].
  type: string | [string];
  reference?: string | null;
  description?: string;
  value?: unknown;
  isRequired: boolean;
  isReadOnly: boolean;
  hook?: string;
  widgetEdit?: {
    name?: string;
    // `static` is the choice widgets' slice. A file picker carries none of it: v1 emits an empty
    // object, v2 the upload constraints — so requiring it would only make fixtures invent one.
    parameters: {
      searchType?: string | null;
      filesExtensions?: string[] | null;
      filesSizeLimit?: number | null;
      filesCountLimit?: number | null;
      static?: {
        options?: PlainFieldOption[];
        enableOpacity?: boolean;
        quickPalette?: string[];
      };
    };
  };
  enums?: string[];
};
