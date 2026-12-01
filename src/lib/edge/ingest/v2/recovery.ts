import { readCheckpoint } from "./checkpoint";
import { MemoryIndexes } from "./indexes";
import type { CoreLine } from "./lines";
import { readWalMeta, readWalRange, type WalStorage } from "./wal";

export interface RecoveryResult {
  indexes: MemoryIndexes;
  state: ConstructorParameters<typeof MemoryIndexes>[0];
  walLinesRead: number;
  walBlocksRead: number;
  walBytesRead: number;
}

/** Recovery reads only the checkpoint tail. Control lines are added by later stages. */
export function recoverCoreState(storage: WalStorage): RecoveryResult {
  const meta = readWalMeta(storage);
  if (!meta) throw new Error("LogDO WAL not initialized");
  const state = readCheckpoint(storage, meta);
  const indexes = new MemoryIndexes(state);
  const result: RecoveryResult = {
    indexes,
    state,
    walLinesRead: 0,
    walBlocksRead: 0,
    walBytesRead: 0,
  };
  while (state.seq < meta.seq) {
    const chunk = readWalRange(storage, state.seq + 1, meta.seq, 32);
    for (const line of chunk.lines) {
      if (
        line.k !== "pv" &&
        line.k !== "vis" &&
        line.k !== "leave" &&
        line.k !== "id" &&
        line.k !== "ev" &&
        line.k !== "fin"
      ) {
        throw new Error(`Unsupported LogDO recovery line ${line.k}`);
      }
      indexes.apply(line as CoreLine);
    }
    result.walLinesRead += chunk.lines.length;
    result.walBlocksRead += chunk.blocksRead;
    result.walBytesRead += chunk.bytesRead;
  }
  return result;
}
