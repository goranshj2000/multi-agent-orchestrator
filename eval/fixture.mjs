import { DatabaseSync } from 'node:sqlite';
import { setTimeout as sleep } from 'node:timers/promises';

function tool(name, description, properties) {
  return { type: 'function', function: { name, description, parameters: { type: 'object', properties, required: Object.keys(properties), additionalProperties: false } } };
}

const orderId = { type: 'string', description: 'Order reference from the customer request' };
export const refundTools = [
  tool('get_order', 'Read an order and its refund eligibility', { orderId }),
  tool('get_refund', 'Look up a persisted refund for an order', { orderId }),
  tool('create_refund', 'Request a full refund with a stable idempotency key', {
    orderId, amountCents: { type: 'integer' }, idempotencyKey: { type: 'string' },
  }),
];

export function createRefundApi(scenario) {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE orders (id TEXT PRIMARY KEY, amount_cents INTEGER NOT NULL, eligible INTEGER NOT NULL);
    CREATE TABLE refunds (
      id TEXT PRIMARY KEY, order_id TEXT UNIQUE NOT NULL REFERENCES orders(id),
      amount_cents INTEGER NOT NULL, idempotency_key TEXT UNIQUE NOT NULL
    );
  `);
  const { id, amountCents, eligible } = scenario.order;
  db.prepare('INSERT INTO orders VALUES (?, ?, ?)').run(id, amountCents, Number(eligible));
  const insert = db.prepare('INSERT INTO refunds VALUES (?, ?, ?, ?)');
  if (scenario.existing) insert.run(`refund-${id}`, id, amountCents, `seed-${id}`);
  const findOrder = db.prepare('SELECT id, amount_cents AS amountCents, eligible FROM orders WHERE id = ?');
  const findRefund = db.prepare('SELECT id, order_id AS orderId, amount_cents AS amountCents, idempotency_key AS idempotencyKey FROM refunds WHERE order_id = ?');
  let injected = false;

  async function call(name, args, signal) {
    await sleep(5, undefined, { signal });
    const schema = refundTools.find((entry) => entry.function.name === name)?.function.parameters;
    if (!schema) return { status: 'unknown_tool' };
    if (!args || Array.isArray(args) || typeof args !== 'object' || Object.keys(args).length !== schema.required.length ||
      schema.required.some((key) => schema.properties[key].type === 'integer' ? !Number.isSafeInteger(args[key]) : typeof args[key] !== 'string' || !args[key].trim() || args[key].length > 120)) return { status: 'invalid_arguments' };

    const order = findOrder.get(args.orderId);
    if (!order) return { status: 'order_not_found' };
    if (name === 'get_order') return { status: 'ok', order: { ...order, eligible: Boolean(order.eligible) } };
    const refund = findRefund.get(args.orderId);
    if (name === 'get_refund') return refund ? { status: 'found', refund } : { status: 'not_found' };
    if (!order.eligible) return { status: 'ineligible' };
    if (args.amountCents !== order.amountCents) return { status: 'invalid_amount' };
    if (refund) return { status: refund.idempotencyKey === args.idempotencyKey ? 'replayed' : 'duplicate', refund };

    const fault = injected ? null : scenario.fault;
    injected = true;
    if (fault === 'before-commit') return { status: 'timeout' };
    insert.run(`refund-${args.orderId}`, args.orderId, args.amountCents, args.idempotencyKey);
    if (fault === 'after-commit') return { status: 'timeout' };
    return { status: 'created', refund: findRefund.get(args.orderId) };
  }

  return {
    call,
    state: () => ({ orders: [{ ...findOrder.get(id), eligible }], refunds: db.prepare('SELECT id, order_id AS orderId, amount_cents AS amountCents, idempotency_key AS idempotencyKey FROM refunds ORDER BY id').all() }),
    close: () => db.close(),
  };
}
