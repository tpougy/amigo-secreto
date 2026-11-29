import { MemoryStore } from "./memory-store";
import { describeStoreContract } from "./store-contract";

const MISSING = { missing: true };

describeStoreContract("MemoryStore", async () => {
  const store = new MemoryStore({ uniqueAttrs: { pedidos: "chave" } });
  store.inject({ kind: "rejectBusiness", when: (c) => c === MISSING, as: "missing" });
  return {
    store,
    entity: "pedidos",
    uniqueAttr: "chave",
    seed: async (row) => store.seedCommand(row),
    remove: async (entity, id) => store.deleteCommand(entity, id),
    cleanup: async () => {},
    id: () => crypto.randomUUID(),
    newGroup: async () => crypto.randomUUID(),
    chunk: (tag) => ({ tag }),
    applied: async (tag) => store.businessLog.filter((c) => (c as { tag?: string }).tag === tag).length,
    missingChunk: () => MISSING,
    waitMs: 1000,
  };
});
