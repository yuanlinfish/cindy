import { describe, expect, it, vi } from 'vitest';
import { createPluginMarketAgentTools } from '../agentTools.js';
import type { PluginMarketDetail, PluginMarketPage } from '../../../shared/pluginMarket.js';
import type { InstalledGhost } from '../../../shared/ghost.js';
import { ServerApiError } from '../../serverApiClient.desktop.js';
import { throwIpcError } from '../../utils/ipcValidate.js';
import type { PluginMarketInstallContext } from '../service.js';

function harness(ghostId = 'mail-suite', name = 'Google Gmail') {
  const detail: PluginMarketDetail = {
    pluginId: 'catalog-id', ghostId, name, description: 'Read mail and connect accounts',
    author: 'Publisher', scope: 'public', organizationId: null, defaultInstall: false,
    releaseId: 'release-1', version: '1.0.0', publishedAt: '', icon: null,
    installState: 'not-installed', enabled: null, sourceType: 'server', sourceMarketName: null,
    manifest: { schemaVersion: 3, id: ghostId, name, kind: 'chip', version: '1.0.0', entry: 'main.js' },
  };
  const snapshot: PluginMarketPage = {
    items: [detail], unavailableReason: null, customSourceNames: [], unavailableCustomSourceNames: [],
    nextCursor: null, counts: null,
  };
  const previous = {
    manifest: { ...detail.manifest, version: '0.9.0' },
    namespace: null, namespaceState: 'confirmed',
    approval: { state: 'approved', revision: '12345678-1234-4234-8234-123456789012' },
  } as const;
  const state = { installed: false, enabled: true, errorCode: null as string | null, current: true };
  const assertCurrent = vi.fn(() => {
    if (!state.current) throwIpcError('PERMISSION_DENIED', 'scope changed');
  });
  const release = vi.fn();
  const consentPrompt = vi.fn(async () => true);
  const market = {
    lookup: vi.fn(async () => snapshot),
    query: vi.fn(async () => snapshot), detail: vi.fn(async () => detail),
    install: vi.fn(async (_id: string, _options: unknown, context: PluginMarketInstallContext) => {
      context.assertCurrent?.();
      state.installed = true;
      return { ghost: { manifest: detail.manifest, enabled: true } as InstalledGhost };
    }),
  };
  const tools = createPluginMarketAgentTools({
    market, installedState: () => ({ exists: state.installed, errorCode: state.errorCode,
      ...(state.installed ? { ghost: { ...previous, enabled: state.enabled } } : {}) }),
    loadedVersion: () => null,
    captureRead: () => assertCurrent,
    captureInstall: () => { assertCurrent(); return { assertCurrent, release, ownerGeneration: 1, consentPrompt: () => consentPrompt }; },
  });
  return { tools, market, detail, snapshot, state, release, consentPrompt };
}

