<script lang="ts">
	// Aba Sorteio do organizador: contagem, data prevista, botão Sortear, status ao vivo do pedido
	// (pending → running → done/failed) com a fase do worker (`phase` do `useCommand`), "Tentar de
	// novo", refazer, reabrir o grupo para novos participantes e restrições.
	// Nunca mostra pares: o organizador só enxerga o próprio (regra `pares.view`).
	import { db } from '#lib/instant.js';
	import {
		dataBr,
		erroReabertura,
		estadoPainel,
		pedidoDe,
		reabertoEm,
		type ReaberturaBruta,
		type SorteioBruto
	} from '#lib/grupo/consultas.js';
	import {
		bannerRemovidoAposSorteio,
		confirmacaoReabrir,
		confirmacaoRefazer,
		contarAtivos,
		contarViram,
		LIMITE_RODADAS,
		motivoNaoSortear,
		PALAVRA_REABRIR,
		PALAVRA_REFAZER,
		rodadasNestaAbertura
	} from '#lib/grupo/regras.js';
	import ConfirmarAcao from '#lib/components/ConfirmarAcao.svelte';
	import AvisoSorteio from '#lib/components/AvisoSorteio.svelte';
	import Restricoes, { type RestricaoLista } from '#lib/components/Restricoes.svelte';
	import type { ParticipanteLista } from '#lib/components/Participantes.svelte';
	import { Button } from '#lib/components/ui/button/index.js';
	import ShuffleIcon from '@lucide/svelte/icons/shuffle';
	import RotateCcwIcon from '@lucide/svelte/icons/rotate-ccw';
	import LoaderIcon from '@lucide/svelte/icons/loader-circle';
	import CheckIcon from '@lucide/svelte/icons/check';
	import TriangleAlertIcon from '@lucide/svelte/icons/triangle-alert';
	import LockIcon from '@lucide/svelte/icons/lock';
	import DoorOpenIcon from '@lucide/svelte/icons/door-open';

	let {
		grupo,
		sorteios,
		reaberturas = [],
		participantes,
		restricoes,
		refazerAberto = $bindable(false)
	}: {
		grupo: {
			id: string;
			codigo?: string | null;
			titulo?: string | null;
			status: string;
			rodadaAtual: number;
			rodadaBase?: number | null;
			dataSorteioPrevista?: string | number | null;
		};
		/** Linhas de `sorteios` do grupo: só para o concluído da rodada e a rodada/criação do pedido. */
		sorteios: SorteioBruto[];
		/** Linhas de `reaberturas`: a data da última reabertura concluída e a criação do pedido. */
		reaberturas?: ReaberturaBruta[];
		participantes: ParticipanteLista[];
		restricoes: RestricaoLista[];
		/** A página abre o refazer (ex.: logo depois de remover alguém após o sorteio). */
		refazerAberto?: boolean;
	} = $props();

	// O pedido mais recente do grupo de cada command: estado, fase, erro e recusa do envio.
	const sorteio = db.useCommand('sorteio', { latest: () => ({ grupo: grupo?.id }) });
	const reabertura = db.useCommand('reabertura', { latest: () => ({ grupo: grupo?.id }) });

	const pedido = $derived(pedidoDe(sorteio, sorteios));
	const estado = $derived(estadoPainel(grupo.rodadaAtual, pedido, sorteios, grupo.rodadaBase, reabertoEm(reaberturas)));
	/** "Rodada N de 3": conta só as rodadas desde a última abertura. */
	const nesta = $derived(rodadasNestaAbertura(grupo));
	const ativos = $derived(contarAtivos(participantes));
	const viram = $derived(contarViram(participantes, grupo.rodadaAtual));
	const encerrado = $derived(grupo.status === 'encerrado');
	const removidoApos = $derived(bannerRemovidoAposSorteio(grupo.status, grupo.rodadaAtual, participantes));
	// Reabertura esperando o worker (ou sendo enviada): a regra recusa sorteios novos até ela terminar.
	const reabrindo = $derived(reabertura.open || reabertura.sending);
	const conf = $derived.by(() => {
		if (reabrindo) return { permitido: false as const, motivo: 'Reabrindo…' };
		return confirmacaoRefazer({
			rodadaAtual: grupo.rodadaAtual,
			rodadaBase: grupo.rodadaBase,
			ativos,
			viram,
			removidoAposSorteio: removidoApos
		});
	});
	const motivoSortear = $derived(reabrindo ? 'Reabrindo…' : motivoNaoSortear(ativos));
	const temRodada = $derived(nesta < LIMITE_RODADAS);
	const reaberto = $derived(grupo.status === 'aberto' && grupo.rodadaAtual > 0);
	// Reabrir: grupo sorteado e nenhum sorteio em andamento (sem limite de rodadas).
	const podeReabrir = $derived(grupo.status === 'sorteado' && estado.tipo !== 'andamento');
	const confReabrir = $derived(confirmacaoReabrir({ viram }));
	const sorteadoEm = $derived(
		estado.tipo === 'concluido' ? estado.sorteio?.finishedAt : estado.tipo === 'erro' ? estado.concluido?.finishedAt : null
	);
	const erroReabrir = $derived(erroReabertura(grupo.status, pedidoDe(reabertura, reaberturas), sorteadoEm));
	let reabrirAberto = $state(false);
	// Com sorteio ou reabertura aberta, as travas recusam mudar restrições (perms.ts): nem oferece.
	const restricoesEditaveis = $derived(!encerrado && estado.tipo !== 'andamento' && !reabrindo && temRodada);
	const ativosLista = $derived(participantes.filter((p) => !p.removido).map((p) => ({ id: p.id, apelido: p.apelido })));

	let erroPedido = $state<string | null>(null);
	let avisoRefazer = $state<string | null>(null);
	let confirmarAberto = $state(false);

	// Pedido externo de refazer: abre a confirmação, ou explica por que não dá.
	$effect(() => {
		if (!refazerAberto) return;
		refazerAberto = false;
		abrirRefazer();
	});

	function abrirRefazer() {
		avisoRefazer = null;
		if (estado.tipo === 'andamento') return void (avisoRefazer = 'Já há um sorteio em andamento.');
		if (!conf.permitido) return void (avisoRefazer = conf.motivo);
		confirmarAberto = true;
	}

	/**
	 * Pede a próxima rodada (`rodadaAtual + 1`); o worker faz o resto. O envio nunca lança: a recusa
	 * (rodada já pedida, limite de pedidos, sem conexão...) volta em `sorteio.rejected`, com a mensagem
	 * da declaração. Devolve essa mensagem, ou `null` se o servidor aceitou o pedido.
	 */
	async function pedirSorteio(): Promise<string | null> {
		await sorteio({ grupo: grupo.id, rodada: grupo.rodadaAtual + 1 });
		return sorteio.rejected?.message ?? null;
	}

	async function sortear() {
		if (!sorteio.canSend) return;
		erroPedido = null;
		erroPedido = await pedirSorteio();
	}

	/** Pede a reabertura; o worker apaga os pares e devolve o grupo para `aberto`. */
	async function reabrir() {
		await reabertura({ grupo: grupo.id });
		if (reabertura.rejected) throw new Error(reabertura.rejected.message);
	}

	async function refazer() {
		const recusa = await pedirSorteio();
		if (recusa) throw new Error(recusa);
	}

	// Fase do worker (embaralhando → sorteando), gravada no pedido. Em sorteios rápidos quase não aparece.
	const nomeFase: Record<string, string> = {
		embaralhando: 'Embaralhando os nomes...',
		sorteando: 'Sorteando os pares...',
		pronto: 'Pronto!',
		erro: 'Algo deu errado.'
	};
	const fase = $derived(sorteio.phase ? (nomeFase[sorteio.phase] ?? null) : null);

	const passos = ['pending', 'running', 'done'] as const;
	const nomePasso: Record<string, string> = { pending: 'Na fila', running: 'Sorteando', done: 'Pronto' };
