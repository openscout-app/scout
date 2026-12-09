export const GENERAL: string;
export const WORK: string;
export const MACHINES: string;
export function machineName(env?: NodeJS.ProcessEnv): string;
export function conventions(mode: string, env?: NodeJS.ProcessEnv): {
  on: boolean;
  scope: "demo" | "across machines" | "this machine";
  machine: string;
  defaultChannel: string;
  taskChannel: string;
  machineChannel: string | null;
  channels: { path: string; purpose: string }[];
};
export function conventionsHint(mode: string, env?: NodeJS.ProcessEnv): string;
