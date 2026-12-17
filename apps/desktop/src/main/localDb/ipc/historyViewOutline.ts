import { sql, type SQL } from 'drizzle-orm';
import { describeToolUse, createdPathsFromDescriptor } from '@cindy/maker-shared/tool-use-descriptor';
import { parseMessageToolUse } from '@cindy/maker-shared/message-normalize';
import type { HistoryMessageSource } from '@cindy/maker-shared/message-window';
import { extractCommandOutputPathCandidates } from '../../../shared/commandOutputPaths';
import { GHOST_CALL_TOOL_NAMES } from '../../../shared/ghost';
import { messages } from '../schema';

export function historyOutlineContent(): SQL<string> {
  const body = messages.content;
  const callNames = sql.join(GHOST_CALL_TOOL_NAMES.map(name => sql`${name}`), sql`, `);
  const pluginTarget = (path: string) => sql`CASE WHEN json_type(${body}, ${`${path}.namespace`}) IS NULL
    THEN json_object('ghost_id', json_extract(${body}, ${`${path}.ghost_id`}))
    ELSE json_object('ghost_id', json_extract(${body}, ${`${path}.ghost_id`}),
      'namespace', json_extract(${body}, ${`${path}.namespace`})) END`;
  const marketSuggestUnwrapped = sql`CASE WHEN json_type(${body}, '$') = 'text' THEN json_extract(${body}, '$') ELSE ${body} END`;
  const marketSuggestDoc = sql`CASE
    WHEN json_valid(${marketSuggestUnwrapped}) AND json_type(${marketSuggestUnwrapped}, '$') = 'object'
      THEN ${marketSuggestUnwrapped}
    WHEN json_valid(${marketSuggestUnwrapped}) AND json_type(${marketSuggestUnwrapped}, '$') = 'array'
      AND json_extract(${marketSuggestUnwrapped}, '$[0].type') = 'text'
      AND json_valid(json_extract(${marketSuggestUnwrapped}, '$[0].text'))
      AND json_type(json_extract(${marketSuggestUnwrapped}, '$[0].text'), '$') = 'object'
      THEN json_extract(${marketSuggestUnwrapped}, '$[0].text')
    ELSE NULL END`;
  const marketSuggestProjected = sql`json_object(
    'ok', json('true'),
    'status', 'suggested',
    'plugin', json_object(
      'plugin_id', json_extract(${marketSuggestDoc}, '$.plugin.plugin_id'),
      'release_id', json_extract(${marketSuggestDoc}, '$.plugin.release_id'),
      'ghost_id', json_extract(${marketSuggestDoc}, '$.plugin.ghost_id'),
      'namespace', json_extract(${marketSuggestDoc}, '$.plugin.namespace'),
      'name', json_extract(${marketSuggestDoc}, '$.plugin.name'),
      'publisher_kind', json_extract(${marketSuggestDoc}, '$.plugin.publisher_kind'),
      'scope', json_extract(${marketSuggestDoc}, '$.plugin.scope'),
      'organization_id', json_extract(${marketSuggestDoc}, '$.plugin.organization_id'),
      'source_type', json_extract(${marketSuggestDoc}, '$.plugin.source_type'),
      'icon', CASE WHEN json_type(${marketSuggestDoc}, '$.plugin.icon') = 'object' THEN json_object(
        'url', json_extract(${marketSuggestDoc}, '$.plugin.icon.url'),
        'thumbnailUrl', json_extract(${marketSuggestDoc}, '$.plugin.icon.thumbnailUrl'),
        'mimeType', json_extract(${marketSuggestDoc}, '$.plugin.icon.mimeType'),
        'sha256', json_extract(${marketSuggestDoc}, '$.plugin.icon.sha256'),
        'sizeBytes', json_extract(${marketSuggestDoc}, '$.plugin.icon.sizeBytes'),
        'expiresAt', json_extract(${marketSuggestDoc}, '$.plugin.icon.expiresAt')
      ) ELSE NULL END
    )
  )`;
  return sql<string>`CASE
    WHEN ${messages.role} = 'tool_result' AND NOT json_valid(${body})
      AND NOT (length(${body}) <= 16384
        AND (instr(${body}, 'xdt-file://') > 0 OR instr(${body}, 'cindy-media://') > 0))
      THEN json_quote(CASE WHEN instr(${body}, '<tool_use_error>') > 0 THEN '<tool_use_error>' ELSE '' END)
    WHEN NOT json_valid(${body}) THEN ${body}
    WHEN ${messages.role} = 'thinking' THEN json_object('isRedacted', json(CASE
      WHEN (json_type(${body}, '$') = 'text' AND length(json_extract(${body}, '$')) > 0)
        OR length(json_extract(${body}, '$.text')) > 0 OR json_extract(${body}, '$.isRedacted') = 1
      THEN 'true' ELSE 'false' END),
      'durationMs', json_extract(${body}, '$.durationMs'))
    WHEN ${messages.role} = 'tool_use' AND (
      COALESCE(json_extract(${body}, '$.input.outPath'), json_extract(${body}, '$.input.out_path'),
        json_extract(${body}, '$.input.outputPath'), json_extract(${body}, '$.input.output_path'),
        json_extract(${body}, '$.input.args.outPath'), json_extract(${body}, '$.input.args.out_path'),
        json_extract(${body}, '$.input.args.outputPath'), json_extract(${body}, '$.input.args.output_path')) IS NOT NULL
      ) THEN ${body}
    WHEN ${messages.role} = 'tool_use' AND (
      json_extract(${body}, '$.toolName') IN (${callNames})
      OR (json_extract(${body}, '$.toolName') = 'cindy_mcp_call_tool'
        AND ('mcp:' || json_extract(${body}, '$.input.server') || ':' || json_extract(${body}, '$.input.tool')) IN (${callNames})))
      THEN json_object('toolName', json_extract(${body}, '$.toolName'),
        'toolUseId', json_extract(${body}, '$.toolUseId'),
        'input', CASE WHEN json_extract(${body}, '$.toolName') = 'cindy_mcp_call_tool'
          THEN json_object('server', json_extract(${body}, '$.input.server'),
            'tool', json_extract(${body}, '$.input.tool'), 'args', ${pluginTarget('$.input.args')})
          ELSE ${pluginTarget('$.input')} END)
    WHEN ${messages.role} = 'tool_use' THEN json_patch(json_object(
      'toolName', json_extract(${body}, '$.toolName'),
      'toolUseId', json_extract(${body}, '$.toolUseId'),
      'input', CASE WHEN json_extract(${body}, '$.toolName') = 'cindy_mcp_call_tool'
        THEN json_object('server', json_extract(${body}, '$.input.server'), 'tool', json_extract(${body}, '$.input.tool'))
        WHEN (json_type(${body}, '$.mcpToolName') = 'text'
            OR (json_type(${body}, '$.acpKind') IS NULL AND COALESCE(json_extract(${body}, '$.acpSource'), 0) != 1))
          AND COALESCE(json_extract(${body}, '$.mcpToolName'), json_extract(${body}, '$.toolName'))
            IN ('mcp_cindy_run_tool', 'mcp:cindy:run_tool', 'mcp__cindy__run_tool')
          AND json_extract(${body}, '$.input.name') = 'ghost_market_suggest'
        THEN json_object('name', 'ghost_market_suggest')
        ELSE json_object('file_path', json_extract(${body}, '$.input.file_path'),
          'path', json_extract(${body}, '$.input.path'),
          'command', json_extract(${body}, '$.input.command'),
          'displayCommand', json_extract(${body}, '$.input.displayCommand'),
          'changes', json(COALESCE((SELECT json_group_array(json_object('path', json_extract(CASE WHEN json_valid(value) THEN value ELSE '{}' END, '$.path'),
            'kind', json_extract(CASE WHEN json_valid(value) THEN value ELSE '{}' END, '$.kind'),
            'move_path', json_extract(CASE WHEN json_valid(value) THEN value ELSE '{}' END, '$.move_path'),
            'movePath', json_extract(CASE WHEN json_valid(value) THEN value ELSE '{}' END, '$.movePath'),
            'diff', CASE WHEN json_type(CASE WHEN json_valid(value) THEN value ELSE '{}' END, '$.diff') = 'text' THEN '' END))
            FROM json_each(${body}, '$.input.changes')), '[]')))
        END),
      CASE WHEN json_type(${body}, '$.mcpToolName') = 'text'
        THEN json_object('mcpToolName', json_extract(${body}, '$.mcpToolName'))
        WHEN json_type(${body}, '$.acpKind') = 'text'
        THEN json_object('acpKind', json_extract(${body}, '$.acpKind'))
        WHEN json_extract(${body}, '$.acpSource') = 1
        THEN json_object('acpSource', json('true'))
        ELSE '{}' END)
    WHEN ${messages.role} = 'tool_result'
      AND instr(${body}, 'xdt_') = 0 AND instr(${body}, 'xdt-file:') = 0 AND instr(${body}, 'cindy-media:') = 0
      AND length(CAST(${body} AS BLOB)) <= 16384
      AND ${marketSuggestDoc} IS NOT NULL
      AND json_extract(${marketSuggestDoc}, '$.ok') = 1
      AND json_extract(${marketSuggestDoc}, '$.status') = 'suggested'
      AND json_type(${marketSuggestDoc}, '$.plugin.plugin_id') = 'text'
      AND length(json_extract(${marketSuggestDoc}, '$.plugin.plugin_id')) > 0
      AND json_type(${marketSuggestDoc}, '$.plugin.release_id') = 'text'
      AND length(json_extract(${marketSuggestDoc}, '$.plugin.release_id')) > 0
      AND json_type(${marketSuggestDoc}, '$.plugin.ghost_id') = 'text'
      AND length(json_extract(${marketSuggestDoc}, '$.plugin.ghost_id')) > 0
      AND json_type(${marketSuggestDoc}, '$.plugin.name') = 'text'
      AND length(json_extract(${marketSuggestDoc}, '$.plugin.name')) > 0
      THEN CASE WHEN json_type(${body}, '$') = 'text' THEN json_quote(${marketSuggestProjected}) ELSE ${marketSuggestProjected} END
    WHEN ${messages.role} = 'tool_result'
      AND instr(${body}, 'xdt_') = 0 AND instr(${body}, 'xdt-file:') = 0 AND instr(${body}, 'cindy-media:') = 0
      -- A send_to_session receipt stays readable: the teammate chat lists the task it started.
      AND NOT (length(${body}) <= 16384 AND instr(${body}, '"target_session_id"') > 0 AND instr(${body}, '"wake_kind"') > 0)
      AND NOT (length(${body}) <= 16384 AND instr(${body}, 'cindy_process_media') > 0)
      THEN json_quote(CASE WHEN instr(${body}, '<tool_use_error>') > 0 OR CASE
        WHEN json_valid(json_extract(${body}, '$')) THEN
          json_extract(json_extract(${body}, '$'), '$.ok') IS 0
          OR json_extract(json_extract(${body}, '$'), '$.success') IS 0
          OR lower(json_extract(json_extract(${body}, '$'), '$.status')) IN ('error', 'failed', 'failure')
        ELSE 0 END THEN '<tool_use_error>' ELSE '' END)
    WHEN ${messages.role} = 'assistant'
      AND length(CASE WHEN json_valid(${messages.agentMeta}) THEN json_extract(${messages.agentMeta}, '$.parentUuid') END) > 0 THEN json_quote('')
    ELSE ${body} END`;
}


