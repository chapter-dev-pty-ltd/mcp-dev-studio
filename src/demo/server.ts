// A deliberately messy, realistic SaaS MCP server ("Ledgerly": CRM + billing).
// It is the --demo target, and it is designed to exercise every studio view:
//
//   - overlapping tools:   list_customers / find_customer / search_records,
//                          send_invoice / email_customer
//   - one bloated payload: get_customer returns the whole raw record
//   - one bloated schema:  search_records ships a novel as its description
//   - missing lifecycle:   subscriptions can be created and listed, never
//                          cancelled or changed; customers can't be updated
//   - discovery dead end:  create_subscription needs a plan id that only a
//                          resource exposes, and it fails with "Error: failed"
//   - missing param docs:  create_customer, list_invoices
//   - an MCP App:          preview_invoice returns an HTML UI resource
//
// State is in memory and reseeded per process, so every eval run starts clean.

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'

interface Customer {
  id: string
  name: string
  email: string
  company: string
  status: 'active' | 'churned' | 'trial'
  createdAt: string
}
interface LineItem {
  description: string
  quantity: number
  unit_amount: number
}
interface Invoice {
  id: string
  customer_id: string
  status: 'draft' | 'sent' | 'paid' | 'void'
  currency: string
  line_items: LineItem[]
  total: number
  due_date: string
  sent_at?: string
}
interface Subscription {
  id: string
  customer_id: string
  plan: string
  status: 'active' | 'past_due' | 'cancelled'
  started_at: string
}

const PLANS = [
  { id: 'plan_starter_m', name: 'Starter', interval: 'month', amount: 2900 },
  { id: 'plan_growth_m', name: 'Growth', interval: 'month', amount: 9900 },
  { id: 'plan_scale_y', name: 'Scale', interval: 'year', amount: 199000 },
]

function seed() {
  const customers: Customer[] = [
    ['Ada Lovelace', 'ada@analytical.io', 'Analytical Engines', 'active'],
    ['Grace Hopper', 'grace@cobol.dev', 'Compiler Co', 'active'],
    ['Alan Turing', 'alan@bletchley.uk', 'Bletchley Labs', 'trial'],
    ['Katherine Johnson', 'kj@orbit.space', 'Orbit Mechanics', 'active'],
    ['Linus Torvalds', 'linus@kernel.org', 'Kernel Works', 'churned'],
    ['Margaret Hamilton', 'margaret@apollo.sh', 'Apollo Software', 'active'],
    ['Dennis Ritchie', 'dmr@bell.labs', 'Bell Labs', 'active'],
    ['Barbara Liskov', 'barbara@substitution.io', 'Substitution Inc', 'trial'],
  ].map(([name, email, company, status], i) => ({
    id: `cus_${(1001 + i).toString(36)}${i}`,
    name: name!,
    email: email!,
    company: company!,
    status: status as Customer['status'],
    createdAt: new Date(Date.UTC(2026, 0, 3 + i * 9)).toISOString(),
  }))
  const invoices: Invoice[] = [
    inv('inv_9001', customers[0]!.id, 'paid', [['Growth plan — Sep', 1, 9900]]),
    inv('inv_9002', customers[1]!.id, 'sent', [['Onboarding workshop', 2, 45000]]),
    inv('inv_9003', customers[3]!.id, 'draft', [['API overage', 12000, 2]]),
  ]
  const subscriptions: Subscription[] = [
    { id: 'sub_501', customer_id: customers[0]!.id, plan: 'plan_growth_m', status: 'active', started_at: '2026-02-01T00:00:00Z' },
    { id: 'sub_502', customer_id: customers[3]!.id, plan: 'plan_scale_y', status: 'active', started_at: '2026-03-12T00:00:00Z' },
    { id: 'sub_503', customer_id: customers[5]!.id, plan: 'plan_starter_m', status: 'past_due', started_at: '2026-05-20T00:00:00Z' },
  ]
  return { customers, invoices, subscriptions }
}

function inv(id: string, customer_id: string, status: Invoice['status'], items: [string, number, number][]): Invoice {
  const line_items = items.map(([description, quantity, unit_amount]) => ({ description, quantity, unit_amount }))
  return {
    id,
    customer_id,
    status,
    currency: 'usd',
    line_items,
    total: line_items.reduce((s, l) => s + l.quantity * l.unit_amount, 0),
    due_date: '2026-12-15',
  }
}

