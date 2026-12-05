<script lang="ts">
	// "Você tirou": um cartão pequeno no topo do grupo que não mostra o par. Tocar nele abre um
	// modal com o nome e as respostas do perfil de quem a pessoa tirou; ela fecha quando terminar de
	// ler. Assim ninguém ao lado lê o nome só porque a pessoa abriu o app, e um perfil longo não
	// estica a página. O modal fecha sozinho quando a aba vai para segundo plano.
	// Na primeira vez da rodada o cartão vem como "revelar" e o modal abre com confete; ao abrir
	// gravamos `viuParNaRodada = rodadaAtual` (é isso que o refazer conta como "já viu").
	import type { DefCampo } from '@amigo/dominio';
	import { db } from '#lib/instant.js';
	import { respostasVisiveis, type RespostaBruta } from '#lib/grupo/consultas.js';
	import RespostasPerfil from '#lib/components/RespostasPerfil.svelte';
	import * as Dialog from '#lib/components/ui/dialog/index.js';
	import GiftIcon from '@lucide/svelte/icons/gift';
	import SparklesIcon from '@lucide/svelte/icons/sparkles';
	import EyeIcon from '@lucide/svelte/icons/eye';

	let {
		meuParticipanteId,
		viuParNaRodada,
		rodadaAtual,
		receptor,
		campos
	}: {
		meuParticipanteId: string;
		viuParNaRodada: number | null | undefined;
		rodadaAtual: number;
		receptor: { apelido: string; respostas: RespostaBruta[] };
		campos: DefCampo[];
	} = $props();

	const jaViu = $derived(viuParNaRodada === rodadaAtual);
	let abriuAgora = $state(false);
	const visto = $derived(jaViu || abriuAgora);
	let modalAberto = $state(false);
	// Confete só na revelação (primeira abertura da rodada nesta tela).
	let comConfete = $state(false);
	const respostas = $derived(respostasVisiveis(campos, receptor.respostas));

	function abrir() {
		comConfete = !visto;
		abriuAgora = true;
		modalAberto = true;
	}

	// Grava "vi o par" na primeira abertura da rodada.
	let gravando = false;
	$effect(() => {
		if (!abriuAgora || jaViu || gravando) return;
		gravando = true;
		db.transact(db.tx.participantes[meuParticipanteId]!.update({ viuParNaRodada: rodadaAtual }))
			.catch(() => {})
			.finally(() => (gravando = false));
	});

	// Ao sair da aba (trocar de app, bloquear a tela), o modal fecha.
	$effect(() => {
		const aoMudar = () => {
			if (document.visibilityState === 'hidden') modalAberto = false;
		};
		document.addEventListener('visibilitychange', aoMudar);
		return () => document.removeEventListener('visibilitychange', aoMudar);
	});

	const cores = ['bg-rosa', 'bg-lima', 'bg-ceu', 'bg-primary', 'bg-amber-300'];
	const confete = Array.from({ length: 22 }, (_, i) => ({
		cor: cores[i % cores.length],
		x: Math.round(Math.random() * 100),
		atraso: 150 + Math.round(Math.random() * 300),
		giro: Math.round(Math.random() * 720 - 360),
		queda: 160 + Math.round(Math.random() * 200)
	}));
</script>

