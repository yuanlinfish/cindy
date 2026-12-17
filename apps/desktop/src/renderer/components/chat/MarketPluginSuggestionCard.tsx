import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';
import { GhostPluginIcon } from '@/features/plugin/GhostPluginIcon';
import { usePluginMarketIcon } from '@/features/plugin/lib/usePluginMarketIcon';
import {
  isMarketSuggestToolCall,
  parseMarketSuggestToolResult,
  type MarketSuggestedPlugin,
  type MarketSuggestionPublisher,
} from '../../../shared/marketPluginSuggestion';
import type { RenderItem, ToolSegmentRenderItem } from './messageWorkGroups';
import { PluginPackageCard } from './GeneratedPluginPackage';

type WorkGroupRenderItem = Extract<RenderItem, { type: 'work_group' }>;

function publisherLabelKey(publisherKind: MarketSuggestionPublisher): string {
  switch (publisherKind) {
    case 'official':
      return 'settings.ghosts.market.publisherKind.official';
    case 'organization':
      return 'settings.ghosts.market.scope.organization';
    case 'community':
      return 'settings.ghosts.market.publisherKind.community';
  }
}

export function collectMarketSuggestionsByAssistantId(
  items: readonly RenderItem[],
  resultByToolUseId: ReadonlyMap<string, string>,
): Map<string, MarketSuggestedPlugin[]> {
  const byAssistant = new Map<string, MarketSuggestedPlugin[]>();
  let pending: MarketSuggestedPlugin[] = [];
  const seen = new Set<string>();
  let lastAssistantId: string | null = null;

  const flush = () => {
    if (pending.length > 0 && lastAssistantId) {
      byAssistant.set(lastAssistantId, pending);
    }
    pending = [];
    seen.clear();
    lastAssistantId = null;
  };

  const record = (rawResult: string | undefined) => {
    const parsed = parseMarketSuggestToolResult(rawResult);
    if (!parsed || seen.has(parsed.pluginId)) return;
    seen.add(parsed.pluginId);
    pending.push(parsed);
  };

  const inspectToolCall = (call: {
    toolName?: string;
    mcpToolName?: string;
    acp?: unknown;
    toolInput?: unknown;
    toolUseId?: string;
  }) => {
    if (!isMarketSuggestToolCall(call)) return;
    if (typeof call.toolUseId !== 'string' || call.toolUseId.length === 0) return;
    record(resultByToolUseId.get(call.toolUseId));
  };

  const scanToolSegment = (seg: ToolSegmentRenderItem) => {
    for (const call of seg.toolCalls) {
      inspectToolCall(call);
    }
  };

  const scanWorkGroup = (group: WorkGroupRenderItem) => {
    for (const child of group.children) {
      if (child.type === 'tool_segment') scanToolSegment(child);
      else if (child.type === 'work_group') scanWorkGroup(child);
    }
  };

  for (const item of items) {
    if (item.type === 'message') {
      const msg = item.message;
      if ((msg.role === 'user' && !msg.isSyntheticTrigger) || msg.systemCardType === 'compact') {
        flush();
        continue;
      }
      if (msg.role === 'tool_use') {
        inspectToolCall(msg);
        continue;
      }
      if (msg.role === 'assistant' && !msg.systemCardType && !msg.failedSamplingAttempt && msg.content.trim().length > 0) {
        lastAssistantId = msg.clientId;
      }
      continue;
    }
    if (item.type === 'tool_segment') scanToolSegment(item);
    else if (item.type === 'work_group') scanWorkGroup(item);
  }
  flush();
  return byAssistant;
}

export function MarketPluginSuggestionCard({
  plugin,
  readOnly = false,
}: {
  plugin: MarketSuggestedPlugin;
  readOnly?: boolean;
}) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const icon = usePluginMarketIcon(
    {
      pluginId: plugin.pluginId,
      sourceType: plugin.sourceType,
      icon: plugin.icon,
    },
    { deferUntilVisible: true },
  );

  const subtitle = `${t('settings.ghosts.detail.exportFileType')} · ${t(publisherLabelKey(plugin.publisherKind))}`;

  function openPluginDetail() {
    navigate(`/plugins?market=${encodeURIComponent(plugin.pluginId)}`);
  }

  return (
    <PluginPackageCard
      icon={
        <GhostPluginIcon
          size="sm"
          iconContainerRef={icon.containerRef}
          iconDataUrl={icon.iconDataUrl}
          iconId={plugin.ghostId}
          iconName={plugin.name}
          officialCatalog={plugin.publisherKind === 'official'}
          onIconLoad={icon.onIconLoad}
          onIconLoadError={() => icon.onIconLoadError()}
        />
      }
      title={plugin.name}
      subtitle={subtitle}
      subtitleTitle={subtitle}
      actionLabel={readOnly ? undefined : t('settings.ghosts.market.view')}
      onAction={readOnly ? undefined : openPluginDetail}
    />
  );
}
