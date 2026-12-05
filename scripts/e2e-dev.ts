// `bun run e2e:dev` (na raiz): o e2e contra o app Instant de DESENVOLVIMENTO (amigo-secreto-dev), sem
// tocar na produção. Sobe só o worker (sem front nem push de schema; para isso, `bun run dev`) com as
// credenciais INSTANT_DEV_*, espera o motor subir, roda `scripts/e2e-producao.ts --alvo dev` e para o
// worker com SIGTERM. Sai com o código do e2e. Nunca imprime tokens.
import { randomBytes } from "node:crypto";
import { join } from "node:path";

const raiz = join(import.meta.dir, "..");

function exigir(nome: string): string {
  const v = process.env[nome];
  if (!v) {
    console.error(`variável ${nome} ausente (veja .env.example)`);
    process.exit(2);
  }
  return v;
}

const dev = {
  INSTANT_APP_ID: exigir("INSTANT_DEV_APP_ID"),
  INSTANT_ADMIN_TOKEN: exigir("INSTANT_DEV_ADMIN_TOKEN"),
  INSTANT_API_URI: exigir("INSTANT_API_URI"),
  NODE_ENV: "development",
  // Segredo só desta execução: nunca herda o SORTEIO_SEGREDO do ambiente (que pode ser o de produção).
  SORTEIO_SEGREDO: randomBytes(32).toString("hex"),
};

const worker = Bun.spawn(["bun", "worker/main.ts"], {
  cwd: raiz,
  env: { ...process.env, ...dev },
  stdout: "pipe",
  stderr: "inherit",
});

// Espera o `ic.worker.started` (e repassa o log do worker, que só tem ids e contagens).
let iniciado = false;
const leitura = (async () => {
  const dec = new TextDecoder();
  for await (const c of worker.stdout) {
    const t = dec.decode(c, { stream: true });
    if (t.includes('"ic.worker.started"')) iniciado = true;
    process.stdout.write(t.replace(/^/gm, "[worker] "));
  }
})();
const limite = Date.now() + 60_000;
while (!iniciado && worker.exitCode === null && Date.now() < limite) await Bun.sleep(200);
if (!iniciado) {
  console.error("o worker de dev não subiu em 60 s");
  worker.kill("SIGTERM");
  await worker.exited;
  process.exit(1);
}

const e2e = Bun.spawn(["bun", "scripts/e2e-producao.ts", "--alvo", "dev"], {
  cwd: raiz,
  env: process.env,
  stdout: "inherit",
  stderr: "inherit",
});
const codigo = await e2e.exited;

worker.kill("SIGTERM");
await worker.exited;
await leitura;
process.exit(codigo);
