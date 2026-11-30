export type TailnetComputer = { id: string; name: string; os: string | null } & (
  | { status: "offline" | "noEduBot" }
  | { status: "eduBot"; version: string | null; platform: string | null; address: string; trust: boolean }
);

export interface TailnetComputerList {
  tailscale: "ready" | "off" | "unreadable";
  computers: TailnetComputer[];
}

export declare const computerOrigins: (name: string) => string[];
export declare function createTailnetComputers(options: {
  status?: () => Promise<string | null>;
  interfaces?: () => NodeJS.Dict<Array<{ address: string }>>;
  fetch: typeof fetch;
  origins?: (name: string) => string[];
  timeoutMs?: number;
  concurrency?: number;
  minGapMs?: number;
  now?: () => number;
}): { list(): Promise<TailnetComputerList> };