const COMMAND_ARTIFACT_CACHE_LIMIT = 2048;
const commandArtifactCache = new Map<string, readonly string[]>();

function commandArtifactCacheKey(id: string, command: string): string {
  let hash = 2166136261;
  for (let index = 0; index < command.length; index += 1) {
    hash ^= command.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return `${id}\u0000${command.length}\u0000${hash >>> 0}`;
}

function cachedCommandArtifacts(id: string, command: string): readonly string[] {
  const key = commandArtifactCacheKey(id, command);
  const hit = commandArtifactCache.get(key);
  if (hit) {
    commandArtifactCache.delete(key);
    commandArtifactCache.set(key, hit);
    return hit;
  }
  const paths = extractCommandOutputPathCandidates(command);
  if (commandArtifactCache.size >= COMMAND_ARTIFACT_CACHE_LIMIT) {
    const oldest = commandArtifactCache.keys().next().value;
    if (oldest !== undefined) commandArtifactCache.delete(oldest);
  }
  commandArtifactCache.set(key, paths);
  return paths;
}

interface CachedToolUseArtifactSpec {
  readonly path: string;
  readonly source: 'command' | 'tool';
  readonly exclude?: 'command' | 'all';
  readonly toolUseId?: string;
}

interface CachedToolUseOutline {
  readonly isCommand: boolean;
  readonly truncatedInput: Readonly<Record<string, unknown>> | null;
  readonly truncatedInputHasNested: boolean;
  readonly artifacts: readonly CachedToolUseArtifactSpec[];
}

const TOOL_USE_OUTLINE_CACHE_LIMIT = 4096;
const toolUseOutlineCache = new Map<string, CachedToolUseOutline>();

function hashStringPair(text: string): string {
  let forward = 2166136261;
  let backward = 3245307887;
  const last = text.length - 1;
  for (let index = 0; index <= last; index += 1) {
    forward = Math.imul(forward ^ text.charCodeAt(index), 16777619);
    backward = Math.imul(backward ^ text.charCodeAt(last - index), 604107029);
  }
  return `${text.length}:${forward >>> 0}:${backward >>> 0}`;
}

function hashToolUseContent(content: unknown): string {
  if (typeof content === 'string') return `s:${hashStringPair(content)}`;
  if (!content || typeof content !== 'object' || Array.isArray(content)) {
    return `j:${hashStringPair(JSON.stringify(content) ?? '')}`;
  }
  const record = content as Record<string, unknown>;
  const input = record.input;
  if (input && typeof input === 'object' && !Array.isArray(input)) {
    const inp = input as Record<string, unknown>;
    const keys = Object.keys(inp);
    const parts: string[] = [
      typeof record.toolName === 'string' ? record.toolName : '',
      typeof record.toolUseId === 'string' ? record.toolUseId : '',
    ];
    for (const key of keys) {
      const value = inp[key];
      if (typeof value === 'string') {
        parts.push(`${key}=s:${hashStringPair(value)}`);
      } else if (value === null || value === undefined || typeof value === 'number' || typeof value === 'boolean') {
        parts.push(`${key}=p:${String(value)}`);
      } else {
        parts.push(`${key}=j:${hashStringPair(JSON.stringify(value) ?? '')}`);
      }
    }
    return `o:${parts.join('\u0001')}`;
  }
  return `j:${hashStringPair(JSON.stringify(content) ?? '')}`;
}

function toolUseOutlineCacheKey(row: HistoryMessageSource): string {
  return `${row.id}\u0000${row.toolUseId ?? ''}\u0000${row.historyContentStamp ?? ''}\u0000${hashToolUseContent(row.content)}`;
}

function getCachedToolUseOutline(key: string): CachedToolUseOutline | undefined {
  const hit = toolUseOutlineCache.get(key);
  if (!hit) return undefined;
  toolUseOutlineCache.delete(key);
  toolUseOutlineCache.set(key, hit);
  return hit;
}

function setCachedToolUseOutline(key: string, entry: CachedToolUseOutline): void {
  if (toolUseOutlineCache.size >= TOOL_USE_OUTLINE_CACHE_LIMIT) {
    const oldest = toolUseOutlineCache.keys().next().value;
    if (oldest !== undefined) toolUseOutlineCache.delete(oldest);
  }
  toolUseOutlineCache.set(key, entry);
}

export function commandArtifactCacheSize(): number {
  return commandArtifactCache.size;
}
export function toolUseOutlineCacheSize(): number {
  return toolUseOutlineCache.size;
}
export function resetCommandArtifactCache(): void {
  commandArtifactCache.clear();
  toolUseOutlineCache.clear();
}

export function historyOutlineContentStamp(): SQL<string> {
  return sql<string>`CASE
    WHEN typeof(${messages.content}) <> 'text'
      OR instr(CAST(${messages.content} AS BLOB), x'00') > 0
      THEN length(${messages.content}) || ':' || substr(${messages.content}, -24)
    ELSE length(${messages.content}) || ':' || hex(
      substr(CAST(${messages.content} AS BLOB), -96))
    END`;
}

function cloneTruncatedInput(
  input: Readonly<Record<string, unknown>> | null,
  hasNested: boolean,
): Record<string, unknown> {
  if (!input) return {};
  return hasNested ? structuredClone(input) as Record<string, unknown> : { ...input };
}

function materializeToolUseOutline<T extends HistoryMessageSource>(
  row: T,
  cached: CachedToolUseOutline,
): T & Pick<HistoryMessageSource, 'historyArtifacts'> {
  const outlined = cached.isCommand
    ? {
        ...row,
        content: {
          ...(row.content as object),
          input: cloneTruncatedInput(cached.truncatedInput, cached.truncatedInputHasNested),
        },
      }
    : row;
  if (!cached.artifacts.length) return outlined;
  return {
    ...outlined,
    historyArtifacts: cached.artifacts.map((spec) => ({
      path: spec.path,
      source: spec.source,
      ...(spec.exclude ? { exclude: spec.exclude } : {}),
      createdAt: row.createdAt,
      toolUseId: spec.toolUseId,
    })),
  };
}

export function withHistoryArtifacts<T extends HistoryMessageSource>(row: T): T & Pick<HistoryMessageSource, 'historyArtifacts'> {
  if (row.agentMeta) {
    const { uuid: _uuid, sdkSessionId: _sdkSessionId, requestId: _requestId,
      replyToClientId, usage: _usage, ...agentMeta } = row.agentMeta as Record<string, unknown>;
    if (typeof replyToClientId === 'string' && row.role === 'tool_use'
      && GHOST_CALL_TOOL_NAMES.some(name => name === parseMessageToolUse(row).toolName)) {
      agentMeta.replyToClientId = replyToClientId;
    }
    row = { ...row, agentMeta };
  }
  if (row.role !== 'tool_use') return row;
  const cacheKey = toolUseOutlineCacheKey(row);
  const cached = getCachedToolUseOutline(cacheKey);
  if (cached) return materializeToolUseOutline(row, cached);
  const tool = parseMessageToolUse(row);
  const descriptor = describeToolUse(tool.toolName, tool.input, { includeCommandIntent: false });
  const paths = descriptor.kind === 'command'
    ? [...cachedCommandArtifacts(String(row.id), descriptor.command)] : createdPathsFromDescriptor(descriptor);
  const exclusions = descriptor.kind === 'file' && descriptor.action === 'edit'
    ? [{ path: descriptor.filePath, exclude: 'command' as const }]
    : descriptor.kind === 'fileChange' ? descriptor.changes.filter((change) => change.action !== 'add')
      .map((change) => ({ path: change.path, exclude: change.action === 'delete' || change.action === 'move' ? 'all' as const : 'command' as const })) : [];
  const isCommand = descriptor.kind === 'command';
  let truncatedInputHasNested = false;
  const truncatedInput = isCommand
    ? Object.fromEntries(Object.entries((tool.input ?? {}) as Record<string, unknown>).map(([key, value]) => {
        const next = (key === 'command' || key === 'displayCommand') && typeof value === 'string'
          ? value.slice(0, 256) : value;
        if (next !== null && typeof next === 'object') truncatedInputHasNested = true;
        return [key, next];
      }))
    : null;
  const artifacts: CachedToolUseArtifactSpec[] = [
    ...paths.map((path) => ({
      path,
      source: (isCommand ? 'command' : 'tool') as 'command' | 'tool',
      toolUseId: tool.toolUseId,
    })),
    ...exclusions.map((file) => ({
      path: file.path,
      exclude: file.exclude,
      source: 'tool' as const,
      toolUseId: tool.toolUseId,
    })),
  ];
  const entry: CachedToolUseOutline = {
    isCommand,
    truncatedInput: truncatedInputHasNested && truncatedInput ? structuredClone(truncatedInput) : truncatedInput,
    truncatedInputHasNested,
    artifacts,
  };
  setCachedToolUseOutline(cacheKey, entry);
  return materializeToolUseOutline(row, entry);
}
