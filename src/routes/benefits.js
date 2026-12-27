// Módulo Beneficios: configuración de la tarjeta de fidelidad y el cashback, y consulta de clientes.
const express = require('express');
const { requireAuth, requireOwner, requireModules } = require('../middleware/auth');
const { getSetting, setSetting } = require('../db');
const { decrypt } = require('../utils/crypto');
const benefits = require('../utils/benefits');

const router = express.Router();
router.use(requireAuth);
router.use(requireModules('beneficios'));
router.use(requireOwner);

const ONLINE_SQL = "(channel IN ('chatbot','whatsapp') OR source_channel IN ('chatbot','whatsapp','whatsapp_bot','web')) AND status<>'cancelado'";
const round = (value) => Math.round(Number(value || 0) * 100) / 100;

// Todos los clientes con su saldo calculado. Se leen los movimientos de una vez y se agrupan aquí.
async function memberList(t, config) {
  const [members, moves] = await Promise.all([
    t.all(`SELECT id,name_enc,phone_enc,to_char(created_at AT TIME ZONE $1::text,'YYYY-MM-DD') AS since FROM {s}.benefit_members ORDER BY id DESC`, [t.timezone || 'America/Mexico_City']),
    t.all('SELECT id,member_id,program,kind,amount::float AS amount,order_id,voided,expires_at,created_at FROM {s}.benefit_moves WHERE NOT voided'),
  ]);
  const byMember = new Map();
  for (const move of moves) {
    const key = `${move.member_id}:${move.program}`;
    if (!byMember.has(key)) byMember.set(key, []);
    byMember.get(key).push(move);
  }
  return members.map((member) => {
    const stampMoves = byMember.get(`${member.id}:stamps`) || [];
    const cashMoves = byMember.get(`${member.id}:cashback`) || [];
    const all = [...stampMoves, ...cashMoves];
    return {
      id: Number(member.id), name: decrypt(member.name_enc) || 'Cliente', phone: decrypt(member.phone_enc) || '', since: member.since,
      stamps: benefits.stampView(config, benefits.ledgerState(stampMoves)),
      cashback: benefits.ledgerState(cashMoves),
      redeemed: all.filter((move) => move.kind === 'redeem').length,
      lastAt: all.reduce((last, move) => (new Date(move.created_at) > new Date(last || 0) ? move.created_at : last), null),
    };
  });
}

async function moduleState(req) {
  const t = req.tdb;
  const config = await benefits.loadBenefits(t);
  await benefits.syncBenefits(t, config, { force: true });
  const [products, currency, orders, moves, members] = await Promise.all([
    t.all('SELECT p.id,p.name,p.price::float AS price,c.name AS category FROM {s}.products p LEFT JOIN {s}.categories c ON c.id=p.category_id WHERE p.active=1 ORDER BY p.name'),
    getSetting(t, 'currency', 'MXN'),
    t.get(`SELECT COUNT(*)::int AS orders,COUNT(DISTINCT customer_id)::int AS customers,COALESCE(SUM(total-COALESCE(delivery_fee,0)),0)::float AS amount
           FROM {s}.orders WHERE ${ONLINE_SQL} AND created_at > now() - interval '90 days'`),
    t.get(`SELECT COALESCE(SUM(amount) FILTER (WHERE program='cashback' AND amount>0),0)::float AS cashback_given,
                  COALESCE(SUM(discount) FILTER (WHERE kind='redeem' AND program='cashback'),0)::float AS cashback_used,
                  COALESCE(SUM(amount) FILTER (WHERE program='stamps' AND amount>0),0)::float AS stamps_given,
                  COUNT(*) FILTER (WHERE kind='redeem' AND program='stamps')::int AS cards_used,
                  COALESCE(SUM(discount) FILTER (WHERE kind='redeem'),0)::float AS discount,
                  COUNT(DISTINCT order_id) FILTER (WHERE kind='redeem')::int AS redeem_orders,
                  COALESCE((SELECT SUM(o.total) FROM {s}.orders o WHERE o.id IN (SELECT order_id FROM {s}.benefit_moves WHERE kind='redeem' AND NOT voided AND created_at > now() - interval '30 days')),0)::float AS redeem_sales
           FROM {s}.benefit_moves WHERE NOT voided AND created_at > now() - interval '30 days'`),
    memberList(t, config),
  ]);
  return {
    config, currency,
    options: { colors: benefits.COLORS, icons: benefits.ICONS },
    products: products.map((product) => ({ ...product, id: Number(product.id) })),
    // Para el simulador: cuánto gasta y cada cuánto vuelve el cliente real de este negocio.
    history: { orders: orders.orders, ticket: orders.orders ? round(orders.amount / orders.orders) : 0, perCustomer: orders.customers ? round(orders.orders / orders.customers) : 0 },
    month: moves,
    totals: {
      members: members.length,
      liability: round(members.reduce((sum, member) => sum + member.cashback.balance, 0)),
      holders: members.filter((member) => member.cashback.balance > 0).length,
      rewards: members.reduce((sum, member) => sum + member.stamps.rewards, 0),
      almost: members.filter((member) => member.stamps.progress > 0 && member.stamps.needed - member.stamps.progress <= 2).length,
    },
    members,
  };
}

