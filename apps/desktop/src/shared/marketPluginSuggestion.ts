import type { PluginIconMetadata } from '@cindy/plugin-protocol';
import type { PluginMarketItem, PluginMarketItemSource, PluginMarketScope } from './pluginMarket.js';

export type MarketSuggestionPublisher = 'official' | 'organization' | 'community';

export interface MarketSuggestedPlugin {
  pluginId: string;
  releaseId: string;
  ghostId: string;
  namespace: string | null;
  name: string;
  publisherKind: MarketSuggestionPublisher;
  scope: PluginMarketScope;
  organizationId: string | null;
  sourceType: PluginMarketItemSource;
  icon: PluginIconMetadata | null;
}

export function marketSuggestionPublisherKind(
  item: Pick<PluginMarketItem, 'scope' | 'publisherKind' | 'organizationAdopted' | 'sourceType'>,
): MarketSuggestionPublisher {
  if (item.sourceType === 'server' && item.scope === 'public' && item.publisherKind === 'official') return 'official';
  if (item.scope === 'organization' || item.organizationAdopted === true) return 'organization';
  return 'community';
}

const MAX_MARKET_SUGGEST_RESULT_BYTES = 16384;
const utf8Encoder = new TextEncoder();

function utf8ByteLength(value: string): number {
  return utf8Encoder.encode(value).length;
}

export function isMarketSuggestToolName(toolName: string | null | undefined): boolean {
  if (!toolName) return false;
  return toolName === 'mcp:cindy:ghost_market_suggest' ||
    toolName === 'mcp__cindy__ghost_market_suggest' ||
    toolName === 'mcp_cindy_ghost_market_suggest';
}

export function isMarketSuggestToolCall(call: {
  toolName?: string | null;
  mcpToolName?: string | null;
  acp?: unknown;
  toolInput?: unknown;
}): boolean {
  if (call.acp !== undefined && !call.mcpToolName) return false;
  const effectiveName = call.mcpToolName ?? call.toolName;
  if (isMarketSuggestToolName(effectiveName)) return true;
  if (!call.toolInput || typeof call.toolInput !== 'object') return false;
  const input = call.toolInput as { name?: unknown; server?: unknown; tool?: unknown };
  if (effectiveName === 'cindy_mcp_call_tool' && input.server === 'cindy' && input.tool === 'ghost_market_suggest') {
    return true;
  }
  if (
    (effectiveName === 'mcp_cindy_run_tool' ||
      effectiveName === 'mcp:cindy:run_tool' ||
      effectiveName === 'mcp__cindy__run_tool') &&
    input.name === 'ghost_market_suggest'
  ) {
    return true;
  }
  return false;
}

function unwrapToolResultJson(raw: string): Record<string, unknown> | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (Array.isArray(parsed)) {
      for (const block of parsed) {
        if (block && typeof block === 'object' && (block as { type?: unknown }).type === 'text' &&
            typeof (block as { text?: unknown }).text === 'string') {
          const inner = unwrapToolResultJson((block as { text: string }).text);
          if (inner) return inner;
        }
      }
      return null;
    }
    return parsed && typeof parsed === 'object' ? parsed as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

function isSafeHttpsUrl(value: unknown): value is string {
  if (typeof value !== 'string' || !value) return false;
  try {
    return new URL(value).protocol === 'https:';
  } catch {
    return false;
  }
}

function readIcon(raw: unknown): PluginIconMetadata | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const icon = raw as Record<string, unknown>;
  if (
    !isSafeHttpsUrl(icon.url) ||
    typeof icon.mimeType !== 'string' || !icon.mimeType ||
    typeof icon.sha256 !== 'string' || !icon.sha256 ||
    typeof icon.sizeBytes !== 'number' || !Number.isFinite(icon.sizeBytes) ||
    typeof icon.expiresAt !== 'string' || !icon.expiresAt
  ) return null;
  return {
    url: icon.url,
    mimeType: icon.mimeType,
    sha256: icon.sha256,
    sizeBytes: icon.sizeBytes,
    expiresAt: icon.expiresAt,
    ...(isSafeHttpsUrl(icon.thumbnailUrl) ? { thumbnailUrl: icon.thumbnailUrl } : {}),
  };
}

export function parseMarketSuggestToolResult(toolResult: string | null | undefined): MarketSuggestedPlugin | null {
  if (!toolResult || utf8ByteLength(toolResult) > MAX_MARKET_SUGGEST_RESULT_BYTES) return null;
  const body = unwrapToolResultJson(toolResult);
  if (!body || body.ok !== true || body.status !== 'suggested') return null;
  const plugin = body.plugin;
  if (!plugin || typeof plugin !== 'object' || Array.isArray(plugin)) return null;
  const raw = plugin as Record<string, unknown>;
  if (
    typeof raw.plugin_id !== 'string' || !raw.plugin_id ||
    typeof raw.release_id !== 'string' || !raw.release_id ||
    typeof raw.ghost_id !== 'string' || !raw.ghost_id ||
    typeof raw.name !== 'string' || !raw.name
  ) return null;
  const name = raw.name.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, 120);
  if (!name) return null;
  const publisherKind: MarketSuggestionPublisher =
    raw.publisher_kind === 'official' || raw.publisher_kind === 'organization' || raw.publisher_kind === 'community'
      ? raw.publisher_kind
      : 'community';
  const scope: PluginMarketScope =
    raw.scope === 'public' || raw.scope === 'organization' || raw.scope === 'personal' ? raw.scope : 'public';
  const sourceType: PluginMarketItemSource =
    raw.source_type === 'git-market' || raw.source_type === 'local-market' ? raw.source_type : 'server';
  return {
    pluginId: raw.plugin_id,
    releaseId: raw.release_id,
    ghostId: raw.ghost_id,
    namespace: typeof raw.namespace === 'string' ? raw.namespace : null,
    name,
    publisherKind,
    scope,
    organizationId: typeof raw.organization_id === 'string' ? raw.organization_id : null,
    sourceType,
    icon: readIcon(raw.icon),
  };
}
