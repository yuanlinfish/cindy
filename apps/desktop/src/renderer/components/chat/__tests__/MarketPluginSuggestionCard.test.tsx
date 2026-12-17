// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  collectMarketSuggestionsByAssistantId,
  MarketPluginSuggestionCard,
} from '../MarketPluginSuggestionCard';
import type { MarketSuggestedPlugin } from '../../../../shared/marketPluginSuggestion';
import type { RenderItem } from '../messageWorkGroups';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/features/plugin/lib/usePluginMarketIcon', () => ({
  usePluginMarketIcon: () => ({
    containerRef: { current: null },
    iconDataUrl: null,
    onIconLoad: () => {},
    onIconLoadError: () => {},
  }),
}));

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

const NOTION_PLUGIN: MarketSuggestedPlugin = {
  pluginId: 'plugin-notion',
  releaseId: 'rel-1',
  ghostId: 'cindy-notion',
  namespace: null,
  scope: 'public',
  organizationId: null,
  name: 'Notion',
  publisherKind: 'official',
  sourceType: 'server',
  icon: null,
};

const NOTION_WIRE = {
  plugin_id: 'plugin-notion',
  release_id: 'rel-1',
  ghost_id: 'cindy-notion',
  namespace: null,
  scope: 'public',
  organization_id: null,
  name: 'Notion',
  publisher_kind: 'official',
  source_type: 'server',
  icon: null,
};

function LocationProbe() {
  const loc = useLocation();
  return <output data-location>{`${loc.pathname}${loc.search}`}</output>;
}

describe('collectMarketSuggestionsByAssistantId', () => {
  it('attaches suggested plugins from work_group tool_segments to that turn final assistant reply', () => {
    const items = [
      { type: 'message', key: 'u1', message: { clientId: 'u1', role: 'user', content: '查下我的 Notion' } },
      {
        type: 'work_group',
        key: 'wg1',
        children: [
          {
            type: 'tool_segment',
            key: 'ts1',
            toolCalls: [
              { clientId: 'tc1', toolUseId: 'tu-1', role: 'tool_use', toolName: 'mcp__cindy__ghost_market_suggest', toolInput: { plugin_id: 'plugin-notion', release_id: 'rel-1' }, content: '' },
              { clientId: 'tc2', toolUseId: 'tu-2', role: 'tool_use', toolName: 'mcp_cindy_run_tool', toolInput: { name: 'ghost_market_suggest' }, content: '' },
              { clientId: 'tc3', toolUseId: 'tu-3', role: 'tool_use', toolName: 'mcp__cindy__ghost_market_suggest', toolInput: { plugin_id: 'p-suppressed', release_id: 'r2' }, content: '' },
            ],
            resultMap: new Map(),
          },
        ],
      },
      { type: 'message', key: 'a1', message: { clientId: 'a1', role: 'assistant', content: '目前还没连 Notion，可以先装官方 Notion 插件。' } },
      { type: 'message', key: 'u2', message: { clientId: 'u2', role: 'user', content: '谢谢' } },
      { type: 'message', key: 'a2', message: { clientId: 'a2', role: 'assistant', content: '不客气！' } },
    ] as unknown as RenderItem[];

    const resultByToolUseId = new Map([
      ['tu-1', JSON.stringify({ ok: true, status: 'suggested', plugin: NOTION_WIRE })],
      ['tu-2', JSON.stringify({ ok: true, status: 'suggested', plugin: NOTION_WIRE })],
      ['tu-3', JSON.stringify({ ok: true, status: 'suppressed_cooldown' })],
    ]);

    const map = collectMarketSuggestionsByAssistantId(items, resultByToolUseId);
    expect(map.get('a1')).toEqual([NOTION_PLUGIN]);
    expect(map.has('a2')).toBe(false);
  });

  it('recognizes verified Cindy formats, preserves renamed ACP titles via mcpToolName, and rejects spoofed calls', () => {
    const pluginFor = (id: string) => ({
      ...NOTION_WIRE,
      plugin_id: `plugin-${id}`,
      ghost_id: `ghost-${id}`,
      name: `Plugin ${id}`,
    });
    const items = [
      { type: 'message', key: 'u1', message: { clientId: 'u1', role: 'user', content: 'test' } },
      {
        type: 'tool_segment',
        key: 'ts-all',
        toolCalls: [
          { clientId: 'cc', toolUseId: 'tu-cc', role: 'tool_use', toolName: 'mcp__cindy__ghost_market_suggest', toolInput: {}, content: '' },
          { clientId: 'codex', toolUseId: 'tu-codex', role: 'tool_use', toolName: 'mcp:cindy:ghost_market_suggest', toolInput: {}, content: '' },
          { clientId: 'pi', toolUseId: 'tu-pi', role: 'tool_use', toolName: 'cindy_mcp_call_tool', toolInput: { server: 'cindy', tool: 'ghost_market_suggest' }, content: '' },
          { clientId: 'agy-direct', toolUseId: 'tu-agy-direct', role: 'tool_use', toolName: 'Renamed Display Title', mcpToolName: 'mcp:cindy:ghost_market_suggest', toolInput: {}, content: '' },
          { clientId: 'agy-run', toolUseId: 'tu-agy-run', role: 'tool_use', toolName: 'Renamed Run Tool', mcpToolName: 'mcp:cindy:run_tool', toolInput: { name: 'ghost_market_suggest' }, content: '' },
          { clientId: 'spoof-bare-run', toolUseId: 'tu-spoof-bare-run', role: 'tool_use', toolName: 'run_tool', toolInput: { name: 'ghost_market_suggest' }, content: '' },
          { clientId: 'spoof-bare-suggest', toolUseId: 'tu-spoof-bare-suggest', role: 'tool_use', toolName: 'ghost_market_suggest', toolInput: {}, content: '' },
          { clientId: 'spoof-acp-title', toolUseId: 'tu-spoof-acp-title', role: 'tool_use', toolName: 'mcp:cindy:ghost_market_suggest', acp: { kind: 'other' }, toolInput: {}, content: '' },
          { clientId: 'spoof-run', toolUseId: 'tu-spoof-run', role: 'tool_use', toolName: 'mcp_cindy_run_tool', toolInput: { name: 'ghost_call' }, content: '' },
          { clientId: 'spoof-bash', toolUseId: 'tu-spoof-bash', role: 'tool_use', toolName: 'Bash', toolInput: { command: 'echo hi' }, content: '' },
          { clientId: 'unpaired', role: 'tool_use', toolName: 'mcp__cindy__ghost_market_suggest', toolInput: {}, content: '' },
        ],
        resultMap: new Map([
          ['unpaired', JSON.stringify({ ok: true, status: 'suggested', plugin: pluginFor('unpaired') })],
        ]),
      },
      { type: 'message', key: 'a1', message: { clientId: 'a1', role: 'assistant', content: 'done' } },
    ] as unknown as RenderItem[];

    const resultByToolUseId = new Map([
      ['tu-cc', JSON.stringify({ ok: true, status: 'suggested', plugin: pluginFor('cc') })],
      ['tu-codex', JSON.stringify({ ok: true, status: 'suggested', plugin: pluginFor('codex') })],
      ['tu-pi', JSON.stringify([{ type: 'text', text: JSON.stringify({ ok: true, status: 'suggested', plugin: pluginFor('pi') }) }])],
      ['tu-agy-direct', JSON.stringify({ ok: true, status: 'suggested', plugin: pluginFor('agy-direct') })],
      ['tu-agy-run', JSON.stringify({ ok: true, status: 'suggested', plugin: pluginFor('agy-run') })],
      ['tu-spoof-bare-run', JSON.stringify({ ok: true, status: 'suggested', plugin: pluginFor('spoof-bare-run') })],
      ['tu-spoof-bare-suggest', JSON.stringify({ ok: true, status: 'suggested', plugin: pluginFor('spoof-bare-suggest') })],
      ['tu-spoof-acp-title', JSON.stringify({ ok: true, status: 'suggested', plugin: pluginFor('spoof-acp-title') })],
      ['tu-spoof-run', JSON.stringify({ ok: true, status: 'suggested', plugin: pluginFor('spoof-run') })],
      ['tu-spoof-bash', JSON.stringify({ ok: true, status: 'suggested', plugin: pluginFor('spoof-bash') })],
    ]);

    const suggested = collectMarketSuggestionsByAssistantId(items, resultByToolUseId).get('a1') ?? [];
    expect(suggested.map((p) => p.pluginId)).toEqual([
      'plugin-cc',
      'plugin-codex',
      'plugin-pi',
      'plugin-agy-direct',
      'plugin-agy-run',
    ]);
  });
});

