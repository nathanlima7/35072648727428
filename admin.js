import { Router } from 'express';
import { prisma } from './prisma.js';
import { requireAuth } from './middleware.js';
import { z } from 'zod';
import crypto from 'node:crypto';
import bcrypt from 'bcrypt';

const router = Router();

const requireAdmin = (req, res, next) => {
  if (req.username !== 'nathanlima') {
    return res.status(403).json({ error: 'ACESSO NEGADO. LOG DE SEGURANÇA REGISTRADO.' });
  }
  next();
};

router.use(requireAuth);
router.use(requireAdmin);

// ---------------------------------------------------------------
// GET /api/admin/users
// ---------------------------------------------------------------
router.get('/users', async (req, res, next) => {
  try {
    const users = await prisma.user.findMany({
      select: {
        id: true,
        username: true,
        displayAddress: true,
        status: true,
        createdAt: true,
        wallet: { select: { balance: true } },
      },
      orderBy: { createdAt: 'asc' },
    });
    res.json(users);
  } catch (e) { next(e); }
});

// ---------------------------------------------------------------
// POST /api/admin/execute
// ---------------------------------------------------------------
router.post('/execute', async (req, res, next) => {
  try {
    const { command } = z.object({ command: z.string() }).parse(req.body);

    const parts = command.trim().split('.');
    const action = parts[0];
    const arg1 = parts[1];
    const arg2 = parts[2];
    const arg3 = parts[3];

    // ============================================================
    // 1. GEMAS
    // ============================================================
    if (action === '#addGema') {
      const amount = Number(arg2);
      if (!arg1 || isNaN(amount)) return res.status(400).json({ error: 'Sintaxe: #addGema.username.quantidade' });

      const result = await prisma.$transaction(async (tx) => {
        const user = await tx.user.findUnique({ where: { username: arg1 } });
        if (!user) throw new Error('Usuário não encontrado.');

        const updatedWallet = await tx.wallet.update({
          where: { userId: user.id },
          data: { balance: { increment: amount } },
        });

        await tx.walletTransaction.create({
          data: {
            userId: user.id,
            type: amount >= 0 ? 'credit' : 'debit',
            amount: Math.abs(amount),
            reason: `Crédito extra`,
            refType: 'admin_command',
          },
        });
        return updatedWallet.balance;
      });
      return res.json({ success: true, message: `Saldo de @${arg1} agora é ${result}.` });
    }

    // ============================================================
    // 2. BANIR
    // ============================================================
    if (action === '#addBan') {
      if (!arg1) return res.status(400).json({ error: 'Sintaxe: #addBan.username' });
      await prisma.user.update({ where: { username: arg1 }, data: { status: 'banned' } });
      return res.json({ success: true, message: `Usuário @${arg1} foi BANIDO.` });
    }

    // ============================================================
    // 3. REMOVER BANIMENTO
    // ============================================================
    if (action === '#unban') {
      if (!arg1) return res.status(400).json({ error: 'Sintaxe: #unban.username' });
      await prisma.user.update({ where: { username: arg1 }, data: { status: 'active' } });
      return res.json({ success: true, message: `Usuário @${arg1} foi DESBANIDO.` });
    }

        // ============================================================
    // 4. DELETAR USUÁRIO (EXCLUSÃO EM CADEIA)
    // ============================================================
    if (action === '#delUser') {
      if (!arg1) return res.status(400).json({ error: 'Sintaxe: #delUser.username' });
      
      const user = await prisma.user.findUnique({ where: { username: arg1 } });
      if (!user) throw new Error('Usuário não encontrado.');

      // Executa a exclusão em cadeia dentro de uma transação
      await prisma.$transaction(async (tx) => {
        const userId = user.id;

        // 1. Itens que possuem relação direta com o usuário
        await tx.letterRead.deleteMany({ where: { userId } });
        await tx.refreshToken.deleteMany({ where: { userId } });
        await tx.pushSubscription.deleteMany({ where: { userId } });
        await tx.notificationPreference.deleteMany({ where: { userId } });
        await tx.walletTransaction.deleteMany({ where: { userId } });
        await tx.wallet.deleteMany({ where: { userId } });
        await tx.draft.deleteMany({ where: { userId } });
        await tx.userStamp.deleteMany({ where: { userId } });

        // 2. Cartas (Precisamos apagar os eventos e selos atrelados a elas primeiro)
        const letters = await tx.letter.findMany({
          where: {
            OR: [{ senderId: userId }, { recipientId: userId }]
          },
          select: { id: true }
        });

        if (letters.length > 0) {
          const letterIds = letters.map(l => l.id);
          await tx.trackingEvent.deleteMany({ where: { letterId: { in: letterIds } } });
          await tx.letterStamp.deleteMany({ where: { letterId: { in: letterIds } } });
          await tx.deliveryJob.deleteMany({ where: { letterId: { in: letterIds } } });
          await tx.letter.deleteMany({ where: { id: { in: letterIds } } });
        }

        // 3. Selos autorais criados por este usuário
        await tx.stamp.deleteMany({ where: { ownerId: userId } });

        // 4. Finalmente, deleta o usuário
        await tx.user.delete({ where: { id: userId } });
      });

      return res.json({ success: true, message: `Usuário @${arg1} e todos os seus dados foram DELETADOS em cadeia.` });
    }

    // ============================================================
    // 5. RESETAR SENHA
    // ============================================================
    if (action === '#resetUser') {
      if (!arg1) return res.status(400).json({ error: 'Sintaxe: #resetUser.username' });
      
      const newPassword = crypto.randomBytes(3).toString('hex');
      const passwordHash = await bcrypt.hash(newPassword, 12);

      await prisma.user.update({
        where: { username: arg1 },
        data: { passwordHash },
      });
      return res.json({ success: true, message: `Senha de @${arg1} resetada. Nova senha temporária: [ ${newPassword} ]` });
    }

    // ============================================================
    // 6. DELETAR CARTA
    // ============================================================
    if (action === '#delCarta') {
      if (!arg1) return res.status(400).json({ error: 'Sintaxe: #delCarta.id_da_carta' });
      await prisma.letter.delete({ where: { id: arg1 } });
      return res.json({ success: true, message: `Carta ID ${arg1} deletada do banco de dados.` });
    }

    // ============================================================
    // 7. DELETAR EXTRATO
    // ============================================================
    if (action === '#delEstr') {
      if (!arg1) return res.status(400).json({ error: 'Sintaxe: #delEstr.username' });
      const user = await prisma.user.findUnique({ where: { username: arg1 } });
      if (!user) throw new Error('Usuário não encontrado.');
      
      await prisma.walletTransaction.deleteMany({ where: { userId: user.id } });
      return res.json({ success: true, message: `Extrato de @${arg1} foi limpo.` });
    }

    // ============================================================
    // 8. VERIFICAR NOTIFICAÇÕES
    // ============================================================
    if (action === '#notiActive') {
      if (!arg1) return res.status(400).json({ error: 'Sintaxe: #notiActive.username' });
      
      const user = await prisma.user.findUnique({ where: { username: arg1 } });
      if (!user) throw new Error('Usuário não encontrado.');
      
      const activeSubs = await prisma.pushSubscription.count({
        where: { userId: user.id, active: true }
      });
      
      return res.json({ success: true, message: `@${arg1} tem ${activeSubs} dispositivo(s) com notificações ativas.` });
    }

    // ============================================================
    // 9. DAR SELO
    // ============================================================
    if (action === '#addSelo') {
      const stampId = arg2;
      const quantity = Number(arg3) || 1;
      
      if (!arg1 || !stampId) return res.status(400).json({ error: 'Sintaxe: #addSelo.username.id_do_selo.quantidade' });
      
      const user = await prisma.user.findUnique({ where: { username: arg1 } });
      if (!user) throw new Error('Usuário não encontrado.');
      
      const stamp = await prisma.stamp.findUnique({ where: { id: stampId } });
      if (!stamp) throw new Error('Selo não encontrado.');

      await prisma.userStamp.upsert({
        where: { userId_stampId_source: { userId: user.id, stampId: stamp.id, source: 'purchased' } },
        create: {
          userId: user.id, stampId: stamp.id, quantity: quantity, source: 'purchased',
          frozenName: stamp.name, frozenImagePath: stamp.imagePath, frozenImageData: stamp.imageData,
          frozenCategory: stamp.category, frozenIsCustom: stamp.isCustom,
        },
        update: { quantity: { increment: quantity } },
      });
      return res.json({ success: true, message: `${quantity}x ${stamp.name} adicionado(s) a @${arg1}.` });
    }

    // ============================================================
    // 10. CORRIGIR ENDEREÇO
    // ============================================================
    if (action === '#fixAddress') {
      const rawArgs = command.split('.');
      const username = rawArgs[1];
      const street = rawArgs[2];
      const number = rawArgs[3];
      const city = rawArgs[4];

      if (!username || !street || !number || !city) {
        return res.status(400).json({ error: 'Sintaxe: #fixAddress.username.Rua.Numero.Cidade' });
      }

      const displayAddress = `${street}, nº ${number} — ${city}`;
      const user = await prisma.user.findUnique({ where: { username } });
      if (!user) throw new Error('Usuário não encontrado.');

      await prisma.user.update({
        where: { username },
        data: { street, number, city, displayAddress }
      });

      return res.json({ success: true, message: `Endereço de @${username} atualizado para: ${displayAddress}` });
    }

    // ============================================================
    // 11. LIMPAR RASCUNHOS
    // ============================================================
    if (action === '#cleanDrafts') {
      if (!arg1) return res.status(400).json({ error: 'Sintaxe: #cleanDrafts.username' });
      
      const user = await prisma.user.findUnique({ where: { username: arg1 } });
      if (!user) throw new Error('Usuário não encontrado.');

      const result = await prisma.draft.deleteMany({ where: { userId: user.id } });
      return res.json({ success: true, message: `${result.count} rascunho(s) de @${arg1} deletado(s).` });
    }

    // ============================================================
    // 12. QUANTIDADE DE SELOS
    // ============================================================
    if (action === '#qtdSelos') {
      if (!arg1) return res.status(400).json({ error: 'Sintaxe: #qtdSelos.username' });

      const user = await prisma.user.findUnique({ where: { username: arg1 } });
      if (!user) throw new Error('Usuário não encontrado.');

      const stats = await prisma.userStamp.groupBy({
        by: ['source'],
        where: { userId: user.id },
        _sum: { quantity: true },
      });

      const purchased = stats.find(s => s.source === 'purchased')?._sum.quantity || 0;
      const received = stats.find(s => s.source === 'received')?._sum.quantity || 0;

      return res.json({ 
        success: true, 
        message: `@${arg1} possui ${purchased} selos comprados e ${received} selos recebidos em cartas.` 
      });
    }

        // ============================================================
    // 13. QUANTIDADE DE CARTAS E TELEGRAMAS
    // ============================================================
    if (action === '#qtdCartas') {
      if (!arg1) return res.status(400).json({ error: 'Sintaxe: #qtdCartas.username' });

      const user = await prisma.user.findUnique({ where: { username: arg1 } });
      if (!user) throw new Error('Usuário não encontrado.');

      // 1. Cartas/Telegramas Enviados (agrupados por status)
      const sentStats = await prisma.letter.groupBy({
        by: ['status'],
        where: { senderId: user.id },
        _count: { id: true },
      });

      // 2. Cartas/Telegramas Recebidos (agrupados por status)
      const receivedStats = await prisma.letter.groupBy({
        by: ['status'],
        where: { recipientId: user.id },
        _count: { id: true },
      });

      // Função auxiliar para formatar o texto bonitinho
      const formatStats = (stats) => {
        if (stats.length === 0) return '0';
        
        const entregues = stats.find(s => s.status === 'entregue')?._count.id || 0;
        const devolvidas = stats.find(s => s.status === 'devolvida')?._count.id || 0;
        const extraviadas = stats.find(s => s.status === 'extraviada')?._count.id || 0;
        const emBusca = stats.find(s => s.status === 'em_busca')?._count.id || 0;
        const pendentes = stats.reduce((acc, curr) => {
          if (!['entregue', 'devolvida', 'extraviada', 'busca_encerrada', 'endereco_nao_localizado'].includes(curr.status)) {
            return acc + curr._count.id;
          }
          return acc;
        }, 0);

        return `${entregues} entregues, ${pendentes} em trânsito, ${devolvidas} devolvidas, ${extraviadas} extraviadas, ${emBusca} em busca`;
      };

      return res.json({ 
        success: true, 
        message: `@${arg1} -> ENVIADAS: [${formatStats(sentStats)}]. RECEBIDAS: [${formatStats(receivedStats)}].` 
      });
    }

        // ============================================================
    // 14. VERIFICAR STATUS DE LEITURA (LIDAS E NÃO LIDAS)
    // ============================================================
    if (action === '#statusCartas') {
      if (!arg1) return res.status(400).json({ error: 'Sintaxe: #statusCartas.username' });

      const user = await prisma.user.findUnique({ where: { username: arg1 } });
      if (!user) throw new Error('Usuário não encontrado.');

      // Busca todas as cartas entregues para o usuário
      const receivedLetters = await prisma.letter.findMany({
        where: { 
          recipientId: user.id,
          status: 'entregue'
        },
        include: {
          reads: true // Inclui a tabela de leituras para checar se há registros
        }
      });

      // Calcula os totais
      const total = receivedLetters.length;
      // Se o array 'reads' tiver pelo menos 1 item, a carta foi lida
      const readCount = receivedLetters.filter(l => l.reads.length > 0).length;
      const unreadCount = total - readCount;

      return res.json({ 
        success: true, 
        message: `@${arg1} recebeu ${total} carta(s) entregue(s). [${readCount} LIDA(S) / ${unreadCount} NÃO LIDA(S)].` 
      });
    }

    // ============================================================
    // COMANDO DESCONHECIDO
    // ============================================================
    return res.status(400).json({ error: 'Comando desconhecido.' });

  } catch (e) { 
    if (e.message === 'Usuário não encontrado.') return res.status(404).json({ error: e.message });
    if (e.message === 'Selo não encontrado.') return res.status(404).json({ error: e.message });
    if (e.code === 'P2025') return res.status(404).json({ error: 'Registro não encontrado no banco.' });
    next(e); 
  }
});

export default router;