router.get('/', async (req, res, next) => {
  try { res.set('Cache-Control', 'no-store'); res.json(await moduleState(req)); } catch (error) { next(error); }
});

router.put('/', async (req, res, next) => {
  try {
    const previous = await benefits.loadBenefits(req.tdb);
    const config = benefits.prepareConfig(req.body?.config, previous);
    // Primero se acredita lo pendiente con las reglas anteriores: el cambio aplica a compras nuevas.
    await benefits.syncBenefits(req.tdb, previous, { force: true });
    await setSetting(req.tdb, benefits.SETTING_KEY, JSON.stringify(config));
    require('./storefront').clearStoreCache();
    res.json(await moduleState(req));
  } catch (error) {
    if (error.status) return res.status(error.status).json({ error: error.message });
    next(error);
  }
});

const memberId = (req) => { const id = Number(req.params.id); return Number.isSafeInteger(id) && id > 0 ? id : 0; };

router.get('/members/:id', async (req, res, next) => {
  try {
    const config = await benefits.loadBenefits(req.tdb);
    await benefits.ensureBenefitsSchema(req.tdb);
    const member = await req.tdb.get('SELECT * FROM {s}.benefit_members WHERE id=$1', [memberId(req)]);
    if (!member) return res.status(404).json({ error: 'Cliente no encontrado' });
    res.json({ id: Number(member.id), phone: decrypt(member.phone_enc) || '', ...await benefits.memberCard(req.tdb, config, member) });
  } catch (error) { next(error); }
});

// Corrección a mano: un sello que faltó, un saldo de cortesía o un canje hecho en mostrador.
router.post('/members/:id/adjust', async (req, res, next) => {
  try {
    const program = req.body?.program === 'stamps' ? 'stamps' : 'cashback';
    const amount = program === 'stamps' ? Math.trunc(Number(req.body?.amount)) : round(req.body?.amount);
    const note = String(req.body?.note || '').replace(/\s+/g, ' ').trim().slice(0, 160);
    if (!Number.isFinite(amount) || !amount || Math.abs(amount) > (program === 'stamps' ? 100 : 100000)) return res.status(400).json({ error: 'Escribe una cantidad válida' });
    if (note.length < 3) return res.status(400).json({ error: 'Escribe el motivo del ajuste' });
    const config = await benefits.loadBenefits(req.tdb);
    await benefits.syncBenefits(req.tdb, config, { force: true });
    await req.tdb.tx(async (tx) => {
      const member = await tx.get('SELECT id FROM {s}.benefit_members WHERE id=$1 FOR UPDATE', [memberId(req)]);
      if (!member) throw benefits.fail('Cliente no encontrado', 404);
      const { balance } = (await benefits.memberBalances(tx, member.id))[program];
      if (amount < 0 && balance + amount < -0.001) throw benefits.fail('No puedes quitar más de lo que tiene', 409);
      await benefits.addMove(tx, member.id, program, 'adjust', amount, { note, actor: req.user.username, expiresAt: amount > 0 ? benefits.expiry(config[program], new Date()) : null });
    });
    res.json({ ok: true });
  } catch (error) {
    if (error.status) return res.status(error.status).json({ error: error.message });
    next(error);
  }
});

module.exports = router;