</script>

<div class="flex flex-col gap-5">
	<dl class="grid grid-cols-3 gap-2 text-center">
		<div class="rounded-xl border-2 bg-ceu p-2 text-tinta shadow-sm">
			<dt class="text-[0.65rem] font-black tracking-wider uppercase">Ativos</dt>
			<dd class="text-2xl font-black" data-testid="contagem-ativos">{ativos}</dd>
		</div>
		<div class="rounded-xl border-2 bg-lima p-2 text-tinta shadow-sm">
			<dt class="text-[0.65rem] font-black tracking-wider uppercase">Previsto</dt>
			<dd class="text-base leading-8 font-black">{dataBr(grupo.dataSorteioPrevista) ?? '—'}</dd>
		</div>
		<div class="rounded-xl border-2 bg-rosa p-2 text-tinta shadow-sm">
			<dt class="text-[0.65rem] font-black tracking-wider uppercase">Rodada</dt>
			<dd class="text-2xl font-black" data-testid="rodada">{nesta}<span class="text-base">/{LIMITE_RODADAS}</span></dd>
		</div>
	</dl>

	<section class="flex flex-col gap-3 rounded-xl border-2 bg-card p-4 shadow-md" aria-live="polite" data-testid="painel-sorteio">
		{#if estado.tipo === 'andamento'}
			{@const atual = estado.pedido.status}
			<h3 class="text-lg font-black">
				{nesta === 0 ? 'Sorteando...' : `Refazendo o sorteio (rodada ${nesta + 1})...`}
			</h3>
			<ol class="flex items-center gap-2" data-testid="status-sorteio" data-status={atual}>
				{#each passos as p, i (p)}
					{@const feito = passos.indexOf(atual as (typeof passos)[number]) > i}
					{@const agora = atual === p}
					<li
						class="flex flex-1 items-center justify-center gap-1.5 rounded-lg border-2 px-2 py-2 text-xs font-black uppercase sm:text-sm {feito
							? 'bg-lima text-tinta'
							: agora
								? 'animate-pulse bg-primary'
								: 'bg-muted text-muted-foreground'}"
					>
						{#if feito}<CheckIcon class="size-4" />{:else if agora}<LoaderIcon class="size-4 animate-spin" />{/if}
						{nomePasso[p]}
					</li>
				{/each}
			</ol>
			{#if fase}
				<p class="font-bold" data-testid="fase-sorteio" data-fase={sorteio.phase}>{fase}</p>
			{/if}
			<p class="text-sm text-muted-foreground">Pode fechar a página: o sorteio continua no servidor.</p>
		{:else}
			{#if estado.tipo === 'concluido' || (estado.tipo === 'erro' && estado.concluido)}
				{@const s = estado.tipo === 'concluido' ? estado.sorteio : estado.concluido}
				<div class="flex items-start gap-3">
					<span class="grid size-10 shrink-0 place-items-center rounded-full border-2 bg-lima text-tinta">
						<CheckIcon />
					</span>
					<div>
						<h3 class="text-lg font-black" data-testid="sorteio-feito">
							Sorteio feito{#if s?.finishedAt}{' '}em {dataBr(s.finishedAt)}{/if} (rodada {nesta} de {LIMITE_RODADAS})
						</h3>
						<p class="text-sm text-muted-foreground">
							Os pares são secretos: nem você, como organizador, vê quem tirou quem.
							<span data-testid="viram">{viram} de {ativos} já abriram o próprio par.</span>
						</p>
					</div>
				</div>
				{#if estado.tipo === 'concluido' && grupo.status === 'sorteado' && !removidoApos && grupo.codigo}
					<AvisoSorteio
						grupoId={grupo.id}
						codigo={grupo.codigo}
						titulo={grupo.titulo ?? 'Amigo secreto'}
						rodada={grupo.rodadaAtual}
						variante="botao"
					/>
				{/if}
			{/if}

			{#if estado.tipo === 'erro'}
				<div class="flex items-start gap-3 rounded-lg border-2 border-destructive bg-destructive/10 p-3" role="alert">
					<TriangleAlertIcon class="mt-0.5 shrink-0 text-destructive" />
					<div class="flex flex-col gap-2">
						<p class="font-bold" data-testid="erro-sorteio">
							O sorteio da rodada {nesta + 1} falhou: {estado.pedido.erro ?? 'erro desconhecido'}
						</p>
						{#if encerrado}
							<p class="text-sm">O grupo está encerrado.</p>
						{:else if temRodada && nesta >= 1}
							<!-- Refazer que falhou: tentar de novo é refazer, com a mesma confirmação. -->
							<Button
								class="self-start border-2 font-bold afunda"
								disabled={!conf.permitido}
								onclick={abrirRefazer}
								data-testid="tentar-de-novo"
							>
								<RotateCcwIcon /> Tentar de novo
							</Button>
							{#if !conf.permitido}<p class="text-sm font-bold" data-testid="motivo-tentar">{conf.motivo}</p>{/if}
						{:else if temRodada}
							<Button
								class="self-start border-2 font-bold afunda"
								disabled={!!motivoSortear || !sorteio.canSend}
								onclick={sortear}
								data-testid="tentar-de-novo"
							>
								{#if sorteio.sending}<LoaderIcon class="animate-spin" />{:else}<RotateCcwIcon />{/if}
								Tentar de novo
							</Button>
							{#if motivoSortear}<p class="text-sm font-bold" data-testid="motivo-tentar">{motivoSortear}</p>{/if}
						{:else}
							<p class="text-sm font-bold">Limite de rodadas atingido</p>
						{/if}
					</div>
				</div>
			{:else if estado.tipo === 'nunca'}
				<div>
					{#if reaberto}
						<h3 class="text-lg font-black" data-testid="grupo-reaberto">Grupo reaberto para novos participantes</h3>
						<p class="text-sm text-muted-foreground">
							O sorteio anterior foi desfeito e o código voltou a funcionar. Quando todo mundo tiver entrado, sorteie de
							novo.
						</p>
					{:else}
						<h3 class="text-lg font-black">Tudo pronto para sortear?</h3>
						<p class="text-sm text-muted-foreground">
							O sorteio é feito no servidor e cada pessoa vê só quem tirou. Cada abertura do grupo tem até {LIMITE_RODADAS} sorteios (o primeiro e até {LIMITE_RODADAS - 1} refeitos).
						</p>
					{/if}
				</div>
				{#if encerrado}
					<p class="text-sm font-bold">O grupo está encerrado.</p>
				{:else}
					<Button
						size="lg"
						class="self-start border-2 text-base font-black afunda"
						disabled={!!motivoSortear || !sorteio.canSend}
						onclick={sortear}
						data-testid="botao-sortear"
					>
						{#if sorteio.sending}<LoaderIcon class="animate-spin" />{:else}<ShuffleIcon />{/if}
						Sortear
					</Button>
					{#if motivoSortear}<p class="text-sm font-bold" data-testid="motivo-sortear">{motivoSortear}</p>{/if}
				{/if}
			{/if}

			{#if estado.tipo === 'concluido' && !encerrado}
				<div class="flex flex-col gap-2 border-t-2 border-dashed pt-3">
					{#if conf.permitido}
						<Button variant="outline" class="self-start border-2 font-bold afunda" onclick={abrirRefazer} data-testid="botao-refazer">
							<RotateCcwIcon /> Refazer sorteio
						</Button>
					{:else}
						<Button variant="outline" class="self-start border-2 font-bold" disabled data-testid="botao-refazer">
							<LockIcon /> Refazer sorteio
						</Button>
						<p class="text-sm font-bold" data-testid="motivo-refazer">{conf.motivo}</p>
					{/if}
				</div>
			{/if}
			{#if podeReabrir}
				<div class="flex flex-col gap-2 border-t-2 border-dashed pt-3">
					<Button
						variant="outline"
						class="self-start border-2 font-bold afunda"
						disabled={reabrindo}
						onclick={() => (reabrirAberto = true)}
						data-testid="botao-reabrir"
					>
						{#if reabrindo}<LoaderIcon class="animate-spin" /> Reabrindo…{:else}<DoorOpenIcon /> Reabrir grupo para novos participantes{/if}
					</Button>
					{#if erroReabrir}
						<p role="alert" class="text-sm font-bold text-destructive" data-testid="erro-reabrir">
							Não deu para reabrir: {erroReabrir}
						</p>
					{/if}
				</div>
			{/if}
			{#if avisoRefazer}<p role="alert" class="text-sm font-bold text-destructive">{avisoRefazer}</p>{/if}
			{#if erroPedido}<p role="alert" class="text-sm font-bold text-destructive">{erroPedido}</p>{/if}
		{/if}
	</section>

	<Restricoes grupoId={grupo.id} participantes={ativosLista} {restricoes} editavel={restricoesEditaveis} />
</div>

{#if conf.permitido}
	<ConfirmarAcao
		bind:aberto={confirmarAberto}
		titulo={removidoApos ? 'Refazer o sorteio sem quem saiu' : 'Refazer o sorteio'}
		texto={conf.texto}
		exigir={conf.nivel === 'forte' ? PALAVRA_REFAZER : undefined}
		rotuloConfirmar="Refazer sorteio"
		destrutivo={conf.nivel === 'forte'}
		aoConfirmar={refazer}
	>
		<p class="text-xs text-muted-foreground">
			Esta será a rodada {nesta + 1} de {LIMITE_RODADAS}.
		</p>
	</ConfirmarAcao>
{/if}

{#if podeReabrir}
	<ConfirmarAcao
		bind:aberto={reabrirAberto}
		titulo="Reabrir grupo para novos participantes"
		texto={confReabrir.texto}
		exigir={confReabrir.nivel === 'forte' ? PALAVRA_REABRIR : undefined}
		rotuloConfirmar="Reabrir grupo"
		destrutivo={confReabrir.nivel === 'forte'}
		aoConfirmar={reabrir}
	>
		<p class="text-xs text-muted-foreground">
			O código do grupo volta a funcionar para quem faltou entrar. Depois, é só sortear de novo.
		</p>
	</ConfirmarAcao>
{/if}
