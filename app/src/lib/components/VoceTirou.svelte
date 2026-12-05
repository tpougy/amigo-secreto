<script lang="ts">
	// "Você tirou": o par do usuário na rodada atual, com as respostas do perfil de quem ele tirou.
	// Na primeira vez da rodada o par vem embrulhado: a pessoa toca para revelar, e só então
	// gravamos `viuParNaRodada = rodadaAtual` (é isso que o refazer conta como "já viu").
	// Depois de revelado, o par fica numa carta virada de costas: o nome e o perfil só aparecem
	// enquanto a pessoa segura a carta (mouse, toque ou Espaço/Enter), para ninguém ao lado ler a
	// tela ao abrir o app. "Manter aberta" deixa a carta virada para cima para ler o perfil com calma;
	// a carta volta a fechar ao recarregar a página ou quando a aba fica em segundo plano.
	// Logo após revelar pela primeira vez, a carta começa aberta (a pessoa acabou de pedir para ver).
	import type { DefCampo } from '@amigo/dominio';
	import { db } from '#lib/instant.js';
	import { respostasVisiveis, type RespostaBruta } from '#lib/grupo/consultas.js';
	import RespostasPerfil from '#lib/components/RespostasPerfil.svelte';
	import GiftIcon from '@lucide/svelte/icons/gift';
	import SparklesIcon from '@lucide/svelte/icons/sparkles';
	import HandIcon from '@lucide/svelte/icons/hand';
	import EyeIcon from '@lucide/svelte/icons/eye';
	import EyeOffIcon from '@lucide/svelte/icons/eye-off';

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
	const aberto = $derived(jaViu || abriuAgora);
	const respostas = $derived(respostasVisiveis(campos, receptor.respostas));

	// Carta: `fixa` = "manter aberta"; `segurando` = enquanto o dedo/botão/tecla está pressionado.
	let fixa = $state(false);
	let segurando = $state(false);
	const visivel = $derived(fixa || segurando);

	function revelar() {
		abriuAgora = true;
		fixa = true;
	}
	function soltar() {
		segurando = false;
	}
	function pressionar(e: PointerEvent) {
		if (e.button !== 0) return;
		(e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
		segurando = true;
	}
	function tecla(e: KeyboardEvent, baixo: boolean) {
		if (e.key !== ' ' && e.key !== 'Enter') return;
		e.preventDefault();
		segurando = baixo;
	}

	// Ao sair da aba (trocar de app, bloquear a tela), a carta fecha.
	$effect(() => {
		const aoMudar = () => {
			if (document.visibilityState === 'hidden') {
				fixa = false;
				segurando = false;
			}
		};
		document.addEventListener('visibilitychange', aoMudar);
		window.addEventListener('blur', soltar);
		return () => {
			document.removeEventListener('visibilitychange', aoMudar);
			window.removeEventListener('blur', soltar);
		};
	});

	// Grava "vi o par" quando o par está visível e ainda não foi gravado nesta rodada.
	let gravando = false;
	$effect(() => {
		if (!aberto || jaViu || gravando) return;
		gravando = true;
		db.transact(db.tx.participantes[meuParticipanteId]!.update({ viuParNaRodada: rodadaAtual }))
			.catch(() => {})
			.finally(() => (gravando = false));
	});

	const cores = ['bg-rosa', 'bg-lima', 'bg-ceu', 'bg-primary', 'bg-amber-300'];
	const confete = Array.from({ length: 22 }, (_, i) => ({
		cor: cores[i % cores.length],
		x: Math.round(Math.random() * 100),
		atraso: Math.round(Math.random() * 300),
		giro: Math.round(Math.random() * 720 - 360),
		queda: 120 + Math.round(Math.random() * 160)
	}));
</script>

<section
	class="relative overflow-hidden rounded-2xl border-2 bg-primary shadow-lg"
	aria-live="polite"
	data-testid="voce-tirou"
	data-aberto={aberto}
	data-visivel={aberto && visivel}
>
	<div class="bg-pontos pointer-events-none absolute inset-0 opacity-30" aria-hidden="true"></div>

	{#if !aberto}
		<div class="relative flex flex-col items-center gap-4 px-5 py-8 text-center">
			<span class="grid size-20 place-items-center rounded-2xl border-2 bg-rosa text-tinta shadow-md motion-safe:animate-bounce">
				<GiftIcon class="size-10" />
			</span>
			<div>
				<p class="text-sm font-black tracking-widest uppercase">O sorteio saiu!</p>
				<h2 class="text-2xl font-black sm:text-3xl">Quem você tirou?</h2>
			</div>
			<button
				type="button"
				class="rounded-xl border-2 bg-background px-6 py-3 text-lg font-black shadow-md afunda"
				onclick={revelar}
				data-testid="revelar"
			>
				Revelar meu amigo secreto
			</button>
			<p class="text-xs font-semibold">Confira longe de olhares curiosos.</p>
		</div>
	{:else}
		{#if abriuAgora}
			<div class="pointer-events-none absolute inset-x-0 top-0 h-0" aria-hidden="true">
				{#each confete as c, i (i)}
					<span
						class="confete absolute top-0 block h-3 w-2 rounded-[1px] border border-black {c.cor}"
						style="left: {c.x}%; animation-delay: {c.atraso}ms; --giro: {c.giro}deg; --queda: {c.queda}px"
					></span>
				{/each}
			</div>
		{/if}
		<div class="relative flex flex-col gap-3 px-4 py-5 sm:px-6">
			<!-- A carta: costas e frente empilhadas na mesma célula; a frente só é legível virada. -->
			<div
				role="button"
				tabindex="0"
				aria-pressed={visivel}
				aria-label={visivel ? 'Seu amigo secreto' : 'Segure para ver quem você tirou'}
				class="carta grid select-none {fixa ? '' : 'touch-none'}"
				class:virada={visivel}
				onpointerdown={pressionar}
				onpointerup={soltar}
				onpointercancel={soltar}
				onlostpointercapture={soltar}
				onkeydown={(e) => tecla(e, true)}
				onkeyup={(e) => tecla(e, false)}
				oncontextmenu={(e) => e.preventDefault()}
				data-testid="carta"
			>
				<div
					class="face costas flex min-h-48 flex-col items-center justify-center gap-3 rounded-2xl border-2 bg-rosa px-5 py-8 text-center text-tinta shadow-md"
					aria-hidden={visivel}
				>
					<div class="bg-pontos pointer-events-none absolute inset-0 rounded-2xl opacity-40" aria-hidden="true"></div>
					<span class="relative grid size-14 place-items-center rounded-xl border-2 bg-background shadow-sm">
						<HandIcon class="size-7" />
					</span>
					<p class="relative text-xl font-black">Segure para ver</p>
					<p class="relative text-xs font-semibold">Quem você tirou fica escondido até você segurar a carta.</p>
				</div>

				<div
					class="face frente flex flex-col gap-4 rounded-2xl border-2 bg-background px-4 py-5 text-left shadow-md sm:px-6"
					aria-hidden={!visivel}
					inert={!visivel}
				>
					<div class={abriuAgora ? 'revela' : ''}>
						<p class="flex items-center gap-1.5 text-sm font-black tracking-widest uppercase">
							<SparklesIcon class="size-4" /> Você tirou
						</p>
						<h2
							class="mt-1 inline-block -rotate-1 rounded-xl border-2 bg-primary px-4 py-1 text-4xl font-black break-words shadow-md sm:text-5xl"
							data-testid="nome-tirado"
						>
							{receptor.apelido}
						</h2>
					</div>

					{#if respostas.length === 0}
						<p class="rounded-xl border-2 border-dashed bg-background/70 px-3 py-2 text-sm font-semibold">
							{receptor.apelido} ainda não preencheu o perfil. Volte mais tarde para ver as dicas.
						</p>
					{:else}
						<RespostasPerfil {respostas} />
					{/if}
				</div>
			</div>

			<button
				type="button"
				class="flex items-center justify-center gap-2 self-center rounded-xl border-2 bg-background px-4 py-2 text-sm font-black shadow-sm afunda"
				aria-pressed={fixa}
				onclick={() => (fixa = !fixa)}
				data-testid="manter-aberta"
			>
				{#if fixa}
					<EyeOffIcon class="size-4" /> Esconder
				{:else}
					<EyeIcon class="size-4" /> Manter aberta
				{/if}
			</button>
		</div>
	{/if}
</section>

<style>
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
	.revela {
		animation: pulo 0.5s cubic-bezier(0.34, 1.56, 0.64, 1);
	}
	@keyframes pulo {
		0% {
			transform: scale(0.6) rotate(-6deg);
			opacity: 0;
		}
		100% {
			transform: scale(1) rotate(0);
			opacity: 1;
		}
	}
	.carta {
		perspective: 1200px;
		cursor: pointer;
		-webkit-touch-callout: none;
		-webkit-tap-highlight-color: transparent;
	}
	.carta:focus-visible {
		outline: 3px solid currentColor;
		outline-offset: 4px;
		border-radius: 1rem;
	}
	.face {
		grid-area: 1 / 1;
		position: relative;
		backface-visibility: hidden;
		-webkit-backface-visibility: hidden;
		transition: transform 0.45s cubic-bezier(0.34, 1.3, 0.64, 1);
	}
	.costas {
		transform: rotateY(0deg);
	}
	.frente {
		transform: rotateY(180deg);
	}
	.carta.virada .costas {
		transform: rotateY(-180deg);
	}
	.carta.virada .frente {
		transform: rotateY(0deg);
	}
	@media (prefers-reduced-motion: reduce) {
		.face {
			transition: none;
		}
		.carta:not(.virada) .frente,
		.carta.virada .costas {
			visibility: hidden;
		}
		.confete {
			display: none;
		}
		.revela {
			animation: none;
		}
	}
</style>
