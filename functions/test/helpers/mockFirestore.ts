import type { Firestore } from "firebase-admin/firestore";

interface StoredRecord {
  version: number;
  data: Record<string, unknown>;
}

/**
 * Minimal in-memory Firestore test double supporting optimistic concurrency
 * transactions (`runTransaction`, `tx.get`, `tx.set`, `tx.update`) as well as
 * direct `doc().get()` and `doc().update()` calls.
 */
export class InMemoryTransactionalFirestore {
  private readonly records = new Map<string, StoredRecord>();
  private nextVersion = 1;
  private remainingTransactionFailures = 0;

  failNextTransactions(count: number): void {
    this.remainingTransactionFailures = count;
  }

  getDocument(collectionName: string, docId: string): Record<string, unknown> | undefined {
    const rec = this.records.get(`${collectionName}/${docId}`);
    return rec ? structuredClone(rec.data) : undefined;
  }

  collection(collectionName: string) {
    return {
      doc: (docId: string) => this.createDocRef(`${collectionName}/${docId}`),
    };
  }

  private createDocRef(path: string) {
    return {
      path,
      get: async () => {
        const current = this.records.get(path);
        return {
          exists: current !== undefined,
          data: () => (current ? structuredClone(current.data) : undefined),
        };
      },
      update: async (fields: Record<string, unknown>) => {
        const current = this.records.get(path);
        if (!current) {
          throw new Error(`Document not found for update: ${path}`);
        }
        this.records.set(path, {
          version: this.nextVersion++,
          data: {
            ...structuredClone(current.data),
            ...structuredClone(fields),
          },
        });
      },
    };
  }

  async runTransaction<T>(
    updateFunction: (transaction: {
      get: (ref: { path: string }) => Promise<{
        exists: boolean;
        data: () => Record<string, unknown> | undefined;
      }>;
      set: (ref: { path: string }, data: Record<string, unknown>) => void;
      update: (ref: { path: string }, fields: Record<string, unknown>) => void;
    }) => Promise<T>,
  ): Promise<T> {
    if (this.remainingTransactionFailures > 0) {
      this.remainingTransactionFailures--;
      throw new Error("Simulated transient Firestore transaction failure.");
    }

    const maxAttempts = 6;

    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      const readVersions = new Map<string, number>();
      const pendingWrites = new Map<string, Record<string, unknown>>();

      const tx = {
        get: async (ref: { path: string }) => {
          // Yield a microtask so concurrent callers overlap before commit.
          await Promise.resolve();
          const current = this.records.get(ref.path);
          readVersions.set(ref.path, current?.version ?? 0);
          return {
            exists: current !== undefined,
            data: () => (current ? structuredClone(current.data) : undefined),
          };
        },
        set: (ref: { path: string }, data: Record<string, unknown>) => {
          pendingWrites.set(ref.path, structuredClone(data));
        },
        update: (ref: { path: string }, fields: Record<string, unknown>) => {
          const base =
            pendingWrites.get(ref.path) ?? this.records.get(ref.path)?.data;
          if (!base) {
            throw new Error(`Document not found for update: ${ref.path}`);
          }
          pendingWrites.set(ref.path, {
            ...structuredClone(base),
            ...structuredClone(fields),
          });
        },
      };

      const result = await updateFunction(tx);

      let conflicted = false;
      for (const [path, expectedVersion] of readVersions.entries()) {
        const currentVersion = this.records.get(path)?.version ?? 0;
        if (currentVersion !== expectedVersion) {
          conflicted = true;
          break;
        }
      }

      if (conflicted) {
        continue;
      }

      for (const [path, data] of pendingWrites.entries()) {
        this.records.set(path, {
          version: this.nextVersion++,
          data,
        });
      }

      return result;
    }

    throw new Error("Transaction aborted due to repeated contention.");
  }

  asFirestore(): Firestore {
    return this as unknown as Firestore;
  }
}
