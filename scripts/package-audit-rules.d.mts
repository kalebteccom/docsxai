export const FORBIDDEN_PATTERNS: ReadonlyArray<{ pattern: RegExp; why: string }>;
export function requiredPaths(
  cwd: string,
  pkg: { name?: string; main?: string; bin?: string | Record<string, string> },
): string[];
export function exportPaths(exportsField: unknown): string[];
export function requiredTarballPaths(
  cwd: string,
  pkg: {
    name?: string;
    main?: string;
    types?: string;
    exports?: unknown;
    bin?: string | Record<string, string>;
  },
): string[];
export function missingPaths(packed: string[], required: string[]): string[];
