import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { randomUUID } from 'node:crypto';

export const MARKET_SUGGESTION_COOLDOWN_MS = 48 * 60 * 60 * 1_000;

interface AccountCooldownState {
  entries: Map<string, number>;
  sessions: Map<string, Set<string>>;
  inFlight: Map<string, symbol>;
  write: Promise<void>;
}

export interface MarketSuggestionCooldownLease {
  commit(): Promise<void>;
  release(): void;
  rollback(): Promise<void>;
}

function pruneExpired(entries: Map<string, number>, currentTime: number): void {
  for (const [identity, expiry] of entries) {
    if (expiry <= currentTime) entries.delete(identity);
  }
}

export function createMarketSuggestionCooldownStore(
  now: () => number = Date.now, onWriteError: () => void = () => {},
) {
  const accounts = new Map<string, Promise<AccountCooldownState>>();

  function load(accountKey: string, file: string) {
    const cached = accounts.get(accountKey);
    if (cached) return cached;
    const pending = (async () => {
      const entries = new Map<string, number>();
      const sessions = new Map<string, Set<string>>();
      const currentTime = now();
      try {
        const raw: unknown = JSON.parse(await readFile(file, 'utf8'));
        const loadEntries = (list: unknown) => {
          if (!Array.isArray(list)) return;
          for (const entry of list) {
            if (Array.isArray(entry) && typeof entry[0] === 'string' && Number.isFinite(entry[1]) && entry[1] > currentTime) {
              entries.set(entry[0], entry[1]);
            }
          }
        };
        if (Array.isArray(raw)) {
          loadEntries(raw);
        } else if (raw && typeof raw === 'object') {
          const doc = raw as { entries?: unknown; sessions?: unknown };
          loadEntries(doc.entries);
          if (Array.isArray(doc.sessions)) {
            for (const item of doc.sessions) {
              if (Array.isArray(item) && typeof item[0] === 'string' && Array.isArray(item[1])) {
                const ids = new Set<string>(item[1].filter((v): v is string => typeof v === 'string'));
                if (ids.size > 0) sessions.set(item[0], ids);
              }
            }
          }
        }
      } catch { }
      return { entries, sessions, inFlight: new Map<string, symbol>(), write: Promise.resolve() };
    })();
    accounts.set(accountKey, pending);
    return pending;
  }

  return async (accountKey: string, file: string) => {
    const state = await load(accountKey, file);
    const { entries, sessions, inFlight } = state;
    const persist = () => {
      pruneExpired(entries, now());
      const value = JSON.stringify({
        version: 2,
        entries: [...entries],
        sessions: [...sessions.entries()].map(([sessionId, ids]) => [sessionId, [...ids]]),
      });
      state.write = state.write.then(async () => {
        const temporaryFile = `${file}.${randomUUID()}.tmp`;
        await mkdir(dirname(file), { recursive: true, mode: 0o700 });
        try {
          await writeFile(temporaryFile, value, { mode: 0o600, flag: 'wx' });
          await rename(temporaryFile, file);
        } catch (error) {
          await unlink(temporaryFile).catch(() => undefined);
          throw error;
        }
      }).catch(onWriteError);
      return state.write;
    };
    const claim = (identity: string, sessionId?: string): MarketSuggestionCooldownLease | null => {
      pruneExpired(entries, now());
      if (inFlight.has(identity) || entries.has(identity)) return null;
      if (sessionId && sessions.get(sessionId)?.has(identity)) return null;
      const token = Symbol(identity);
      inFlight.set(identity, token);
      let committed = false;
      let previousExpiry: number | undefined;
      let hadSessionEntry = false;
      return {
        commit() {
          if (inFlight.get(identity) !== token) return Promise.resolve();
          const currentTime = now();
          pruneExpired(entries, currentTime);
          previousExpiry = entries.get(identity);
          hadSessionEntry = Boolean(sessionId && sessions.get(sessionId)?.has(identity));
          const expiry = currentTime + MARKET_SUGGESTION_COOLDOWN_MS;
          const until = Math.max(previousExpiry ?? 0, expiry);
          entries.set(identity, until);
          if (sessionId) {
            let set = sessions.get(sessionId);
            if (!set) {
              set = new Set<string>();
              sessions.set(sessionId, set);
            }
            set.add(identity);
          }
          committed = true;
          inFlight.delete(identity);
          return persist();
        },
        release() {
          if (inFlight.get(identity) === token) {
            inFlight.delete(identity);
          }
        },
        rollback() {
          if (inFlight.get(identity) === token) {
            inFlight.delete(identity);
          }
          if (!committed) return Promise.resolve();
          committed = false;
          let changed = false;
          if (previousExpiry === undefined) {
            changed = entries.delete(identity) || changed;
          } else {
            entries.set(identity, previousExpiry);
            changed = true;
          }
          if (sessionId && !hadSessionEntry) {
            const set = sessions.get(sessionId);
            if (set?.delete(identity)) {
              changed = true;
              if (set.size === 0) sessions.delete(sessionId);
            }
          }
          return changed ? persist() : Promise.resolve();
        },
      };
    };
    return {
      cooling(identity: string, sessionId?: string) {
        pruneExpired(entries, now());
        if (inFlight.has(identity)) return true;
        if (entries.has(identity)) return true;
        return Boolean(sessionId && sessions.get(sessionId)?.has(identity));
      },
      claim,
      commit(identity: string, sessionId?: string) {
        const currentTime = now();
        pruneExpired(entries, currentTime);
        const expiry = currentTime + MARKET_SUGGESTION_COOLDOWN_MS;
        const until = Math.max(entries.get(identity) ?? 0, expiry);
        entries.set(identity, until);
        if (sessionId) {
          let set = sessions.get(sessionId);
          if (!set) {
            set = new Set<string>();
            sessions.set(sessionId, set);
          }
          set.add(identity);
        }
        inFlight.delete(identity);
        return persist();
      },
      record(identities: string[]) {
        const currentTime = now();
        pruneExpired(entries, currentTime);
        const expiry = currentTime + MARKET_SUGGESTION_COOLDOWN_MS;
        for (const identity of identities) {
          const until = Math.max(entries.get(identity) ?? 0, expiry);
          entries.set(identity, until);
        }
        return persist();
      },
      clear(identity: string) {
        return entries.delete(identity) ? persist() : Promise.resolve();
      },
    };
  };
}
