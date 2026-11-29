// `bun run dev` (na raiz): sobe tudo contra o app Instant de desenvolvimento (amigo-secreto-dev):
//   push   schema/regras no app dev, na partida e quando `pacotes/instant/**` muda;
//   worker `bun --watch worker/main.ts` com as credenciais INSTANT_DEV_* e NODE_ENV=development;
//   front  `vite dev` no `app`, com PUBLIC_INSTANT_* do app dev.
// Logs com prefixo; Ctrl+C encerra tudo. As variáveis vêm do carregamento automático do Bun
// (rode da raiz). Nunca imprime tokens. O worker de dev recebe sempre um SORTEIO_SEGREDO
// aleatório só desta sessão (nunca o do ambiente; nunca é impresso nem gravado).
import { randomBytes } from "node:crypto";
import { watch } from "node:fs";
import { join } from "node:path";

const raiz = join(import.meta.dir, "..");
const env = process.env;

function exigir(nome: string): string {
  const v = env[nome];
  if (!v) {
    console.error(`[dev] variável ${nome} ausente (rode da raiz do repo, com as credenciais carregadas)`);
    process.exit(1);
  }
  return v;
}

const appId = exigir("INSTANT_DEV_APP_ID");
const token = exigir("INSTANT_DEV_ADMIN_TOKEN");
const apiUri = exigir("INSTANT_API_URI");
const wsUri = env.INSTANT_WS_URI ?? `${apiUri.replace(/^http/, "ws")}/runtime/session`;

type Proc = ReturnType<typeof Bun.spawn>;
const filhos = new Set<Proc>();
let encerrando = false;

async function prefixar(stream: ReadableStream<Uint8Array>, prefixo: string) {
  const dec = new TextDecoder();
  let resto = "";
  for await (const chunk of stream) {
    resto += dec.decode(chunk, { stream: true });
    const linhas = resto.split("\n");
    resto = linhas.pop() ?? "";
    for (const l of linhas) console.log(`[${prefixo}] ${l}`);
  }
  if (resto) console.log(`[${prefixo}] ${resto}`);
}

function rodar(prefixo: string, cmd: string[], cwd: string, extra: Record<string, string>): Proc {
  const p = Bun.spawn(cmd, {
    cwd,
    env: { ...env, ...extra },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  filhos.add(p);
  void prefixar(p.stdout as ReadableStream<Uint8Array>, prefixo);
  void prefixar(p.stderr as ReadableStream<Uint8Array>, prefixo);
  void p.exited.then((code) => {
    filhos.delete(p);
    if (!encerrando) console.log(`[${prefixo}] saiu (código ${code})`);
  });
  return p;
}

// Push de schema/regras: um por vez; mudanças durante um push geram um novo ao terminar.
let pushando = false;
let pendente = false;
async function push() {
  if (pushando) {
    pendente = true;
    return;
  }
  pushando = true;
  console.log("[push] aplicando schema e regras no app dev...");
  const p = rodar("push", [join(raiz, "infra/instant/instant-cli.sh"), "dev", "push"], raiz, {
    INSTANT_SCHEMA_FILE_PATH: "pacotes/instant/schema.ts",
    INSTANT_PERMS_FILE_PATH: "pacotes/instant/perms.ts",
  });
  const code = await p.exited;
  console.log(`[push] ${code === 0 ? "ok" : `falhou (código ${code})`}`);
  pushando = false;
  if (pendente && !encerrando) {
    pendente = false;
    await push();
  }
}

await push();
// Ctrl+C durante o push inicial: não sobe worker nem front; `encerrar` já está saindo.
// (Top-level `return` não vale em módulo ES: espera para sempre.)
if (encerrando) await new Promise(() => {});

let timer: ReturnType<typeof setTimeout> | undefined;
watch(join(raiz, "pacotes/instant"), { recursive: true }, (_ev, arquivo) => {
  if (arquivo && /node_modules/.test(String(arquivo))) return;
  clearTimeout(timer);
  timer = setTimeout(() => void push(), 500);
});

const dev = {
  INSTANT_APP_ID: appId,
  INSTANT_ADMIN_TOKEN: token,
  NODE_ENV: "development",
  // Sempre um segredo só de dev (64 hex, o mínimo do worker, `SEGREDO_MIN`): muda a cada `bun run dev`
  // e nunca herda o SORTEIO_SEGREDO do ambiente (que pode ser o de produção).
  SORTEIO_SEGREDO: randomBytes(32).toString("hex"),
};
rodar("worker", ["bun", "--watch", "worker/main.ts"], raiz, dev);
rodar("front", ["bunx", "--bun", "vite", "dev"], join(raiz, "app"), {
  PUBLIC_INSTANT_APP_ID: appId,
  PUBLIC_INSTANT_API_URI: apiUri,
  PUBLIC_INSTANT_WS_URI: wsUri,
});

function encerrar() {
  if (encerrando) return;
  encerrando = true;
  console.log("[dev] encerrando...");
  for (const p of filhos) p.kill("SIGTERM");
  setTimeout(() => {
    for (const p of filhos) p.kill("SIGKILL");
    process.exit(0);
  }, 3000).unref();
  void Promise.all([...filhos].map((p) => p.exited)).then(() => process.exit(0));
}
process.on("SIGINT", encerrar);
process.on("SIGTERM", encerrar);