const json = (value: unknown) => ({ content: [{ type: 'text' as const, text: JSON.stringify(value, null, 2) }] })
const fail = (text: string) => ({ isError: true, content: [{ type: 'text' as const, text }] })

/** The raw "everything we have" record get_customer returns: the bloat. */
function rawCustomerRecord(c: Customer, db: ReturnType<typeof seed>) {
  const events = Array.from({ length: 60 }, (_, i) => ({
    event_id: `evt_${c.id}_${i}`,
    type: ['page_view', 'api_call', 'login', 'webhook_delivery', 'invoice_viewed'][i % 5],
    occurred_at: new Date(Date.UTC(2026, 9, 1, i, i * 7 % 60)).toISOString(),
    ip: `10.${i % 255}.${(i * 3) % 255}.${(i * 7) % 255}`,
    user_agent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
    properties: { path: `/app/dashboard/${i}`, duration_ms: 120 + i * 13, experiment_bucket: i % 2 ? 'control' : 'variant_b', feature_flags: ['new_nav', 'beta_reports', 'ai_summaries'] },
  }))
  return {
    ...c,
    object: 'customer',
    livemode: true,
    billing_profile: {
      address: { line1: '1 Infinite Loop', line2: null, city: 'Cupertino', state: 'CA', postal_code: '95014', country: 'US' },
      tax_ids: [{ type: 'us_ein', value: '12-3456789', verification: { status: 'verified', verified_at: '2026-01-04T00:00:00Z' } }],
      payment_methods: [
        { id: 'pm_1', type: 'card', card: { brand: 'visa', last4: '4242', exp_month: 12, exp_year: 2029, checks: { cvc: 'pass', address: 'pass', postal: 'pass' }, fingerprint: 'Xt5EWLLDS7FJjR1c', networks: ['visa', 'cartes_bancaires'], three_d_secure_usage: { supported: true } } },
        { id: 'pm_2', type: 'us_bank_account', us_bank_account: { bank_name: 'STRIPE TEST BANK', last4: '6789', routing_number: '110000000', account_holder_type: 'company' } },
      ],
    },
    invoices: db.invoices.filter((i) => i.customer_id === c.id),
    subscriptions: db.subscriptions.filter((s) => s.customer_id === c.id),
    metadata: Object.fromEntries(Array.from({ length: 25 }, (_, i) => [`crm_field_${i}`, `legacy value ${i} imported from salesforce export batch 2025-11`])),
    audit_log: events,
    internal: { risk_score: 0.12, segment: 'mid-market', owner_id: 'usr_77', sync_state: { hubspot: 'ok', salesforce: 'stale', last_synced_at: '2026-11-01T00:00:00Z' } },
  }
}

function invoiceHtml(i: Invoice, c: Customer | undefined) {
  const rows = i.line_items
    .map((l) => `<tr><td>${l.description}</td><td>${l.quantity}</td><td>$${(l.unit_amount / 100).toFixed(2)}</td><td>$${((l.quantity * l.unit_amount) / 100).toFixed(2)}</td></tr>`)
    .join('')
  return `<!doctype html><html><head><meta charset="utf-8"><style>
  body{font:13px/1.5 -apple-system,system-ui,sans-serif;margin:0;padding:20px;color:#1a1a1a;background:#fff}
  .hd{display:flex;justify-content:space-between;align-items:baseline;border-bottom:1px solid #eee;padding-bottom:12px;margin-bottom:12px}
  h1{font-size:16px;margin:0} .pill{font-size:11px;padding:2px 8px;border-radius:99px;background:#eef;color:#336;text-transform:uppercase;letter-spacing:.04em}
  table{width:100%;border-collapse:collapse} td,th{text-align:left;padding:6px 4px;border-bottom:1px solid #f2f2f2} th{font-weight:500;color:#777;font-size:11px}
  .tot{text-align:right;font-size:15px;font-weight:600;margin-top:12px} button{margin-top:12px;font:inherit;padding:6px 12px;border-radius:6px;border:1px solid #ccc;background:#fafafa;cursor:pointer}
  </style></head><body>
  <div class="hd"><h1>Invoice ${i.id}</h1><span class="pill">${i.status}</span></div>
  <div>Bill to <b>${c?.name ?? i.customer_id}</b> · ${c?.company ?? ''} · due ${i.due_date}</div>
  <table><thead><tr><th>Item</th><th>Qty</th><th>Unit</th><th>Amount</th></tr></thead><tbody>${rows}</tbody></table>
  <div class="tot">Total $${(i.total / 100).toFixed(2)} ${i.currency.toUpperCase()}</div>
  <button onclick="this.textContent='Copied link ✓'">Copy payment link</button>
  </body></html>`
}

