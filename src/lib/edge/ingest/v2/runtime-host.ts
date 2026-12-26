import { createDatabaseRuntime } from "@/lib/db";
import { resolveSitePk } from "@/lib/edge/ingest/flush-types";
import type { SqlBinding } from "@/lib/edge/ingest/sql";
import { getDurableObjectWebSockets } from "@/lib/edge/ingest/websocket-support";
import { instrumentEnv } from "@/lib/edge/observability/bindings";
import {
  currentInvocationLogger,
  errorLogData,
} from "@/lib/edge/observability/logger";
import type { Env } from "@/lib/edge/types";

import { LogDoEngine } from "./engine";
import type { AlarmStorage } from "./scheduler";
import type { WalStorage } from "./wal";

type CountedStorage = WalStorage & AlarmStorage;

/** Charge exactly the existing cursor execution, after result consumption. */
export function instrumentLogDoStorage(
  storage: CountedStorage,
): CountedStorage {
  return {
    sql: {
      exec(query: string, ...bindings: SqlBinding[]) {
        const logger = currentInvocationLogger();
        logger?.increment("doSqlStatements");
        const cursor = storage.sql.exec(query, ...bindings) as ReturnType<
          WalStorage["sql"]["exec"]
        > & { readonly rowsRead?: number };
        let measured = false;
        return {
          toArray() {
            const rows = cursor.toArray();
            if (!measured) {
              measured = true;
              logger?.recordDoSqlOperation({
                rowsRead: cursor.rowsRead,
                rowsWritten: cursor.rowsWritten,
              });
            }
            return rows;
          },
          get rowsWritten() {
            return cursor.rowsWritten;
          },
        };
      },
    },
    transactionSync: (callback) => storage.transactionSync(callback),
    getAlarm() {
      const logger = currentInvocationLogger();
      logger?.increment("doAlarmOperations");
      logger?.increment("doAlarmGets");
      return storage.getAlarm();
    },
    setAlarm(at) {
      const logger = currentInvocationLogger();
      logger?.increment("doAlarmOperations");
      logger?.increment("doAlarmSets");
      return storage.setAlarm(at);
    },
    deleteAlarm() {
      const logger = currentInvocationLogger();
      logger?.increment("doAlarmOperations");
      logger?.increment("doAlarmDeletes");
      return storage.deleteAlarm();
    },
  };
}

/** Call only after the migration owner has verified the durable V2 marker. */
export function createLogDoRuntime(
  state: DurableObjectState,
  env: Env,
  siteId: string,
  resumeImmediately = false,
): LogDoEngine {
  const storage = instrumentLogDoStorage(state.storage);
  const sitePks = new Map<string, number>();
  const abort = (error: unknown) =>
    state.abort(error instanceof Error ? error.message : "LogDO fatal failure");
  return new LogDoEngine({
    siteId,
    resumeImmediately,
    storage,
    env,
    now: Date.now,
    jitterMs: () => Math.floor(Math.random() * 30_001),
    durable: () => state.storage.sync(),
    abort,
    async discard() {
      await state.storage.deleteAlarm();
      await state.storage.deleteAll();
      await state.storage.sync();
    },
    sockets: () => getDurableObjectWebSockets(state),
    report: (kind, error) => {
      currentInvocationLogger()?.error(
        `do.logdo.${kind}_failed`,
        errorLogData(error),
      );
    },
    resolveDatabase: async () => {
      const logger = currentInvocationLogger();
      const runtimeEnv = logger ? instrumentEnv(env, logger) : env;
      const sitePk = await resolveSitePk({ env: runtimeEnv, sitePks }, siteId);
      return { db: createDatabaseRuntime(runtimeEnv.DB), sitePk };
    },
  });
}
