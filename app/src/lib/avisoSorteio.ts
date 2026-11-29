// Aviso de sorteio feito: quando o organizador vê o convite para compartilhar e como lembrar,
// por rodada, que ele já compartilhou (só neste navegador; perder a marca só reexibe a faixa grande).

export type EntradaAviso = {
  souOrganizador: boolean;
  status: string | null | undefined;
  /** Sorteio sendo feito/refeito: os pares vão mudar, ainda não é hora de avisar. */
  andamento: boolean;
  /** Alguém saiu depois do sorteio: a faixa de refazer tem prioridade. */
  removidoAposSorteio: boolean;
};

/** Mostra o aviso só ao organizador, com o grupo sorteado, nada em andamento e nada a refazer. */
export function mostrarAvisoSorteio(e: EntradaAviso): boolean {
  return e.souOrganizador && e.status === "sorteado" && !e.andamento && !e.removidoAposSorteio;
}

/** Chave por grupo e rodada: refazer o sorteio pede um aviso novo. */
export function chaveAviso(grupoId: string, rodada: number): string {
  return `amigo:aviso-sorteio:${grupoId}:${rodada}`;
}

type Armazenamento = Pick<Storage, "getItem" | "setItem">;

export function lerAvisoEnviado(chave: string, armazenamento: Armazenamento | undefined): boolean {
  try {
    return armazenamento?.getItem(chave) === "1";
  } catch {
    return false;
  }
}

export function gravarAvisoEnviado(chave: string, armazenamento: Armazenamento | undefined): void {
  try {
    armazenamento?.setItem(chave, "1");
  } catch {
    // Navegador sem armazenamento (aba anônima, bloqueio): a faixa só volta a aparecer grande.
  }
}
