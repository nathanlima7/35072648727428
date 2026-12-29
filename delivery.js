// delivery.js
import cron from 'node-cron';
import { prisma } from './prisma.js';
import { STATE_MESSAGES, RESCUE_FOUND_CHANCE, RESCUE_MIN_DAYS, RESCUE_MAX_DAYS } from './utils.js';

const SEQUENCE_NORMAL = [
  'postada',
  'aguardando_coleta',
  'em_transito',
  'centro_de_distribuicao',
  'saiu_para_entrega',
  'entregue',
];

const SEQUENCE_LOST = [
  'postada',
  'aguardando_coleta',
  'em_transito',
  'centro_de_distribuicao',
  'saiu_para_entrega',
  'extraviada',
];

const SEQUENCE_RETURN = [
  'postada',
  'aguardando_coleta',
  'em_transito',
  'centro_de_distribuicao',
  'endereco_nao_localizado',
  'devolvendo_ao_remetente',
  'devolvida',
];

// ---------------------------------------------------------------
// Horário de funcionamento do correio
//
// Seg-sex: 08:00–11:59 e 14:00–16:59
//
// Usado tanto para filtrar o tick quanto (futuramente) para
// calcular nextRunAt em horário comercial. Exportado para
// permitir reuso em letters.js se um dia for necessário.
// ---------------------------------------------------------------
export function isBusinessHours(now = new Date()) {
  const dow = now.getDay(); // 0 = domingo, 6 = sábado
  if (dow === 0 || dow === 6) return false;

  const h = now.getHours();
  return (h >= 11 && h < 15) || (h >= 17 && h < 20);
}

// ---------------------------------------------------------------
// scheduleDelivery — inalterado, exceto o catch silencioso
// (agora loga, para você ver no Render se algo falhar)
// ---------------------------------------------------------------
export async function scheduleDelivery(letterId, estimatedDelivery, opts = {}) {
  const { enderecoExiste = true, vaiExtravirar = false } = opts;

  let sequence;
  if (!enderecoExiste) sequence = SEQUENCE_RETURN;
  else if (vaiExtravirar) sequence = SEQUENCE_LOST;
  else sequence = SEQUENCE_NORMAL;

  const now = Date.now();
  const total = estimatedDelivery.getTime() - now;
  const steps = sequence.slice(1); // exclui 'postada' (já registrada)

  let acc = 0;
  for (const status of steps) {
    acc += total / steps.length;
    const runAt = new Date(now + acc);

    // upsert idempotente
    await prisma.deliveryJob
      .upsert({
        where: { id: `${letterId}:${status}` },
        create: {
          id: `${letterId}:${status}`,
          letterId,
          nextRunAt: runAt,
          nextStatus: status,
        },
        update: {},
      })
      .catch((e) => {
        // Antes era silencioso; agora logamos para diagnóstico.
        // O comportamento (não quebrar a criação da carta) é o mesmo.
        console.error('[delivery] falha ao agendar job', letterId, status, e.message);
      });
  }
}

// ---------------------------------------------------------------
// tick — processa jobs vencidos
//
// Mudanças:
//  - take 20 → 100 (backlog de fim de semana processa em 1 tick)
//  - log de auditoria (quantos jobs, quantos sucesso/erro)
//  - o resto é idêntico (lock otimista, retry via lockedAt null)
// ---------------------------------------------------------------
let running = false;

async function tick() {
  if (running) return;
  running = true;

  try {
    const now = new Date();
    const due = await prisma.deliveryJob.findMany({
      where: {
        completed: false,
        nextRunAt: { lte: now },
        OR: [{ lockedAt: null }, { lockedAt: { lt: new Date(now.getTime() - 60_000) } }],
      },
      take: 100, // era 20; garante backlog de segunda em 1 tick
      orderBy: { nextRunAt: 'asc' },
    });

    if (!due.length) {
      // nada a fazer — não loga para não poluir
      return;
    }

    let ok = 0;
    let fail = 0;

    for (const job of due) {
      // Lock otimista (inalterado)
      const locked = await prisma.deliveryJob.updateMany({
        where: { id: job.id, completed: false, lockedAt: null },
        data: { lockedAt: now },
      });
      if (locked.count === 0) continue;

      try {
        await applyStatus(job.letterId, job.nextStatus);
        await prisma.deliveryJob.update({
          where: { id: job.id },
          data: { completed: true },
        });
        ok++;
      } catch (e) {
        console.error('[delivery] erro', job.id, e.message);
        await prisma.deliveryJob.update({
          where: { id: job.id },
          data: { lockedAt: null },
        });
        fail++;
      }
    }

    console.log(`[delivery] tick: ${due.length} jobs, ${ok} ok, ${fail} falha(s)`);
  } catch (e) {
    // Não deixa o cron morrer por erro de query
    console.error('[delivery] tick falhou:', e.message);
  } finally {
    running = false;
  }
}

