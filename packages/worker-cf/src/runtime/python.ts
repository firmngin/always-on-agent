/**
 * The Python seam: code execution on the host's own datasets.
 *
 * The Worker bundle carries this interface and nothing else: Pyodide's wasm is
 * tens of megabytes and runs in a child process, so only the self-host runner
 * supplies a host. Without one, `run_python` is not offered at all.
 */
import type { AgentTool } from '@earendil-works/pi-agent-core'
import type { AttachmentScope } from './attachment-tools'

export const RUN_PYTHON_TOOL = 'run_python'

export interface PythonSource {
  /** Datasets are private to one agent of one workspace, as with the dataset tools. */
  workspaceId: string
  agentId: string
  /** When present, `run_python` may stage this conversation's attachments read-only under `/attachments/`. */
  attachmentScope?: AttachmentScope
}

export interface PythonHost {
  tools(source: PythonSource): AgentTool[]
}
