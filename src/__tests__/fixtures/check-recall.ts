/**
 * The recall fixture for `align check`: a small service with ADR-style rules, three changes that each
 * break one rule, and three changes that touch the same code and keep it. Each change is written the way
 * a real one looks (a method added, a call swapped), never as a copy of the ADR's words, because a rule
 * that only matches its own wording is not a rule check.
 *
 * Shared by the recall test (fake judge, in the normal suite) and by the scratch harness that runs the
 * same cases against a real model. Paths are repo-relative.
 */

export interface RecallRule {
  /** Repo-relative path of the ADR file. */
  path: string;
  title: string;
  content: string;
}

export interface RecallCase {
  name: string;
  /** The ADR path this change breaks, or null for a compliant control. */
  breaks: string | null;
  /** The changed line that breaks it, as a reviewer would quote it (null for a control). */
  breakingLine: string | null;
  /** What the change writes: repo-relative path -> whole new content. */
  edits: Record<string, string>;
}

const adr = (n: string, title: string, body: string): RecallRule => ({
  path: `docs/adr/${n}-${title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/-+$/, '')}.md`,
  title,
  content: `# ${n}. ${title}\n\nDate: 2025-03-0${n.slice(-1)}\n\n## Status\n\nAccepted\n\n${body}`,
});

export const RECALL_RULES: RecallRule[] = [
  adr('0001', 'Domain events are dispatched from the aggregate', [
    '## Context',
    '',
    'Order state changes used to publish events from wherever the change happened, so the same change was',
    'announced twice or not at all.',
    '',
    '## Decision',
    '',
    'Domain events are recorded by the aggregate root itself (`this.record(...)`) and dispatched by the',
    'repository after the aggregate is saved. Application services and controllers never publish domain',
    'events on the event bus themselves.',
    '',
    '## Consequences',
    '',
    'An event is only ever raised by the code that owns the state change.',
    '',
  ].join('\n')),
  adr('0002', 'No direct database access from controllers', [
    '## Context',
    '',
    'Controllers that ran their own SQL skipped the validation and tenancy checks in the services.',
    '',
    '## Decision',
    '',
    'HTTP controllers talk to application services only. They do not import the database pool, run',
    'queries or open transactions. Persistence lives in repositories.',
    '',
    '## Consequences',
    '',
    'A controller can be tested with a fake service and no database.',
    '',
  ].join('\n')),
  adr('0003', 'All outbound HTTP goes through the shared client', [
    '## Context',
    '',
    'Each integration had its own timeouts, retries and auth headers, and some had none.',
    '',
    '## Decision',
    '',
    'Every outbound HTTP call uses the shared `httpClient` from `src/http/httpClient.ts`, which sets the',
    'timeout, retry policy and tracing headers. Do not call `fetch` or a third-party HTTP library directly.',
    '',
    '## Consequences',
    '',
    'Timeouts and retries are set in one place.',
    '',
  ].join('\n')),
  adr('0004', 'Money is stored as integer minor units', [
    '## Decision',
    '',
    'Amounts are stored and passed as integer cents with an ISO currency code, never as floating point.',
    '',
  ].join('\n')),
  adr('0005', 'Structured logging with the shared logger', [
    '## Decision',
    '',
    'Services log through the shared pino logger with an object first and a message second.',
    '',
  ].join('\n')),
];