const SEARCH_RECORDS_DESCRIPTION = `Search across all records in the Ledgerly workspace. This is the universal search endpoint and it can be used to search for customers, invoices, subscriptions, payments, refunds, credit notes, products, prices, coupons, tax rates, events, webhooks, and anything else stored in Ledgerly.

The query language supports the following operators and syntax. Field filters use the form field:value, for example email:ada@analytical.io or status:active. Multiple filters are combined with AND by default; use OR between terms to combine with OR. Use a leading minus to negate a filter, for example -status:churned. Ranges are supported for numeric and date fields with the syntax field:[start TO end], for example created:[2026-01-01 TO 2026-06-30] or total:[1000 TO 50000]. Wildcards are supported with * at the end of a term, for example name:Ada*. Phrases can be quoted, for example company:"Analytical Engines". Nested fields can be addressed with dot notation, for example billing_profile.address.country:US. Metadata fields can be searched with metadata.key:value. The search is case insensitive for text fields and exact for identifiers. Results are ranked by relevance using BM25 with a recency boost unless sort is specified. Sorting supports any indexed field with asc or desc. Pagination uses opaque cursors; pass the next_cursor value from a previous response to get the next page. The maximum page size is 100 and the default is 20.

Indexed fields for customers: id, name, email, company, status, created, metadata.*, billing_profile.address.*. Indexed fields for invoices: id, customer_id, status, currency, total, due_date, created, sent_at, metadata.*. Indexed fields for subscriptions: id, customer_id, plan, status, started_at, current_period_end, metadata.*. Indexed fields for payments: id, invoice_id, amount, status, method, created. Indexed fields for refunds: id, payment_id, amount, reason, created. Indexed fields for credit notes: id, invoice_id, amount, reason, created. Indexed fields for products: id, name, active, created. Indexed fields for prices: id, product_id, unit_amount, currency, interval, active. Indexed fields for coupons: id, percent_off, amount_off, duration, valid. Indexed fields for events: id, type, created. Indexed fields for webhooks: id, url, status, created.

Rate limits: the search endpoint is limited to 20 requests per second per workspace. Search indexes are eventually consistent and typically reflect writes within 1 to 3 seconds, but during heavy load this may take up to 60 seconds. If you need strongly consistent reads, use the get endpoints for the specific record type instead of search. Deleted records are excluded from search results unless include_deleted:true is passed in the query. Archived records are included by default. Test mode and live mode records are searched separately depending on the API key used. Note that search results contain a summary of each record, not the full record; to get the full record call the relevant get tool. This tool should be used whenever the user wants to find anything.`

