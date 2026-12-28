/**
 * Canonical LangSmith run names for the Kinergy LangGraph scheduling-agent pipeline.
 * Strictly aligned with AI-15.5.1 architecture decision and actual implemented components.
 */
export const SCHEDULING_TRACE_OPERATIONS = {
  ROOT: 'scheduling.execute',
  ROUTE: 'scheduling.route',
  CLASSIFY: 'scheduling.route.classify',
  CONTINUITY: 'scheduling.continuity',
  GRAPH_INVOKE: 'scheduling.graph.invoke',
  LLM_EXTRACT: 'scheduling.llm.extract',
  RESPONSE_FINALIZE: 'scheduling.response.finalize',
  node: (nodeName: string): `scheduling.node.${string}` => `scheduling.node.${nodeName}`,
  tool: (toolName: string): `scheduling.tool.${string}` => `scheduling.tool.${toolName}`,
  checkpoint: (
    op: 'get_tuple' | 'put' | 'put_writes' | 'list' | 'delete_thread',
  ): `scheduling.checkpoint.${string}` => `scheduling.checkpoint.${op}`,
} as const;
