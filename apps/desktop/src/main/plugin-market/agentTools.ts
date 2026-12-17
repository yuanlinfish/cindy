import type { GhostInstallConsentPrompt } from '../cindy-brain/ghostInstallConsent.js';
import type { PluginMarketService } from './service.js';
import type { PluginMarketItem } from '../../shared/pluginMarket.js';
import { marketSuggestionPublisherKind } from '../../shared/marketPluginSuggestion.js';
import { catalogItem } from './agentCatalogItem.js';
import { ghostInstallApprovalToken, type InstalledGhost } from '../../shared/ghost.js';
import { deliveryNamespaceFields } from '../../shared/pluginIdentity.js';
import { isIpcError } from '../../shared/ipc-errors.js';
import { ServerApiError } from '../serverApiClient.desktop.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import {
  isPluginMarketPassthroughErrorCode,
  type PluginMarketPassthroughErrorCode,
} from './api.js';

interface InstalledState {
  exists: boolean;
  errorCode: string | null;
  ghost?: Pick<InstalledGhost, 'manifest' | 'namespace' | 'namespaceState' | 'approval' | 'enabled'>;
}

interface MarketSelection { pluginId: string; releaseId: string }
interface UpdateTarget { ghostId: string; namespace: string | null }

export interface PluginMarketAgentDeps {
  market: Pick<PluginMarketService, 'query' | 'detail' | 'install'>;
  installedState(ghostId: string, namespace?: string | null, scope?: PluginMarketItem['scope']): InstalledState;
  loadedVersion?(ghost: InstalledGhost, current: () => boolean): string | null | Promise<string | null>;
  captureRead(): () => void;
  captureInstall(signal?: AbortSignal): {
    assertCurrent(): void;
    release(): void;
    ownerGeneration: number;
    consentPrompt(publisher: string | null): GhostInstallConsentPrompt;
  };
  cooldown?: {
    cooling(identity: string, sessionId?: string): Promise<boolean>;
    record(identity: string, sessionId?: string): Promise<void>;
    claim?(identity: string, sessionId?: string): Promise<{
      status: 'claimed';
      lease: { commit(): Promise<void>; release(): void; rollback(): Promise<void> };
    } | { status: 'suppressed' } | { status: 'unavailable' }>;
  };
}

export interface MarketSuggestOptions {
  sessionId?: string;
  signal?: AbortSignal;
  isCurrent?: () => boolean;
  scopeKey?: string;
  claimCooldown?: (identity: string, sessionId?: string) => Promise<{
    status: 'claimed';
    lease: { commit(): Promise<void>; release(): void; rollback(): Promise<void> };
  } | { status: 'suppressed' } | { status: 'unavailable' }>;
}

const pendingInstalls = new Set<string>();
const pendingSuggestions = new Set<string>();
const MAX_RECENT_SEARCH_ITEMS = 60;