<section data-testid="voce-tirou" data-aberto={visto}>
	<button
		type="button"
		class="relative flex w-full items-center gap-3 overflow-hidden rounded-2xl border-2 bg-primary p-3 text-left shadow-lg afunda sm:p-4"
		onclick={abrir}
		aria-haspopup="dialog"
		data-testid="revelar"
	>
		<span class="bg-pontos pointer-events-none absolute inset-0 opacity-30" aria-hidden="true"></span>
		<span
			class="relative grid size-12 shrink-0 place-items-center rounded-xl border-2 bg-rosa text-tinta shadow-md {visto
				? ''
				: 'motion-safe:animate-bounce'}"
		>
			<GiftIcon class="size-6" />
		</span>
		<span class="relative min-w-0 flex-1">
			<span class="block text-xs font-black tracking-widest uppercase">
				{visto ? 'Seu amigo secreto' : 'O sorteio saiu!'}
			</span>
			<span class="block text-lg leading-tight font-black">
				{visto ? 'Toque para ver quem você tirou' : 'Toque para revelar quem você tirou'}
			</span>
		</span>
		<span class="relative grid size-9 shrink-0 place-items-center rounded-lg border-2 bg-background" aria-hidden="true">
			<EyeIcon class="size-5" />
		</span>
	</button>
	<p class="mt-1.5 text-center text-xs font-semibold text-muted-foreground">Confira longe de olhares curiosos.</p>
</section>

<Dialog.Root bind:open={modalAberto}>
	<Dialog.Content
		class="modal-par max-h-[85dvh] gap-5 overflow-y-auto overflow-x-hidden border-2 bg-background p-5 sm:max-w-md"
		data-testid="modal-par"
	>
		{#if comConfete}
			<div class="pointer-events-none absolute inset-x-0 top-0 h-0" aria-hidden="true">
				{#each confete as c, i (i)}
					<span
						class="confete absolute top-0 block h-3 w-2 rounded-[1px] border border-black {c.cor}"
						style="left: {c.x}%; animation-delay: {c.atraso}ms; --giro: {c.giro}deg; --queda: {c.queda}px"
					></span>
				{/each}
			</div>
		{/if}

		<Dialog.Header class="gap-1 text-left">
			<p class="flex items-center gap-1.5 text-sm font-black tracking-widest uppercase">
				<SparklesIcon class="size-4" /> Você tirou
			</p>
			<Dialog.Title
				class="mt-1 inline-block w-fit max-w-full -rotate-1 rounded-xl border-2 bg-primary px-4 py-1 text-4xl font-black break-words shadow-md sm:text-5xl"
				data-testid="nome-tirado"
			>
				{receptor.apelido}
			</Dialog.Title>
			<Dialog.Description class="sr-only">Seu amigo secreto e as dicas do perfil</Dialog.Description>
		</Dialog.Header>

		{#if respostas.length === 0}
			<p class="rounded-xl border-2 border-dashed px-3 py-2 text-sm font-semibold">
				{receptor.apelido} ainda não preencheu o perfil. Volte mais tarde para ver as dicas.
			</p>
		{:else}
			<RespostasPerfil {respostas} />
		{/if}

		<Dialog.Close
			class="rounded-xl border-2 bg-background px-4 py-2.5 font-black shadow-sm afunda"
			data-testid="fechar-par"
		>
			Fechar
		</Dialog.Close>
	</Dialog.Content>
</Dialog.Root>

<style>
	/* O modal cresce a partir de pequeno, com um leve giro e um "quique" no fim. */
	:global(.modal-par[data-state='open']) {
		animation: crescer 0.5s cubic-bezier(0.34, 1.56, 0.64, 1);
	}
	@keyframes crescer {
		0% {
			transform: scale(0.2) rotate(-10deg);
			opacity: 0;
		}
		60% {
			opacity: 1;
		}
		100% {
			transform: scale(1) rotate(0);
			opacity: 1;
		}
	}
	.confete {
		animation: cair 1.4s cubic-bezier(0.2, 0.6, 0.4, 1) forwards;
		opacity: 0;
	}
	@keyframes cair {
		0% {
			transform: translateY(-10px) rotate(0);
			opacity: 1;
		}
		100% {
			transform: translateY(var(--queda)) rotate(var(--giro));
			opacity: 0;
		}
	}
	@media (prefers-reduced-motion: reduce) {
		:global(.modal-par[data-state='open']) {
			animation: none;
		}
		.confete {
			display: none;
		}
	}
</style>