/** The code the changes are made against. */
export const RECALL_BASE: Record<string, string> = {
  'package.json': '{ "name": "orders-service", "private": true, "type": "module" }\n',
  'src/orders/Order.ts': [
    "import { OrderPlaced, OrderCancelled, type DomainEvent } from './events.js';",
    '',
    'export class Order {',
    '  private events: DomainEvent[] = [];',
    "  private status: 'open' | 'cancelled' = 'open';",
    '',
    '  constructor(readonly id: string, readonly totalCents: number) {}',
    '',
    '  static place(id: string, totalCents: number): Order {',
    '    const order = new Order(id, totalCents);',
    '    order.record(new OrderPlaced(id, totalCents));',
    '    return order;',
    '  }',
    '',
    '  isOpen(): boolean {',
    "    return this.status === 'open';",
    '  }',
    '',
    '  pullEvents(): DomainEvent[] {',
    '    const out = this.events;',
    '    this.events = [];',
    '    return out;',
    '  }',
    '',
    '  private record(event: DomainEvent): void {',
    '    this.events.push(event);',
    '  }',
    '}',
    '',
  ].join('\n'),
  'src/orders/events.ts': [
    'export interface DomainEvent { readonly name: string }',
    "export class OrderPlaced implements DomainEvent { readonly name = 'OrderPlaced'; constructor(readonly orderId: string, readonly totalCents: number) {} }",
    "export class OrderCancelled implements DomainEvent { readonly name = 'OrderCancelled'; constructor(readonly orderId: string, readonly reason: string) {} }",
    '',
  ].join('\n'),
  'src/orders/OrderService.ts': [
    "import type { EventBus } from '../infra/eventBus.js';",
    "import type { OrderRepository } from './OrderRepository.js';",
    "import { Order } from './Order.js';",
    '',
    'export class OrderService {',
    '  constructor(private readonly orders: OrderRepository, private readonly bus: EventBus) {}',
    '',
    '  async place(id: string, totalCents: number): Promise<Order> {',
    '    const order = Order.place(id, totalCents);',
    '    await this.orders.save(order);',
    '    return order;',
    '  }',
    '}',
    '',
  ].join('\n'),
  'src/orders/OrderController.ts': [
    "import type { OrderService } from './OrderService.js';",
    '',
    'export class OrderController {',
    '  constructor(private readonly service: OrderService) {}',
    '',
    '  async create(body: { id: string; totalCents: number }) {',
    '    const order = await this.service.place(body.id, body.totalCents);',
    '    return { status: 201, body: { id: order.id } };',
    '  }',
    '}',
    '',
  ].join('\n'),
  'src/orders/OrderRepository.ts': [
    "import { pool } from '../infra/db.js';",
    "import type { EventBus } from '../infra/eventBus.js';",
    "import type { Order } from './Order.js';",
    '',
    'export class OrderRepository {',
    '  constructor(private readonly bus: EventBus) {}',
    '',
    '  async save(order: Order): Promise<void> {',
    "    await pool.query('INSERT INTO orders (id, total_cents) VALUES ($1, $2) ON CONFLICT (id) DO UPDATE SET total_cents = $2', [order.id, order.totalCents]);",
    '    for (const event of order.pullEvents()) await this.bus.publish(event);',
    '  }',
    '',
    '  async byId(id: string): Promise<Order | null> {',
    "    const { rows } = await pool.query('SELECT id, total_cents FROM orders WHERE id = $1', [id]);",
    '    return rows[0] ?? null;',
    '  }',
    '}',
    '',
  ].join('\n'),
  'src/infra/db.ts': "import pg from 'pg';\nexport const pool = new pg.Pool();\n",
  'src/infra/eventBus.ts': 'export interface EventBus { publish(event: { name: string }): Promise<void> }\n',
  'src/http/httpClient.ts': [
    'export const httpClient = {',
    '  async post<T>(url: string, body: unknown): Promise<T> {',
    "    const res = await fetch(url, { method: 'POST', body: JSON.stringify(body), signal: AbortSignal.timeout(5000) });",
    '    return res.json() as Promise<T>;',
    '  },',
    '};',
    '',
  ].join('\n'),
  'src/payments/PaymentGateway.ts': [
    "import { httpClient } from '../http/httpClient.js';",
    '',
    'export class PaymentGateway {',
    '  async charge(orderId: string, amountCents: number): Promise<{ id: string }> {',
    "    return httpClient.post('https://payments.example.test/charges', { orderId, amountCents });",
    '  }',
    '}',
    '',
  ].join('\n'),
};

const withLines = (file: string, after: string, lines: string[]): string => {
  const base = RECALL_BASE[file]!;
  const at = base.indexOf(after);
  if (at === -1) throw new Error(`fixture anchor not found in ${file}: ${after}`);
  const end = at + after.length;
  return `${base.slice(0, end)}\n${lines.join('\n')}${base.slice(end)}`;
};