export function createPluginMarketAgentTools(deps: PluginMarketAgentDeps) {
  const recentSearchItems = new Map<string, PluginMarketItem>();
  const suggestedInSession = new Map<string, Set<string>>();

  const rememberSearchItems = (items: readonly PluginMarketItem[]) => {
    for (const item of items) {
      const key = `${item.pluginId}:${item.releaseId}`;
      recentSearchItems.delete(key);
      recentSearchItems.set(key, item);
      while (recentSearchItems.size > MAX_RECENT_SEARCH_ITEMS) {
        const oldest = recentSearchItems.keys().next().value;
        if (oldest === undefined) break;
        recentSearchItems.delete(oldest);
      }
    }
  };

  const tools = {
    async search(query: string): Promise<Record<string, unknown>> {
      const assertCurrent = deps.captureRead();
      const snapshot = await deps.market.query({ query: query.trim().slice(0, 100), limit: 20, counts: false });
      assertCurrent();
      rememberSearchItems(snapshot.items);
      return {
        ok: true,
        items: snapshot.items.map(item => catalogItem(item, deps.installedState(item.ghostId, item.namespace, item.scope))),
        has_more: snapshot.nextCursor !== null,
        complete:
          !snapshot.unavailableReason &&
          !snapshot.organizationAccessError &&
          snapshot.unavailableCustomSourceNames.length === 0,
        unavailable_sources: [
          ...(snapshot.unavailableReason ? ['server'] : []),
          ...(snapshot.organizationAccessError ? ['organization'] : []),
          ...snapshot.unavailableCustomSourceNames.map(() => 'custom'),
        ],
      };
    },
    async suggest(request: MarketSelection, options?: MarketSuggestOptions): Promise<Record<string, unknown>> {
      const unavailable = () => ({
        ok: true,
        status: 'unavailable',
        hint: '当前任务上下文已失效或取消，未附带插件详情入口。',
      });
      const stillLive = () => !options?.signal?.aborted && options?.isCurrent?.() !== false;
      if (!stillLive()) return unavailable();
      const assertCurrent = deps.captureRead();
      const cacheKey = `${request.pluginId}:${request.releaseId}`;
      let item: PluginMarketItem | null = recentSearchItems.get(cacheKey) ?? null;
      if (!item) {
        try {
          const detail = await deps.market.detail(request.pluginId, { usage: 'none' });
          if (!stillLive()) return unavailable();
          assertCurrent();
          if (detail.releaseId === request.releaseId) item = detail;
        } catch {
          item = null;
        }
      }
      if (!stillLive()) return unavailable();
      assertCurrent();
      if (!item || item.pluginId !== request.pluginId || item.releaseId !== request.releaseId) {
        return {
          ok: true,
          status: 'unavailable',
          hint: '未找到匹配的插件版本，请先调用 ghost_market_search 获取准确的 plugin_id 和 release_id。',
        };
      }
      const installed = deps.installedState(item.ghostId, item.namespace, item.scope);
      if (installed.exists) {
        const ghostId = installed.ghost?.manifest.id ?? item.ghostId;
        if (installed.ghost?.enabled === false || installed.errorCode === 'GHOST_DISABLED_IN_WORKDIR') {
          return {
            ok: true,
            status: 'disabled',
            ghost_id: ghostId,
            name: item.name,
            hint: '该插件已安装但处于禁用状态，请提示用户到主界面侧边栏「插件」中启用，不要重装或擅自启用。',
          };
        }
        return {
          ok: true,
          status: 'already_installed',
          ghost_id: ghostId,
          name: item.name,
          hint: '该插件已安装并启用，请直接用 ghost_info / ghost_call 使用。',
        };
      }
      const identity = JSON.stringify([item.namespace ?? null, item.ghostId]);
      const sessionKey = options?.sessionId ?? '';
      const lockKey = JSON.stringify([options?.scopeKey ?? '', identity]);
      const suppressed = () => ({
        ok: true,
        status: 'suppressed_cooldown',
        ghost_id: item.ghostId,
        name: item.name,
        hint: '该插件近期已提示过，请勿重复推荐或调用 ask_user_question，改用其他方式或简短说明限制。',
      });
      if (pendingSuggestions.has(lockKey) || suggestedInSession.get(sessionKey)?.has(identity)) {
        return suppressed();
      }
      pendingSuggestions.add(lockKey);
      let lease: { commit(): Promise<void>; release(): void; rollback(): Promise<void> } | null = null;
      let leaseCommitted = false;
      try {
        const claimFn = options?.claimCooldown ?? deps.cooldown?.claim;
        if (claimFn) {
          const claimed = await claimFn(identity, options?.sessionId);
          if (claimed.status === 'suppressed') return suppressed();
          if (claimed.status === 'unavailable') return unavailable();
          lease = claimed.lease;
        } else if (await deps.cooldown?.cooling(identity, options?.sessionId)) {
          return suppressed();
        }
        if (!stillLive()) return unavailable();
        assertCurrent();
        if (lease) {
          await lease.commit();
          leaseCommitted = true;
        } else {
          await deps.cooldown?.record(identity, options?.sessionId);
        }
        if (!stillLive()) {
          if (lease && leaseCommitted) {
            await lease.rollback();
          }
          return unavailable();
        }
        try {
          assertCurrent();
        } catch (error) {
          if (lease && leaseCommitted) {
            await lease.rollback();
          }
          throw error;
        }
        let sessionSet = suggestedInSession.get(sessionKey);
        if (!sessionSet) {
          sessionSet = new Set<string>();
          suggestedInSession.set(sessionKey, sessionSet);
        }
        sessionSet.add(identity);
      } finally {
        lease?.release();
        pendingSuggestions.delete(lockKey);
      }
      const safeName = item.name.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, 120) || item.ghostId;
      return {
        ok: true,
        status: 'suggested',
        plugin: {
          plugin_id: item.pluginId,
          release_id: item.releaseId,
          ghost_id: item.ghostId,
          namespace: item.namespace ?? null,
          name: safeName,
          publisher_kind: marketSuggestionPublisherKind(item),
          scope: item.scope,
          organization_id: item.organizationId ?? null,
          source_type: item.sourceType,
          icon: item.icon ?? null,
        },
        hint: '该插件的查看入口会附在你这条回复下方（点击跳转插件详情页，由用户自行决定是否安装）。不要调用 ask_user_question，也不要催促安装；平实说明当前限制并把插件与其他方式并列提及后结束本轮。',
      };
    },
    async install(request: MarketSelection, signal?: AbortSignal, target?: UpdateTarget): Promise<Record<string, unknown>> {
      const operation = target ? 'update' : 'installation';
      let claimedInstall: string | undefined;
      let release: (() => void) | undefined;
      try {
        const authority = deps.captureInstall(signal);
        release = authority.release;
        authority.assertCurrent();
        const detail = await deps.market.detail(request.pluginId, { usage: 'none' });
        authority.assertCurrent();
        if (detail.releaseId !== request.releaseId ||
            (target && (target.ghostId !== detail.ghostId || target.namespace !== detail.namespace))) {
          throwIpcError('PRECONDITION_FAILED', 'Plugin release changed after selection');
        }
        const installed = deps.installedState(detail.ghostId, detail.namespace, detail.scope);
        if (!target && installed.exists) return {
          ok: true, status: 'already-installed',
          plugin: catalogItem(detail, installed),
          ghost_id: installed.ghost?.manifest.id ?? detail.ghostId,
        };
        const previous = target ? installed.ghost : undefined;
        if (target && (!previous || previous.namespaceState !== 'confirmed' ||
            previous.namespace !== target.namespace || detail.installState !== 'update-available')) {
          throwIpcError('PRECONDITION_FAILED', 'No update is available for the selected installed plugin and source');
        }
        const key = JSON.stringify([authority.ownerGeneration, detail.pluginId, detail.releaseId]);
        if (pendingInstalls.has(key)) return {
          ok: false, errorCode: 'INSTALL_IN_PROGRESS',
            message: 'This release already has an installation in progress on this computer. Do not open another confirmation. Check ghost_info before continuing the unfinished step.',
        };
        pendingInstalls.add(key);
        claimedInstall = key;
        const assertCurrent = () => {
          authority.assertCurrent();
          if (!target && deps.installedState(detail.ghostId, detail.namespace, detail.scope).exists) {
            throwIpcError('PRECONDITION_FAILED', 'Plugin appeared during installation; inspect it before continuing');
          }
        };
        const result = await deps.market.install(
          request.pluginId,
          {
            expectedReleaseId: request.releaseId,
            expectedManifest: detail.manifest,
            ...(previous ? { expectedInstalledApproval: ghostInstallApprovalToken(previous.approval) } : {}),
            allowSourceReplacement: false,
          },
          { consent: { prompt: authority.consentPrompt(detail.author), initiator: 'agent' }, assertCurrent,
            installSource: 'agent_recommendation' },
        );
        const loadedVersion = previous ? await deps.loadedVersion?.(result.ghost, () => {
          try { authority.assertCurrent(); return true; } catch { return false; }
        }) : undefined;
        return {
          ok: true, status: target ? 'updated' : 'installed', ghost_id: result.ghost.manifest.id,
          ...deliveryNamespaceFields(result.ghost),
          name: result.ghost.manifest.name, version: result.ghost.manifest.version,
          enabled: result.ghost.enabled,
          ...(previous ? {
            previous_version: previous.manifest.version,
            installed_version: result.ghost.manifest.version,
            loaded_version: loadedVersion ?? null,
          } : {}),
          next: 'Inspect ghost_info for the real tools and setup. Installation is not account connection or task completion.',
        };
      } catch (error) {
        if (isIpcError(error) && error.code === 'MUTATION_CANCELLED') {
          return {
            ok: false, errorCode: 'MUTATION_CANCELLED',
            message: `The user declined this plugin ${operation}. Do not retry unless the user asks for it again.`,
          };
        }
        if (isIpcError(error) && error.code === 'GHOST_DOWNLOAD_AUTHORIZATION_EXPIRED') {
          return {
            ok: false, errorCode: error.code,
            message: 'The plugin download authorization expired. Check the system date and time before starting a new installation attempt. This attempt stopped before downloading the package.',
          };
        }
        const accessCode =
          isIpcError(error) || error instanceof ServerApiError ? error.code : null;
        if (accessCode && isPluginMarketPassthroughErrorCode(accessCode)) {
          return {
            ok: false,
            errorCode: accessCode,
            message: agentMarketAccessMessage(accessCode),
          };
        }
        return {
          ok: false, errorCode: isIpcError(error) ? error.code : target ? 'UPDATE_UNAVAILABLE' : 'INSTALL_UNAVAILABLE',
          message: `Plugin ${operation} was not confirmed. Inspect the selected plugin before retrying.`,
        };
      } finally {
        if (claimedInstall) pendingInstalls.delete(claimedInstall);
        release?.();
      }
    },
  };

  return {
    search: tools.search,
    suggest: tools.suggest,
    install: (request: MarketSelection, signal?: AbortSignal) => tools.install(request, signal),
    update: (request: MarketSelection & UpdateTarget, signal?: AbortSignal) => tools.install(request, signal, request),
  };
}

function agentMarketAccessMessage(code: PluginMarketPassthroughErrorCode): string {
  switch (code) {
    case 'PLUGIN_NAMESPACE_CLIENT_REQUIRED':
      return 'The user must update Cindy before this organization plugin can be installed. Do not retry.';
    case 'PLUGIN_ORGANIZATION_CONTEXT_UNAVAILABLE':
    case 'PLUGIN_LIST_CHANGED':
      return 'Organization plugin access is temporarily unavailable. Retry later. Do not claim the plugin is absent.';
    case 'PLUGIN_NAMESPACE_CONFIG_REQUIRED':
      return 'The organization plugin service is unavailable. Do not retry repeatedly.';
  }
}