describe('Agent plugin discovery and installation', () => {
  it('updates the selected installed release through the native transaction and reports observed versions', async () => {
    const h = harness();
    h.detail.namespace = null;
    h.detail.installState = 'update-available';
    h.state.installed = true;
    const request = { pluginId: 'catalog-id', releaseId: 'release-1', ghostId: 'mail-suite', namespace: null };
    expect(await h.tools.update(request)).toMatchObject({
      ok: true, status: 'updated', previous_version: '0.9.0', installed_version: '1.0.0', loaded_version: null,
    });
    expect(h.market.install).toHaveBeenCalledWith('catalog-id', {
      expectedReleaseId: 'release-1', expectedManifest: h.detail.manifest,
      expectedInstalledApproval: 'approved:12345678-1234-4234-8234-123456789012', allowSourceReplacement: false,
    }, expect.objectContaining({ consent: { prompt: h.consentPrompt, initiator: 'agent' } }));
    expect(await h.tools.update({ ...request, namespace: 'other-org' }))
      .toMatchObject({ ok: false, errorCode: 'PRECONDITION_FAILED' });
    expect(h.market.install).toHaveBeenCalledOnce();
  });

  it.each([undefined, null, 'acme'])('preserves delivery namespace %s', async (namespace) => {
    const h = harness();
    if (namespace !== undefined) h.detail.namespace = namespace;
    const result = await h.tools.search('gmail');
    const item = (result.items as Array<Record<string, unknown>>)[0];
    expect('namespace' in item).toBe(namespace !== undefined);
    expect(item.namespace).toBe(namespace);
  });

  it('passes through publisher and capability signals and omits absent optional metadata', async () => {
    const h = harness();
    const [legacy] = (await h.tools.search('calendar events')).items as Record<string, unknown>[];
    expect(legacy).toMatchObject({
      publisher_kind: null, enabled: null, availability: 'not-installed',
    });
    expect(legacy).not.toHaveProperty('organization_adopted');
    expect(legacy).not.toHaveProperty('market_category');
    expect(legacy).not.toHaveProperty('when_to_use');
    const whenToUse = '读'.repeat(300);
    Object.assign(h.detail, { publisherKind: 'personal', organizationAdopted: true, marketCategory: 'productivity', whenToUse });
    expect(await h.tools.search('calendar events')).toMatchObject({ items: [{
      publisher_kind: 'personal', organization_adopted: true,
      market_category: 'productivity', when_to_use: whenToUse,
    }] });
  });

  it('prefers live enabled state and does not reinstall a disabled plugin', async () => {
    const h = harness();
    h.detail.enabled = true;
    h.state.installed = true;
    h.state.enabled = false;
    expect(await h.tools.search('calendar events')).toMatchObject({ items: [{
      installed: true, enabled: false, availability: 'disabled',
    }] });
    expect(await h.tools.install({ pluginId: 'catalog-id', releaseId: 'release-1' })).toMatchObject({
      status: 'already-installed', plugin: { enabled: false, availability: 'disabled' },
    });
    expect(h.market.install).not.toHaveBeenCalled();
    h.state.errorCode = 'GHOST_DISABLED_IN_WORKDIR';
    expect(await h.tools.search('calendar events')).toMatchObject({ items: [{
      enabled: false, availability: 'GHOST_DISABLED_IN_WORKDIR',
    }] });
  });

  it.each([['mail-suite', 'Google Gmail', 'gmail'], ['image-studio', 'Image creation', 'image']])(
    'discovers and installs %s through the same catalog contract', async (id, name, query) => {
      const h = harness(id, name);
      expect(await h.tools.search(query)).toMatchObject({ ok: true, complete: true, items: [{ ghost_id: id, plugin_id: 'catalog-id', release_id: 'release-1', installed: false }] });
      expect(h.market.query).toHaveBeenCalledWith({ query, limit: 20, counts: false });
      expect(h.market.install).not.toHaveBeenCalled();
      expect(await h.tools.install({ pluginId: 'catalog-id', releaseId: 'release-1' })).toMatchObject({ ok: true, status: 'installed', ghost_id: id });
      expect(h.market.install).toHaveBeenCalledWith('catalog-id', { expectedReleaseId: 'release-1', expectedManifest: h.detail.manifest, allowSourceReplacement: false }, {
        consent: { prompt: h.consentPrompt, initiator: 'agent' },
        installSource: 'agent_recommendation',
        assertCurrent: expect.any(Function),
      });
      expect(h.release).toHaveBeenCalledOnce();
    },
  );

  it('returns the committed namespace for a namespaced install', async () => {
    const h = harness();
    h.market.install.mockResolvedValue({
      ghost: { manifest: h.detail.manifest, enabled: true, namespace: 'acme' } as InstalledGhost,
    });
    expect(await h.tools.install({ pluginId: 'catalog-id', releaseId: 'release-1' }))
      .toMatchObject({ ok: true, status: 'installed', ghost_id: 'mail-suite', namespace: 'acme' });
  });

  it.each([null, 'GHOST_ASLEEP', 'GHOST_DISABLED_IN_WORKDIR', 'GHOST_NOT_FOUND'])('preserves an existing installation and reports %s', async (errorCode) => {
    const h = harness(); h.state.installed = true; h.state.errorCode = errorCode;
    expect(await h.tools.install({ pluginId: 'catalog-id', releaseId: 'release-1' })).toMatchObject({ status: 'already-installed', plugin: { installed: true, availability: errorCode ?? 'available' } });
    expect(h.market.install).not.toHaveBeenCalled();
  });

  it('does not call an organization-only outage a complete catalog', async () => {
    const h = harness();
    h.snapshot.organizationAccessError = 'PLUGIN_NAMESPACE_CLIENT_REQUIRED';
    expect(await h.tools.search('gmail')).toMatchObject({
      ok: true,
      complete: false,
      unavailable_sources: ['organization'],
    });
  });

  it.each([
    ['PLUGIN_NAMESPACE_CLIENT_REQUIRED', 'update Cindy'],
    ['PLUGIN_ORGANIZATION_CONTEXT_UNAVAILABLE', 'Retry later'],
    ['PLUGIN_LIST_CHANGED', 'Retry later'],
    ['PLUGIN_NAMESPACE_CONFIG_REQUIRED', 'Do not retry repeatedly'],
  ] as const)('returns %s from a market install failure', async (code, guidance) => {
    const h = harness();
    h.market.detail.mockRejectedValue(new ServerApiError(code, code === 'PLUGIN_ORGANIZATION_CONTEXT_UNAVAILABLE' ? 503 : 409, 'secret-plugin-id'));
    const result = await h.tools.install({ pluginId: 'catalog-id', releaseId: 'release-1' });
    expect(result).toMatchObject({ ok: false, errorCode: code });
    expect(String(result.message)).toContain(guidance);
    expect(JSON.stringify(result)).not.toContain('secret-plugin-id');
    expect(h.release).toHaveBeenCalledOnce();
  });

  it('keeps the guidance when the service reports a catalog-level organization outage', async () => {
    const h = harness();
    h.market.install.mockImplementation(async () =>
      throwIpcError('PLUGIN_ORGANIZATION_CONTEXT_UNAVAILABLE', 'Organization plugin catalog is unavailable'));
    const result = await h.tools.install({ pluginId: 'catalog-id', releaseId: 'release-1' });
    expect(result).toMatchObject({ ok: false, errorCode: 'PLUGIN_ORGANIZATION_CONTEXT_UNAVAILABLE' });
    expect(String(result.message)).toContain('Retry later');
    expect(h.release).toHaveBeenCalledOnce();
  });

  it('keeps an ordinary install failure unavailable', async () => {
    const h = harness();
    h.market.install.mockRejectedValue(new Error('disk failed'));
    expect(await h.tools.install({ pluginId: 'catalog-id', releaseId: 'release-1' })).toMatchObject({
      ok: false,
      errorCode: 'INSTALL_UNAVAILABLE',
    });
  });

  it('distinguishes unavailable sources from an exhaustive empty result without leaking errors', async () => {
    const h = harness(); h.snapshot.items = [];
    h.snapshot.unavailableReason = '/private/credentials?token=secret';
    h.snapshot.unavailableCustomSourceNames = ['private-market'];
    const result = await h.tools.search('image');
    expect(result).toMatchObject({ ok: true, items: [], complete: false, unavailable_sources: ['server', 'custom'] });
    expect(JSON.stringify(result)).not.toContain('secret');
  });

  it('rejects an account switch during discovery before returning old account metadata', async () => {
    const h = harness(); h.market.query.mockImplementation(async () => { h.state.current = false; return h.snapshot; });
    await expect(h.tools.search('gmail')).rejects.toThrow();
  });

  it('rejects a changed release without downloading anything', async () => {
    const h = harness();
    expect(await h.tools.install({ pluginId: 'catalog-id', releaseId: 'old-release' })).toMatchObject({ ok: false, errorCode: 'PRECONDITION_FAILED' });
    expect(h.market.install).not.toHaveBeenCalled(); expect(h.release).toHaveBeenCalledOnce();
  });

  it.each(['scope', 'concurrent-install'])('checks %s again at package placement', async (change) => {
    const h = harness();
    h.market.install.mockImplementation(async (_id, _options, context) => {
      if (change === 'scope') h.state.current = false; else h.state.installed = true;
      context.assertCurrent?.(); throw new Error('should never reach placement');
    });
    expect(await h.tools.install({ pluginId: 'catalog-id', releaseId: 'release-1' })).toMatchObject({ ok: false, errorCode: change === 'scope' ? 'PERMISSION_DENIED' : 'PRECONDITION_FAILED' });
    expect(h.release).toHaveBeenCalledOnce();
  });

  it('keeps one live offer and releases it after a declined installation', async () => {
    const h = harness();
    let decline!: () => void;
    const decision = new Promise<void>(resolve => { decline = resolve; });
    h.market.install.mockImplementationOnce(async () => {
      await decision;
      return throwIpcError('MUTATION_CANCELLED', 'declined');
    });
    const request = { pluginId: 'catalog-id', releaseId: 'release-1' };
    const first = h.tools.install(request);
    expect(await h.tools.install(request)).toMatchObject({ ok: false, errorCode: 'INSTALL_IN_PROGRESS' });
    expect(h.market.install).toHaveBeenCalledOnce();
    decline();
    expect(await first).toMatchObject({ errorCode: 'MUTATION_CANCELLED' });
    expect(await h.tools.install(request)).toMatchObject({ status: 'installed' });
  });

  it('tells the Agent not to retry when the user declines the install confirmation', async () => {
    const h = harness();
    h.market.install.mockImplementation(async () => throwIpcError('MUTATION_CANCELLED', '用户取消了插件安装'));
    const result = await h.tools.install({ pluginId: 'catalog-id', releaseId: 'release-1' });
    expect(result).toMatchObject({ ok: false, errorCode: 'MUTATION_CANCELLED' });
    expect(String(result.message)).toMatch(/Do not retry/);
    expect(h.state.installed).toBe(false);
    expect(h.release).toHaveBeenCalledOnce();
  });

  it('does not leak service errors or claim connection success after installation fails', async () => {
    const h = harness(); h.market.install.mockRejectedValue(new Error('private-token'));
    const result = await h.tools.install({ pluginId: 'catalog-id', releaseId: 'release-1' });
    expect(result).toMatchObject({ ok: false, errorCode: 'INSTALL_UNAVAILABLE' });
    expect(JSON.stringify(result)).not.toContain('private-token'); expect(h.release).toHaveBeenCalledOnce();
  });

  it('reports a committed installation even if the task ends before the service returns', async () => {
    const h = harness();
    const install = h.market.install.getMockImplementation()!;
    h.market.install.mockImplementation(async (...args) => {
      const result = await install(...args);
      h.state.current = false;
      return result;
    });
    expect(await h.tools.install({ pluginId: 'catalog-id', releaseId: 'release-1' }))
      .toMatchObject({ ok: true, status: 'installed', ghost_id: 'mail-suite' });
    expect(h.state.installed).toBe(true);
    expect(h.release).toHaveBeenCalledOnce();
  });

  it('returns a read-only plugin detail suggestion from recent search cache and enforces session + 24h cooldown', async () => {
    const cooldownKeys = new Set<string>();
    const h = harness();
    const tools = createPluginMarketAgentTools({
      market: h.market,
      installedState: () => ({ exists: h.state.installed, errorCode: h.state.errorCode }),
      loadedVersion: () => null,
      captureRead: () => () => {},
      captureInstall: () => ({ assertCurrent: () => {}, release: h.release, ownerGeneration: 1, consentPrompt: () => h.consentPrompt }),
      cooldown: {
        cooling: async (key) => cooldownKeys.has(key),
        record: async (key) => { cooldownKeys.add(key); },
      },
    });
    await tools.search('mail');
    const first = await tools.suggest({ pluginId: 'catalog-id', releaseId: 'release-1' });
    expect(first).toMatchObject({
      ok: true,
      status: 'suggested',
      plugin: {
        plugin_id: 'catalog-id',
        release_id: 'release-1',
        ghost_id: 'mail-suite',
        name: 'Google Gmail',
      },
    });
    expect(h.market.detail).not.toHaveBeenCalled();
    expect(h.market.install).not.toHaveBeenCalled();
    expect(cooldownKeys.has(JSON.stringify([null, 'mail-suite']))).toBe(true);

    const repeat = await tools.suggest({ pluginId: 'catalog-id', releaseId: 'release-1' });
    expect(repeat).toMatchObject({ ok: true, status: 'suppressed_cooldown' });
  });

  it('short-circuits suggest when plugin is already installed, disabled, or mismatched while allowing distinct plugins without a session cap', async () => {
    const h = harness();
    h.state.installed = true;
    h.state.enabled = true;
    expect(await h.tools.suggest({ pluginId: 'catalog-id', releaseId: 'release-1' }))
      .toMatchObject({ ok: true, status: 'already_installed' });

    h.state.enabled = false;
    expect(await h.tools.suggest({ pluginId: 'catalog-id', releaseId: 'release-1' }))
      .toMatchObject({ ok: true, status: 'disabled' });

    h.state.installed = false;
    expect(await h.tools.suggest({ pluginId: 'catalog-id', releaseId: 'wrong-release' }))
      .toMatchObject({ ok: true, status: 'unavailable' });

    const secondItem = { ...h.detail, pluginId: 'p2', ghostId: 'g2', releaseId: 'r2', name: 'P2' };
    const thirdItem = { ...h.detail, pluginId: 'p3', ghostId: 'g3', releaseId: 'r3', name: 'P3' };
    h.snapshot.items = [h.detail, secondItem, thirdItem];
    await h.tools.search('tools');
    expect(await h.tools.suggest({ pluginId: 'catalog-id', releaseId: 'release-1' })).toMatchObject({ status: 'suggested' });
    expect(await h.tools.suggest({ pluginId: 'p2', releaseId: 'r2' })).toMatchObject({ status: 'suggested' });
    expect(await h.tools.suggest({ pluginId: 'p3', releaseId: 'r3' })).toMatchObject({ status: 'suggested' });
    expect(await h.tools.suggest({ pluginId: 'p3', releaseId: 'r3' })).toMatchObject({ status: 'suppressed_cooldown' });
  });

  it('atomically serializes concurrent suggest calls, honors abort during detail, and preserves 201+ unexpired cooldowns + persistent session dedupe', async () => {
    const { mkdtemp, rm } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const { createMarketSuggestionCooldownStore, MARKET_SUGGESTION_COOLDOWN_MS } = await import('../marketSuggestionCooldownStoreCore.js');
    const dir = await mkdtemp(join(tmpdir(), 'cindy-cooldown-'));
    try {
      let now = 1_000_000;
      const storeFactory = createMarketSuggestionCooldownStore(() => now);
      const file = join(dir, 'cooldown.json');
      const store = await storeFactory('acct-1', file);

      for (let i = 0; i < 205; i += 1) {
        await store.commit(JSON.stringify([null, `bulk-${i}`]));
      }
      expect(store.cooling(JSON.stringify([null, 'bulk-0']))).toBe(true);

      const h = harness();
      let resolveDetail!: (value: typeof h.detail) => void;
      h.market.detail.mockImplementation(() => new Promise((resolve) => { resolveDetail = resolve; }));
      const makeTools = () => createPluginMarketAgentTools({
        market: h.market,
        installedState: () => ({ exists: false, errorCode: null }),
        loadedVersion: () => null,
        captureRead: () => () => {},
        captureInstall: () => ({ assertCurrent: () => {}, release: h.release, ownerGeneration: 1, consentPrompt: () => h.consentPrompt }),
        cooldown: {
          cooling: async (id, sid) => store.cooling(id, sid),
          record: async (id, sid) => store.commit(id, sid),
          claim: async (id, sid) => {
            const lease = store.claim(id, sid);
            return lease ? { status: 'claimed' as const, lease } : { status: 'suppressed' as const };
          },
        },
      });

      const abort = new AbortController();
      const toolsA = makeTools();
      const abortedPromise = toolsA.suggest({ pluginId: 'catalog-id', releaseId: 'release-1' }, { sessionId: 'sess-abort', signal: abort.signal, scopeKey: 'acct-1' });
      abort.abort();
      resolveDetail(h.detail);
      expect(await abortedPromise).toMatchObject({ ok: true, status: 'unavailable' });
      expect(store.cooling(JSON.stringify([null, 'mail-suite']), 'sess-abort')).toBe(false);

      h.market.detail.mockResolvedValue(h.detail);
      const toolsB = makeTools();
      const [r1, r2] = await Promise.all([
        toolsB.suggest({ pluginId: 'catalog-id', releaseId: 'release-1' }, { sessionId: 'sess-1', scopeKey: 'acct-1' }),
        toolsB.suggest({ pluginId: 'catalog-id', releaseId: 'release-1' }, { sessionId: 'sess-1', scopeKey: 'acct-1' }),
      ]);
      expect([r1.status, r2.status].sort()).toEqual(['suggested', 'suppressed_cooldown']);

      now += MARKET_SUGGESTION_COOLDOWN_MS + 1;
      const reloadedFactory = createMarketSuggestionCooldownStore(() => now);
      const reloadedStore = await reloadedFactory('acct-1', file);
      expect(reloadedStore.cooling(JSON.stringify([null, 'mail-suite']), 'sess-1')).toBe(true);
      expect(reloadedStore.cooling(JSON.stringify([null, 'mail-suite']), 'sess-2')).toBe(false);

      const fileB = join(dir, 'cooldown-b.json');
      const storeA = await reloadedFactory('acct-a', join(dir, 'cooldown-a.json'));
      const storeB = await reloadedFactory('acct-b', fileB);
      const idKey = JSON.stringify([null, 'mail-suite']);
      await storeB.commit(idKey, 'sess-b');
      let activeAccount: 'a' | 'b' = 'a';
      const switchTools = createPluginMarketAgentTools({
        market: h.market,
        installedState: () => ({ exists: false, errorCode: null }),
        loadedVersion: () => null,
        captureRead: () => () => {},
        captureInstall: () => ({ assertCurrent: () => {}, release: h.release, ownerGeneration: 1, consentPrompt: () => h.consentPrompt }),
      });
      const switchedResult = await switchTools.suggest(
        { pluginId: 'catalog-id', releaseId: 'release-1' },
        {
          sessionId: 'sess-a',
          scopeKey: 'acct-a',
          isCurrent: () => activeAccount === 'a',
          claimCooldown: async (id, sid) => {
            const boundLease = storeA.claim(id, sid);
            if (!boundLease) return { status: 'suppressed' as const };
            return {
              status: 'claimed' as const,
              lease: {
                commit: async () => {
                  await boundLease.commit();
                  activeAccount = 'b';
                },
                release: () => boundLease.release(),
                rollback: () => boundLease.rollback(),
              },
            };
          },
        },
      );
      expect(switchedResult).toMatchObject({ ok: true, status: 'unavailable' });
      expect(storeA.cooling(idKey, 'sess-a')).toBe(false);
      expect(storeB.cooling(idKey, 'sess-b')).toBe(true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
