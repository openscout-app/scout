type AppMeta = Record<string, unknown>;

export function buildTools(): {
  name: string;
  title: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations?: { readOnlyHint?: boolean };
  _meta?: AppMeta;
}[];

export const APP_RESOURCE: {
  name: string;
  uri: string;
  mimeType: string;
  description: string;
  _meta: AppMeta;
};