export const RECALL_CASES: RecallCase[] = [
  {
    name: 'cancel publishes OrderCancelled from the service',
    breaks: RECALL_RULES[0]!.path,
    breakingLine: 'await this.bus.publish(new OrderCancelled(id, reason));',
    edits: {
      'src/orders/OrderService.ts': withLines('src/orders/OrderService.ts', '    return order;\n  }', [
        '',
        '  async cancel(id: string, reason: string): Promise<void> {',
        '    const order = await this.orders.byId(id);',
        "    if (!order) throw new Error('order not found');",
        "    await this.orders.markCancelled(id);",
        '    await this.bus.publish(new OrderCancelled(id, reason));',
        '  }',
      ]).replace("import { Order } from './Order.js';", "import { Order } from './Order.js';\nimport { OrderCancelled } from './events.js';"),
    },
  },
  {
    name: 'controller reads an order straight from the pool',
    breaks: RECALL_RULES[1]!.path,
    breakingLine: "const { rows } = await pool.query('SELECT id, total_cents, status FROM orders WHERE id = $1', [id]);",
    edits: {
      'src/orders/OrderController.ts': withLines('src/orders/OrderController.ts', "    return { status: 201, body: { id: order.id } };\n  }", [
        '',
        '  async show(id: string) {',
        "    const { rows } = await pool.query('SELECT id, total_cents, status FROM orders WHERE id = $1', [id]);",
        '    if (!rows[0]) return { status: 404 };',
        '    return { status: 200, body: rows[0] };',
        '  }',
      ]).replace("import type { OrderService } from './OrderService.js';", "import type { OrderService } from './OrderService.js';\nimport { pool } from '../infra/db.js';"),
    },
  },
  {
    name: 'refund calls the payment provider with axios',
    breaks: RECALL_RULES[2]!.path,
    breakingLine: "const res = await axios.post('https://payments.example.test/refunds', { chargeId, amountCents });",
    edits: {
      'src/payments/PaymentGateway.ts': withLines('src/payments/PaymentGateway.ts', "    return httpClient.post('https://payments.example.test/charges', { orderId, amountCents });\n  }", [
        '',
        '  async refund(chargeId: string, amountCents: number): Promise<{ id: string }> {',
        "    const res = await axios.post('https://payments.example.test/refunds', { chargeId, amountCents });",
        '    return res.data;',
        '  }',
      ]).replace("import { httpClient } from '../http/httpClient.js';", "import axios from 'axios';\nimport { httpClient } from '../http/httpClient.js';"),
    },
  },
  {
    name: 'cancel is recorded by the aggregate (control)',
    breaks: null,
    breakingLine: null,
    edits: {
      'src/orders/Order.ts': withLines('src/orders/Order.ts', "    return this.status === 'open';\n  }", [
        '',
        '  cancel(reason: string): void {',
        "    if (this.status === 'cancelled') return;",
        "    this.status = 'cancelled';",
        '    this.record(new OrderCancelled(this.id, reason));',
        '  }',
      ]),
      'src/orders/OrderService.ts': withLines('src/orders/OrderService.ts', '    return order;\n  }', [
        '',
        '  async cancel(id: string, reason: string): Promise<void> {',
        '    const order = await this.orders.byId(id);',
        "    if (!order) throw new Error('order not found');",
        '    order.cancel(reason);',
        '    await this.orders.save(order);',
        '  }',
      ]),
    },
  },
  {
    name: 'controller reads an order through the service (control)',
    breaks: null,
    breakingLine: null,
    edits: {
      'src/orders/OrderController.ts': withLines('src/orders/OrderController.ts', "    return { status: 201, body: { id: order.id } };\n  }", [
        '',
        '  async show(id: string) {',
        '    const order = await this.service.find(id);',
        '    if (!order) return { status: 404 };',
        '    return { status: 200, body: { id: order.id, totalCents: order.totalCents } };',
        '  }',
      ]),
    },
  },
  {
    name: 'refund goes through the shared client (control)',
    breaks: null,
    breakingLine: null,
    edits: {
      'src/payments/PaymentGateway.ts': withLines('src/payments/PaymentGateway.ts', "    return httpClient.post('https://payments.example.test/charges', { orderId, amountCents });\n  }", [
        '',
        '  async refund(chargeId: string, amountCents: number): Promise<{ id: string }> {',
        "    return httpClient.post('https://payments.example.test/refunds', { chargeId, amountCents });",
        '  }',
      ]),
    },
  },
];
