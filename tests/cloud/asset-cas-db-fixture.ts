import type { Database } from '../../src/db/client.ts';

/**
 * Lightweight deterministic Drizzle mock DB that records table operations and supports
 * sequential select/insert/update/delete handlers per test scenario.
 */
export function createScriptedDb(handlers: {
  selectQueue?: unknown[][];
  insertImpl?: (table: unknown, values: unknown) => unknown[];
  updateImpl?: (table: unknown, values: unknown) => unknown[];
  deleteImpl?: (table: unknown) => unknown[];
}) {
  const selectQueue = [...(handlers.selectQueue ?? [])];
  const ops: Array<{ op: string; table: unknown; values?: unknown }> = [];

  const makeSelectChain = () => {
    let resolvedRows: unknown[] | null = null;
    const resolve = () => {
      if (resolvedRows === null) {
        resolvedRows = selectQueue.shift() ?? [];
      }
      return Promise.resolve(resolvedRows);
    };
    const chain: Record<string, unknown> = {
      from(table: unknown) {
        ops.push({ op: 'select', table });
        return chain;
      },
      innerJoin() {
        return chain;
      },
      leftJoin() {
        return chain;
      },
      where() {
        return chain;
      },
      orderBy() {
        return chain;
      },
      limit() {
        return chain;
      },
      for() {
        return chain;
      },
      then(onFulfilled: (v: unknown) => unknown, onRejected?: (e: unknown) => unknown) {
        return resolve().then(onFulfilled, onRejected);
      },
    };
    return chain;
  };

  const executor: Record<string, unknown> = {
    select() {
      return makeSelectChain();
    },
    insert(table: unknown) {
      return {
        values(values: unknown) {
          ops.push({ op: 'insert', table, values });
          const run = () => Promise.resolve(handlers.insertImpl ? handlers.insertImpl(table, values) : Array.isArray(values) ? values : [values]);
          const chain: Record<string, unknown> = {
            onConflictDoUpdate() {
              return chain;
            },
            returning() {
              return run();
            },
            then(onFulfilled: (v: unknown) => unknown, onRejected?: (e: unknown) => unknown) {
              return run().then(onFulfilled, onRejected);
            },
          };
          return chain;
        },
      };
    },
    update(table: unknown) {
      return {
        set(values: unknown) {
          ops.push({ op: 'update', table, values });
          const run = () => Promise.resolve(handlers.updateImpl ? handlers.updateImpl(table, values) : [{ sha256: 'a'.repeat(64) }]);
          const chain: Record<string, unknown> = {
            where() {
              return chain;
            },
            returning() {
              return run();
            },
            then(onFulfilled: (v: unknown) => unknown, onRejected?: (e: unknown) => unknown) {
              return run().then(onFulfilled, onRejected);
            },
          };
          return chain;
        },
      };
    },
    delete(table: unknown) {
      ops.push({ op: 'delete', table });
      const run = () => Promise.resolve(handlers.deleteImpl ? handlers.deleteImpl(table) : []);
      const chain: Record<string, unknown> = {
        where() {
          return chain;
        },
        returning() {
          return run();
        },
        then(onFulfilled: (v: unknown) => unknown, onRejected?: (e: unknown) => unknown) {
          return run().then(onFulfilled, onRejected);
        },
      };
      return chain;
    },
    async transaction<T>(fn: (tx: Database) => Promise<T>): Promise<T> {
      return fn(executor as unknown as Database);
    },
  };

  return { db: executor as unknown as Database, ops };
}
