// Estado compartilhado da marca "aviso enviado": a faixa do topo e o botão da aba Sorteio
// mudam juntos quando um dos dois compartilha.
import { chaveAviso, gravarAvisoEnviado, lerAvisoEnviado } from './avisoSorteio.js';

const enviados = $state<Record<string, boolean>>({});

function armazenamento(): Storage | undefined {
	try {
		return typeof localStorage === 'undefined' ? undefined : localStorage;
	} catch {
		return undefined;
	}
}

export function avisoEnviado(grupoId: string, rodada: number): boolean {
	const chave = chaveAviso(grupoId, rodada);
	return enviados[chave] ?? lerAvisoEnviado(chave, armazenamento());
}

export function marcarAvisoEnviado(grupoId: string, rodada: number): void {
	const chave = chaveAviso(grupoId, rodada);
	enviados[chave] = true;
	gravarAvisoEnviado(chave, armazenamento());
}
