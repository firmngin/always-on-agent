/**
 * The dataset seam: raw readings loaded by the host, then queried with SQL.
 *
 * Months of one sensor are millions of rows. The model must not page them (each
 * page is a model step) and must not hold them (the context is a few thousand
 * tokens), so the host follows the backend's cursor into local storage and the
 * model only ever sees a dataset id and query results. The store needs a disk
 * and a process to run SQL in, so only the self-host runner supplies one; the
 * Worker bundle carries this interface and nothing else.
 */
import type { AgentTool } from '@earendil-works/pi-agent-core'

export const LOAD_DATASET_TOOL = 'load_dataset'
export const QUERY_DATASET_TOOL = 'query_dataset'
/**
 * The backend's chunked raw read. The loader calls it; the model is not offered
 * it, because one chunk is far larger than any tool result it may read.
 */
export const EXPORT_SAMPLES_TOOL = 'export_entity_samples'

export interface DatasetSource {
  /** Datasets are private to one agent of one workspace. */
  workspaceId: string
  agentId: string
  /** One `export_entity_samples` call: its JSON text, or a throw. */
  fetchChunk(query: Record<string, string>): Promise<string>
}

export interface DatasetHost {
  tools(source: DatasetSource): AgentTool[]
}
