/**
 * Knowledge base agent tool registration facade (read / write / manage).
 */
import type { Context } from 'cordis'
import type { ToolDefinition } from '@chatluna/tool'
import { buildManageTool } from './manage.ts'
import { buildReadTool } from './read.ts'
import { buildWriteTool } from './write.ts'
import type { KbToolsConfig, KbToolsDeps } from './shared.ts'

export type { KbToolsConfig, KbToolsDeps }

function tuple<T extends readonly unknown[]>(...items: T): T {
  return items
}

export function buildKbTools(deps: KbToolsDeps) {
  return tuple(buildReadTool(deps), buildWriteTool(deps), buildManageTool(deps))
}

function registerTool<A>(ctx: Context, tool: ToolDefinition<A>): void {
  ctx.effect(() => ctx.tools.define(tool))
}

export function registerKbTools(ctx: Context, deps: Omit<KbToolsDeps, 'ctx'>): void {
  const [readTool, writeTool, manageTool] = buildKbTools({ ...deps, ctx })
  registerTool(ctx, readTool)
  registerTool(ctx, writeTool)
  registerTool(ctx, manageTool)
}
