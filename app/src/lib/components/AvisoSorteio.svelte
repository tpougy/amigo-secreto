<script lang="ts">
	// Organizador avisa o grupo de que o sorteio saiu: compartilha o link /sorteio/?c=<CODIGO>
	// (prévia própria no WhatsApp/Teams) pelo Web Share ou, sem ele, copia texto + link.
	// `faixa`: destaque no topo da página do grupo (vira uma linha discreta depois de enviado).
	// `botao`: na aba Sorteio, ao lado do "Sorteio feito".
	import { linkSorteio, textoAvisoSorteio } from '#lib/navegacao.js';
	import { avisoEnviado, marcarAvisoEnviado } from '#lib/avisoSorteio.svelte.js';
	import { Button } from '#lib/components/ui/button/index.js';
	import { toast } from 'svelte-sonner';
	import MegaphoneIcon from '@lucide/svelte/icons/megaphone';
	import PartyPopperIcon from '@lucide/svelte/icons/party-popper';
	import CheckIcon from '@lucide/svelte/icons/check';

	let {
		grupoId,
		codigo,
		titulo,
		rodada,
		variante
	}: { grupoId: string; codigo: string; titulo: string; rodada: number; variante: 'faixa' | 'botao' } = $props();

	const enviado = $derived(avisoEnviado(grupoId, rodada));
	const link = $derived(linkSorteio(window.location.origin, codigo));
	const texto = $derived(textoAvisoSorteio(titulo));

	async function compartilhar() {
		if (typeof navigator.share === 'function') {
			try {
				await navigator.share({ title: titulo, text: texto, url: link });
				marcarAvisoEnviado(grupoId, rodada);
			} catch (e) {
				if ((e as { name?: string })?.name !== 'AbortError') toast.error('Não foi possível compartilhar.');
			}
			return;
		}
		try {
			await navigator.clipboard.writeText(`${texto}\n${link}`);
			marcarAvisoEnviado(grupoId, rodada);
			toast.success('Aviso copiado! Cole no grupo da turma.');
		} catch {
			toast.error('Não foi possível copiar. Copie o link: ' + link);
		}
	}
</script>

{#if variante === 'faixa'}
	{#if enviado}
		<div class="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm font-semibold text-muted-foreground" data-testid="aviso-sorteio-enviado">
			<CheckIcon class="size-4 shrink-0" /> Aviso do sorteio enviado.
			<button type="button" class="font-bold text-foreground underline underline-offset-2" onclick={compartilhar}>
				Compartilhar de novo
			</button>
		</div>
	{:else}
		<div class="flex flex-col gap-3 rounded-xl border-2 bg-lima p-4 text-tinta shadow-md sm:flex-row sm:items-center" data-testid="aviso-sorteio">
			<PartyPopperIcon class="size-6 shrink-0" />
			<p class="flex-1 font-bold">Sorteio feito! Avise a turma que já dá para ver quem cada um tirou.</p>
			<Button class="shrink-0 border-2 font-bold afunda" onclick={compartilhar} data-testid="botao-aviso-sorteio">
				<MegaphoneIcon /> Compartilhar aviso
			</Button>
		</div>
	{/if}
{:else}
	<Button variant="secondary" class="self-start border-2 font-bold afunda" onclick={compartilhar} data-testid="botao-aviso-sorteio-painel">
		{#if enviado}<CheckIcon />{:else}<MegaphoneIcon />{/if} Compartilhar aviso do sorteio
	</Button>
{/if}
