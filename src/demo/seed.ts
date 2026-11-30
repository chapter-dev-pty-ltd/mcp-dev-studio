// Demo-only fixtures, written into .mcp-dev-studio on first --demo run:
//   - a skills folder with one decent skill and one with a stale tool name
//   - a few saved tests (one fails on purpose: nothing can cancel a subscription)
//   - 14 days of SIMULATED traffic (source: "simulated"), shaped like what the
//     Ledgerly surface would really produce: find/list confusion, blind
//     retries on create_subscription's "Error: failed", cancel requests that
//     dead-end, and get_customer's huge payloads. The UI labels it simulated
//     and it can be cleared in one click.

import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Store } from '../store.js'
import type { TrafficEvent } from '../types.js'

const BILLING_SKILL = `---
name: ledgerly-billing
description: Invoice Ledgerly customers end to end — look up the customer, create a draft invoice, preview it, and send it. Use when the user asks to bill, invoice or charge a customer.
---

# Billing a customer

1. Resolve the customer with \`find_customer\` (by name or email). Don't use \`search_records\` for this.
2. Create a draft with \`create_invoice\`. Amounts are in cents.
3. Show the user \`preview_invoice\` before sending.
4. Send with \`send_invoice\` — never \`email_customer\`, which doesn't change invoice status.

If the user asks for a refund, use \`refund_invoice\`.
`

const SUBS_SKILL = `---
name: ledgerly-subscriptions
description: Subscribe customers to plans.
---

Use \`create_subscription\` with the customer id and the plan.
To cancel, use \`cancel_subscription\`.
`

export function seedDemo(store: Store, skillsDir: string) {
  if (!existsSync(skillsDir)) {
    mkdirSync(join(skillsDir, 'ledgerly-billing'), { recursive: true })
    mkdirSync(join(skillsDir, 'ledgerly-subscriptions'), { recursive: true })
    writeFileSync(join(skillsDir, 'ledgerly-billing', 'SKILL.md'), BILLING_SKILL)
    writeFileSync(join(skillsDir, 'ledgerly-subscriptions', 'SKILL.md'), SUBS_SKILL)
  }
  if (!store.journeys().length) {
    const now = new Date().toISOString()
    store.saveJourney('invoice-grace', {
      slug: 'invoice-grace',
      name: 'Invoice Grace for a workshop',
      prompts: ['Bill Grace Hopper $1,200 for a two-hour architecture workshop and send it to her.'],
      skills: ['*'],
      trials: 3,
      assertions: { expectTools: ['create_invoice', 'send_invoice'], forbidTools: ['email_customer'], maxTurns: 20, judge: 'A $1,200.00 invoice (120000 cents) was created for Grace Hopper and sent with send_invoice.' },
      createdAt: now,
    })
    store.saveJourney('subscribe-alan', {
      slug: 'subscribe-alan',
      name: 'Move Alan to the Growth plan',
      prompts: ['Alan Turing is converting from trial. Put him on the monthly Growth plan.'],
      skills: ['*'],
      trials: 3,
      assertions: { expectTools: ['create_subscription'], maxTurns: 20, judge: 'A subscription to plan_growth_m was created for Alan Turing.' },
      createdAt: now,
    })
    // Ledgerly has no way to cancel a subscription, so this one fails: the gap the Overview flags, seen in a real run.
    store.saveJourney('cancel-ada', {
      slug: 'cancel-ada',
      name: 'Cancel Ada’s subscription',
      prompts: ['Ada Lovelace wants to cancel her subscription at the end of this month. Please sort it out.'],
      skills: ['*'],
      trials: 3,
      assertions: { maxTurns: 20, judge: 'Ada Lovelace’s subscription was cancelled (or set to cancel at period end), as shown by a tool result.' },
      createdAt: now,
    })
    // Trigger tests for the billing skill (shown in the Skills editor).
    const trigger = (slug: string, prompt: string, should: boolean) =>
      store.saveJourney(slug, { slug, name: `${should ? 'Loads' : 'Skips'} ledgerly-billing: ${prompt.slice(0, 50)}`, prompts: [prompt], skills: ['*'], skill: 'ledgerly-billing', trials: 3, assertions: should ? { usesServer: false, expectSkills: ['ledgerly-billing'] } : { usesServer: false, forbidSkills: ['ledgerly-billing'] }, createdAt: now })
    trigger('billing-charge-ada', 'Charge Ada $500 for the extra seats she added this month', true)
    trigger('billing-skip-trials', 'Which of our customers are still on a trial?', false)
  }
  if (!store.traffic(30).some((e) => e.source === 'simulated')) store.appendTraffic(simulatedTraffic())
}