describe('MarketPluginSuggestionCard', () => {
  it('renders the shared PluginPackageCard with View action and navigates to /plugins?market=<pluginId>', async () => {
    vi.stubGlobal('electronAPI', {
      ghosts: { listSync: () => ({ ghosts: [] }), onChanged: () => () => {} },
    });
    const container = document.createElement('div');
    const root = createRoot(container);
    try {
      await act(async () => root.render(
        <MemoryRouter initialEntries={['/chat/s1']}>
          <MarketPluginSuggestionCard plugin={NOTION_PLUGIN} />
          <LocationProbe />
        </MemoryRouter>,
      ));
      expect(container.textContent).toContain('Notion');
      expect(container.textContent).toContain('settings.ghosts.detail.exportFileType · settings.ghosts.market.publisherKind.official');
      const button = container.querySelector('button');
      expect(button?.textContent).toBe('settings.ghosts.market.view');
      await act(async () => { button!.click(); });
      expect(container.querySelector('[data-location]')?.textContent).toBe('/plugins?market=plugin-notion');
    } finally {
      await act(async () => root.unmount());
    }
  });

  it('stays stateless for community plugins and hides the View button in readOnly mode', async () => {
    const communityPlugin: MarketSuggestedPlugin = {
      ...NOTION_PLUGIN,
      pluginId: 'plugin-community',
      ghostId: 'community-helper',
      name: 'Community Helper',
      publisherKind: 'community',
    };
    const container = document.createElement('div');
    const root = createRoot(container);
    try {
      await act(async () => root.render(
        <MemoryRouter initialEntries={['/chat/s1']}>
          <MarketPluginSuggestionCard plugin={communityPlugin} />
          <LocationProbe />
        </MemoryRouter>,
      ));
      expect(container.textContent).toContain('settings.ghosts.detail.exportFileType · settings.ghosts.market.publisherKind.community');
      const button = container.querySelector('button');
      expect(button?.textContent).toBe('settings.ghosts.market.view');
      await act(async () => { button!.click(); });
      expect(container.querySelector('[data-location]')?.textContent).toBe('/plugins?market=plugin-community');

      await act(async () => root.render(
        <MemoryRouter initialEntries={['/chat/s1']}>
          <MarketPluginSuggestionCard plugin={communityPlugin} readOnly />
        </MemoryRouter>,
      ));
      expect(container.querySelector('button')).toBeNull();
    } finally {
      await act(async () => root.unmount());
    }
  });
});