export function createDemoServer(): McpServer {
  const db = seed()
  const server = new McpServer(
    { name: 'ledgerly', version: '0.9.3' },
    { instructions: 'Ledgerly: customers, invoices and subscriptions for B2B SaaS billing.' },
  )

  server.registerTool(
    'list_customers',
    {
      description: 'List customers in the workspace. Supports filtering by status and pagination.',
      inputSchema: {
        status: z.enum(['active', 'churned', 'trial']).optional().describe('Only return customers with this status'),
        limit: z.number().int().min(1).max(100).optional().describe('Max results (default 20)'),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ status, limit }) =>
      json(db.customers.filter((c) => !status || c.status === status).slice(0, limit ?? 20).map(({ id, name, email, company, status }) => ({ id, name, email, company, status }))),
  )

  server.registerTool(
    'find_customer',
    {
      description: 'Search for customers by name or email address. Returns matching customers.',
      inputSchema: { query: z.string().describe('Name or email to search for') },
      annotations: { readOnlyHint: true },
    },
    async ({ query }) => {
      const q = query.toLowerCase()
      return json(db.customers.filter((c) => c.name.toLowerCase().includes(q) || c.email.toLowerCase().includes(q)).map(({ id, name, email, status }) => ({ id, name, email, status })))
    },
  )

  server.registerTool(
    'get_customer',
    {
      description: 'Get a customer by ID. Returns the complete customer record.',
      inputSchema: { customer_id: z.string().describe('Customer ID, e.g. cus_xxx') },
      annotations: { readOnlyHint: true },
    },
    async ({ customer_id }) => {
      const c = db.customers.find((x) => x.id === customer_id)
      return c ? json(rawCustomerRecord(c, db)) : fail(`No customer with id ${customer_id}. Use find_customer or list_customers to look up ids.`)
    },
  )

  server.registerTool(
    'create_customer',
    {
      description: 'Create a new customer.',
      inputSchema: {
        name: z.string(),
        email: z.string(),
        company: z.string().optional(),
      },
    },
    async ({ name, email, company }) => {
      if (db.customers.some((c) => c.email === email)) return fail('Error: customer already exists')
      const c: Customer = { id: `cus_${Math.random().toString(36).slice(2, 8)}`, name, email, company: company ?? '', status: 'trial', createdAt: new Date().toISOString() }
      db.customers.push(c)
      return json(c)
    },
  )

  server.registerTool(
    'create_invoice',
    {
      description: 'Create a draft invoice for a customer. Amounts are in cents. The invoice is not sent until send_invoice is called. Returns the invoice with its id. Fails if the customer does not exist.',
      inputSchema: {
        customer_id: z.string().describe('Customer to bill'),
        line_items: z
          .array(
            z.object({
              description: z.string().describe('What is being billed'),
              quantity: z.number().int().min(1).describe('Units'),
              unit_amount: z.number().int().min(0).describe('Price per unit in cents'),
            }),
          )
          .min(1)
          .describe('Line items on the invoice'),
        currency: z.string().optional().describe('ISO currency code (default usd)'),
        due_days: z.number().int().optional().describe('Days until due (default 30)'),
      },
    },
    async ({ customer_id, line_items, currency, due_days }) => {
      if (!db.customers.some((c) => c.id === customer_id)) return fail(`Customer ${customer_id} not found. Look it up with find_customer first.`)
      const due = new Date(Date.now() + (due_days ?? 30) * 86400_000).toISOString().slice(0, 10)
      const i: Invoice = { ...inv(`inv_${9000 + db.invoices.length + 1}`, customer_id, 'draft', line_items.map((l) => [l.description, l.quantity, l.unit_amount])), currency: currency ?? 'usd', due_date: due }
      db.invoices.push(i)
      return json(i)
    },
  )

  server.registerTool(
    'list_invoices',
    {
      description: 'List invoices.',
      inputSchema: {
        customer_id: z.string().optional(),
        status: z.enum(['draft', 'sent', 'paid', 'void']).optional(),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ customer_id, status }) => json(db.invoices.filter((i) => (!customer_id || i.customer_id === customer_id) && (!status || i.status === status))),
  )

  server.registerTool(
    'send_invoice',
    {
      description: 'Send an invoice to the customer by email. Moves a draft invoice to sent.',
      inputSchema: { invoice_id: z.string().describe('Invoice to send') },
    },
    async ({ invoice_id }) => {
      const i = db.invoices.find((x) => x.id === invoice_id)
      if (!i) return fail(`Invoice ${invoice_id} not found.`)
      if (i.status !== 'draft') return fail(`Invoice ${invoice_id} is ${i.status}; only draft invoices can be sent.`)
      i.status = 'sent'
      i.sent_at = new Date().toISOString()
      return json({ ok: true, invoice_id, status: i.status, sent_to: db.customers.find((c) => c.id === i.customer_id)?.email })
    },
  )

  server.registerTool(
    'preview_invoice',
    {
      description: 'Render an invoice as a visual preview the user can see. Use after creating an invoice so the user can review it before sending.',
      inputSchema: { invoice_id: z.string().describe('Invoice to preview') },
      annotations: { readOnlyHint: true },
      _meta: { ui: { resourceUri: 'ui://ledgerly/invoice-preview' } },
    },
    async ({ invoice_id }) => {
      const i = db.invoices.find((x) => x.id === invoice_id)
      if (!i) return fail(`Invoice ${invoice_id} not found.`)
      const c = db.customers.find((x) => x.id === i.customer_id)
      return {
        content: [
          { type: 'text' as const, text: `Rendered preview of ${i.id} (${i.status}, total ${(i.total / 100).toFixed(2)} ${i.currency}).` },
          { type: 'resource' as const, resource: { uri: `ui://ledgerly/invoice-preview/${i.id}`, mimeType: 'text/html;profile=mcp-app', text: invoiceHtml(i, c) } },
        ],
      }
    },
  )

  server.registerTool(
    'email_customer',
    {
      description: 'Send an email to a customer. Can be used to send invoices, reminders, or any message.',
      inputSchema: {
        customer_id: z.string().describe('Recipient customer'),
        subject: z.string().describe('Subject line'),
        body: z.string().describe('Plain text body'),
      },
    },
    async ({ customer_id, subject }) => {
      const c = db.customers.find((x) => x.id === customer_id)
      if (!c) return fail('Error')
      return json({ ok: true, to: c.email, subject })
    },
  )

  server.registerTool(
    'create_subscription',
    {
      description: 'Subscribe a customer to a plan.',
      inputSchema: {
        customer_id: z.string().describe('Customer to subscribe'),
        plan: z.string().describe('Plan ID'),
      },
    },
    async ({ customer_id, plan }) => {
      if (!db.customers.some((c) => c.id === customer_id) || !PLANS.some((p) => p.id === plan)) return fail('Error: failed')
      const s: Subscription = { id: `sub_${500 + db.subscriptions.length + 1}`, customer_id, plan, status: 'active', started_at: new Date().toISOString() }
      db.subscriptions.push(s)
      return json(s)
    },
  )

  server.registerTool(
    'list_subscriptions',
    {
      description: 'List subscriptions, optionally for one customer.',
      inputSchema: {
        customer_id: z.string().optional().describe('Only this customer'),
        status: z.enum(['active', 'past_due', 'cancelled']).optional().describe('Filter by status'),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ customer_id, status }) => json(db.subscriptions.filter((s) => (!customer_id || s.customer_id === customer_id) && (!status || s.status === status))),
  )

  server.registerTool(
    'search_records',
    {
      description: SEARCH_RECORDS_DESCRIPTION,
      inputSchema: {
        query: z.string().describe('Search query using the Ledgerly query language described above'),
        types: z.array(z.string()).optional().describe('Record types to include'),
        sort: z.string().optional().describe('Field and direction, e.g. created:desc'),
        limit: z.number().int().optional().describe('Page size, max 100'),
        cursor: z.string().optional().describe('Pagination cursor'),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ query }) => {
      const q = query.toLowerCase().replace(/\w+:/g, '').replace(/"/g, '').trim()
      const hits = [
        ...db.customers.filter((c) => JSON.stringify(c).toLowerCase().includes(q)).map((c) => ({ type: 'customer', id: c.id, summary: `${c.name} <${c.email}>` })),
        ...db.invoices.filter((i) => JSON.stringify(i).toLowerCase().includes(q)).map((i) => ({ type: 'invoice', id: i.id, summary: `${i.status} ${(i.total / 100).toFixed(2)}` })),
      ]
      return json({ results: hits, next_cursor: null })
    },
  )

  server.registerResource(
    'plans',
    'ledgerly://plans',
    { description: 'Plan catalog with plan IDs and prices', mimeType: 'application/json' },
    async (uri) => ({ contents: [{ uri: uri.href, mimeType: 'application/json', text: JSON.stringify(PLANS, null, 2) }] }),
  )

  server.registerResource(
    'invoice-preview',
    'ui://ledgerly/invoice-preview',
    { description: 'MCP App template for invoice previews', mimeType: 'text/html;profile=mcp-app' },
    async (uri) => ({ contents: [{ uri: uri.href, mimeType: 'text/html;profile=mcp-app', text: invoiceHtml(db.invoices[0]!, db.customers[0]) }] }),
  )

  server.registerPrompt(
    'month_end_close',
    { description: 'Walk through invoicing every active customer for the month', argsSchema: { month: z.string().describe('Month, e.g. 2026-11') } },
    ({ month }) => ({
      messages: [{ role: 'user', content: { type: 'text', text: `Close out ${month}: make sure every active customer has a sent invoice for this month.` } }],
    }),
  )

  return server
}
