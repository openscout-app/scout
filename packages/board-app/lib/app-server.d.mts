export function createConfiguredAppServer(env?: NodeJS.ProcessEnv): Promise<{
  callTool(name: string, args?: unknown): Promise<{
    content: { type: "text"; text: string }[];
    structuredContent?: Record<string, unknown>;
    isError?: boolean;
  }>;
  close(): void;
}>;