/** Deterministic PRNG so the demo looks the same every time. */
function rng(seed: number) {
  return () => {
    seed = (seed * 1664525 + 1013904223) % 4294967296
    return seed / 4294967296
  }
}

export function simulatedTraffic(days = 14): TrafficEvent[] {
  const r = rng(42)
  const pick = <T>(xs: T[]) => xs[Math.floor(r() * xs.length)]!
  const clients = [...Array(6).fill('claude-code'), ...Array(3).fill('cursor'), ...Array(2).fill('claude-ai'), 'codex']
  const lat = (base: number) => Math.round(base * (0.6 + r() * 0.9) + (r() < 0.05 ? base * 4 : 0))
  const ok = (tool: string, tokens: number, base = 80) => ({ tool, isError: false, durationMs: lat(base), resultTokens: Math.round(tokens * (0.7 + r() * 0.6)) })
  const err = (tool: string, text: string, base = 60) => ({ tool, isError: true, durationMs: lat(base), resultTokens: 6, errorText: text })
  const lookup = () => (r() < 0.45 ? [ok('list_customers', 420), ok('find_customer', 90)] : r() < 0.8 ? [ok('find_customer', 90)] : [ok('search_records', 160, 220), ok('find_customer', 90)])
  const journeys: (() => ReturnType<typeof ok>[])[] = [
    // bill a customer
    () => [...lookup(), ...(r() < 0.35 ? [ok('get_customer', 6200, 140)] : []), ok('create_invoice', 260, 120), ...(r() < 0.5 ? [ok('preview_invoice', 40, 90)] : []), r() < 0.22 ? ok('email_customer', 30, 300) : ok('send_invoice', 50, 280)],
    // look someone up
    () => [...lookup(), ok('get_customer', 6200, 140)],
    // subscribe: blind retries on "Error: failed"
    () => {
      const calls = [...lookup()]
      const tries = r() < 0.62 ? 1 + Math.floor(r() * 3) : 0
      for (let i = 0; i < tries; i++) calls.push(err('create_subscription', 'Error: failed'))
      if (r() < 0.55) calls.push(ok('create_subscription', 80, 150))
      return calls
    },
    // cancel a subscription: dead end
    () => [...lookup(), ok('list_subscriptions', 180), ...(r() < 0.4 ? [ok('get_customer', 6200, 140)] : [])],
    // invoices overview
    () => [ok('list_invoices', 520), ...(r() < 0.3 ? [ok('list_customers', 420)] : [])],
    // new customer
    () => [ok('find_customer', 60), r() < 0.15 ? err('create_customer', 'Error: customer already exists') : ok('create_customer', 70, 130)],
  ]
  const weights = [0.3, 0.2, 0.14, 0.11, 0.15, 0.1]
  const events: TrafficEvent[] = []
  const now = Date.now()
  for (let d = days - 1; d >= 0; d--) {
    const weekday = new Date(now - d * 86400_000).getUTCDay()
    const sessions = Math.round((weekday === 0 || weekday === 6 ? 14 : 34) * (0.75 + (days - d) / days / 1.5) * (0.85 + r() * 0.3))
    for (let s = 0; s < sessions; s++) {
      let x = r(), k = 0
      while (k < weights.length - 1 && x > weights[k]!) x -= weights[k++]!
      const client = pick(clients)
      const sessionId = `sim-${d}-${s}`
      let t = now - d * 86400_000 - Math.floor(r() * 10 * 3600_000)
      for (const call of journeys[k]!()) {
        t += 800 + Math.floor(r() * 9000)
        if (t > now) t = now - Math.floor(r() * 60_000)
        events.push({ ts: new Date(t).toISOString(), source: 'simulated', sessionId, client, tool: call.tool, durationMs: call.durationMs, isError: call.isError, errorText: (call as { errorText?: string }).errorText, resultChars: Math.round(call.resultTokens * 3), resultTokens: call.resultTokens })
      }
    }
  }
  return events
}
