import type { TestParser } from './native-checks.js';
/**
 * Recognize a single, unmodified test runner. Complex commands (pipelines, lists,
 * substitutions, trailing operators), wrapped commands (`timeout 60 pytest`,
 * `FOO=1 pytest`, `env CI=1 timeout 60 pytest | tee log`) and suites without a
 * count parser are `unknown`, so the Host never silently downgrades a test to an
 * exit-code check. An explicitly supplied parser or `kind: 'static-check'`
 * bypasses this in `normalizeChecks`.
 */
export declare function suiteParser(command: string): TestParser | 'unknown' | undefined;
/** References index the latest human message, not tool output or plugin notices. */
export declare function referencedLines(content: readonly {
    type: string;
    text?: string;
}[], refs?: readonly number[]): string[];
