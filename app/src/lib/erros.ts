// Mensagem legível de um erro do Instant (InstantAPIError traz `body.message`).

/** O que o usuário vê quando uma trava de sorteio/reabertura recusa a ação (perms.ts, `semTravas`). */
export const MENSAGEM_TRAVA = 'Há um sorteio ou reabertura em andamento. Tente de novo em instantes.';

/**
 * Recusa de permissão do Instant: no cliente (`@instantdb/core`) vem um `InstantError` com a
 * mensagem "Permission denied: ..."; pelo admin/HTTP, um `body.type` `permission-denied`.
 */
export function ehPermissaoNegada(e: unknown): boolean {
	if (!e || typeof e !== 'object') return false;
	const corpo = (e as { body?: { type?: unknown; message?: unknown } }).body;
	if (corpo?.type === 'permission-denied') return true;
	const msg = (e as { message?: unknown }).message ?? corpo?.message;
	return typeof msg === 'string' && /^permission denied/i.test(msg);
}

/**
 * Com `travas`, para ações que o usuário pode fazer mas que as travas recusam enquanto um sorteio
 * ou uma reabertura do grupo está aberta (sair, remover participante depois do sorteio, editar
 * restrições, encerrar o grupo): a recusa de permissão vira `MENSAGEM_TRAVA`.
 */
export function mensagemDeErro(e: unknown, o: { travas?: boolean } = {}): string {
	if (o.travas && ehPermissaoNegada(e)) return MENSAGEM_TRAVA;
	if (e && typeof e === 'object') {
		const corpo = (e as { body?: { message?: unknown } }).body;
		if (corpo && typeof corpo.message === 'string' && corpo.message) return corpo.message;
		const msg = (e as { message?: unknown }).message;
		if (typeof msg === 'string' && msg) return msg;
	}
	return 'Algo deu errado. Tente de novo.';
}
