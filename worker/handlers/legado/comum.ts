// LEGADO v1 (OpenWorkflow): só o main.ts v1 usa, até a Tarefa 4. Os handlers v2 estão em ../.
// Handlers v1 (OpenWorkflow), só até a Tarefa 4 da migração trocar o main.ts para a v2.
// Nada novo deve importar daqui: a pasta `legado/` sai junto com o OpenWorkflow.
import type { RetryPolicy } from "instant-commands/worker";

export type { AdminDb } from "../comum";

/** Política v1 dos passos que tocam o Instant (na v2: `retry: "longo"`). */
export const RETRY_PASSO_PADRAO: RetryPolicy = {
  maximumAttempts: 300,
  initialInterval: "1s",
  backoffCoefficient: 2,
  maximumInterval: "60s",
};
