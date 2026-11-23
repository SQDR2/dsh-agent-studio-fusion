import { type GenerateOptions, type StreamChunk } from '@deepseek-ai/dsh-llm';
import { agyFetch } from './net.js';
import type { CatalogEntry } from './models.js';
interface Connection {
    accessToken: string;
    project: string;
    /** The exact upstream entity, effort suffix included: see {@link foremanModelSlug}. */
    model: string;
    proxy?: string;
    version: string | null;
}
/**
 * The exact model entity the Cloud Code backend answers for one catalog entry.
 *
 * `agy models` lists one slug per effort (`gemini-4-hydrogen-high`, `gemini-3.8-flash-medium`,
 * `gemini-4-argon-high`); the catalog folds them into a base id plus its efforts and the CLI
 * re-attaches the choice with `--effort`. A direct inference request has no such switch — the
 * effort is part of the entity name — so the Foreman call has to put it back. A bare base id
 * is not a model: `gemini-4-hydrogen` answers 404/429, and `gemini-4-argon` used to be
 * rewritten by the warmup slug mapper into exactly that bare form.
 *
 * Slugs the catalog keeps verbatim carry no effort suffix (`claude-opus-5-5-high`,
 * `gpt-oss-120b-medium`) and are already exact.
 */
export declare function foremanModelSlug(entry: Pick<CatalogEntry, 'id' | 'efforts'> | undefined, requested: string, effort: string | undefined): string;
export declare function streamAgyForeman(options: GenerateOptions, connection: Connection, fetch?: typeof agyFetch): AsyncIterable<StreamChunk>;
export {};