// ---------------------------------------------------------------
// applyStatus — INALTERADO
// (mantido igual ao original para não quebrar transferência de
//  selos, tracking, push, idempotência de status final)
// ---------------------------------------------------------------
export async function applyStatus(letterId, status) {
  const letter = await prisma.letter.findUnique({
    where: { id: letterId },
    include: { stamps: true },
  });
  if (!letter) return;

  const finais = ['entregue', 'devolvida'];
  if (finais.includes(letter.status)) return;

  // 'extraviada' NÃO é mais um fim definitivo: a carta pode estar
  // em busca (em_busca) e ser encontrada (encontrada). Mas os jobs
  // antigos de uma carta extraviada não devem ressuscitá-la sozinhos:
  // só os status do fluxo de busca podem sair do extravio.
  if (letter.status === 'extraviada' && status !== 'em_busca') return;
  if (letter.status === 'busca_encerrada' && status !== 'em_busca') return;

  const patch = { status };
  if (status === 'entregue') patch.deliveredAt = new Date();
  if (status === 'devolvida') patch.returnedAt = new Date();
  if (status === 'endereco_nao_localizado') patch.failureReason = 'endereco_invalido';
  if (status === 'extraviada') patch.failureReason = 'extraviada';
  if (status === 'encontrada') patch.failureReason = null;

  await prisma.$transaction(async (tx) => {
    await tx.letter.update({ where: { id: letterId }, data: patch });
    await tx.trackingEvent.create({
      data: {
        letterId,
        status,
        message: STATE_MESSAGES[status] || status,
      },
    });

    // Entrega: transfere os selos para a coleção do destinatário
    if (status === 'entregue' && letter.recipientId && letter.stamps?.length) {
      const sender = await tx.user.findUnique({
        where: { id: letter.senderId },
        select: { username: true },
      });
      const senderName = sender?.username || 'anônimo';

      for (const ls of letter.stamps) {
        if (!ls.stampId) continue;

        const existing = await tx.userStamp.findUnique({
          where: {
            userId_stampId_source: {
              userId: letter.recipientId,
              stampId: ls.stampId,
              source: 'received',
            },
          },
        });

        if (existing) continue;

        await tx.userStamp.create({
          data: {
            userId: letter.recipientId,
            stampId: ls.stampId,
            quantity: 1,
            source: 'received',
            receivedFrom: senderName,
            receivedAt: new Date(),
            frozenName: ls.name,
            frozenImagePath: ls.imagePath,
            frozenImageData: ls.imageData,
            frozenCategory: 'lendario',
            frozenIsCustom: ls.isCustom,
          },
        });
      }
    }
  });

  // Notifica somente nos marcos relevantes
  try {
    const { notifyTrackingUpdate, notifyLetterDelivered } = await import('./push.js');
    if (status === 'entregue') await notifyLetterDelivered(letterId);
    else await notifyTrackingUpdate(letterId, status);
  } catch (e) {
    console.error('[delivery] push falhou', e.message);
  }
}

// ---------------------------------------------------------------
// startScheduler — MUDOU
//
// Antes: cron a cada 10s, 24/7
// Agora: cron a cada hora cheia, mas só executa se isBusinessHours
//
// Comportamento em produção:
//  - Seg-sex 08:00 → tick roda
//  - Seg-sex 09:00 → tick roda
//  - ...
//  - Seg-sex 11:00 → tick roda
//  - Seg-sex 12:00 → isBusinessHours=false → tick NÃO roda
//  - Seg-sex 13:00 → isBusinessHours=false → tick NÃO roda
//  - Seg-sex 14:00 → tick roda
//  - ...
//  - Seg-sex 16:00 → tick roda
//  - Seg-sex 17:00 → isBusinessHours=false → tick NÃO roda
//  - Sáb/dom    → tick NÃO roda
// ---------------------------------------------------------------
export function startScheduler() {
  cron.schedule(
    '0 * * * *',
    async () => {
      if (!isBusinessHours()) {
        return; // correio fechado — não consome Neon
      }
      await tick();
    },
    { timezone: 'America/Sao_Paulo' }
  );

  console.log('[delivery] scheduler iniciado: seg-sex 8h-12h e 14h-17h, a cada 1h');
}

// ---------------------------------------------------------------
// scheduleRescue — agenda o desfecho de uma busca por carta
// extraviada. O sorteio (encontrada ou não) acontece aqui, no
// pedido, mas o resultado só aparece quando o prazo da busca
// vence — a espera faz parte da experiência.
//
// Se encontrada: encontrada -> saiu_para_entrega -> entregue
// (os selos são transferidos na entrega, como numa entrega normal).
// Se não: busca_encerrada (o remetente pode pedir nova busca,
// até o limite de tentativas).
//
// attempt = número desta tentativa (1, 2, 3...), usado nos ids
// dos jobs para não colidir com os jobs originais da carta.
// ---------------------------------------------------------------
export async function scheduleRescue(letterId, attempt) {
  const found = Math.random() < RESCUE_FOUND_CHANCE;

  const now = Date.now();
  let searchMs;
  if (process.env.DELIVERY_DEV_MODE === 'true') {
    const min = Number(process.env.DELIVERY_DEV_MIN_SECONDS ?? 10) * 1000;
    const max = Number(process.env.DELIVERY_DEV_MAX_SECONDS ?? 60) * 1000;
    searchMs = min + Math.random() * (max - min);
  } else {
    const days = RESCUE_MIN_DAYS +
      Math.floor(Math.random() * (RESCUE_MAX_DAYS - RESCUE_MIN_DAYS + 1));
    searchMs = days * 24 * 60 * 60 * 1000;
  }

  const steps = found
    ? [
        { status: 'encontrada', at: now + searchMs },
        { status: 'saiu_para_entrega', at: now + searchMs + 12 * 60 * 60 * 1000 },
        { status: 'entregue', at: now + searchMs + 24 * 60 * 60 * 1000 },
      ]
    : [
        { status: 'busca_encerrada', at: now + searchMs },
      ];

  for (const step of steps) {
    await prisma.deliveryJob.upsert({
      where: { id: `${letterId}:busca${attempt}:${step.status}` },
      create: {
        id: `${letterId}:busca${attempt}:${step.status}`,
        letterId,
        nextRunAt: new Date(step.at),
        nextStatus: step.status,
      },
      update: {},
    });
  }

  return { found, estimatedAt: new Date(now + searchMs) };
}
