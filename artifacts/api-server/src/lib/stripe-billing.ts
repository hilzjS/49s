/**
 * Stripe billing integration.
 *
 * Stripe is the single source of truth for paid subscriptions. The webhook
 * handler translates Stripe events into local rows:
 *   - `public.subscriptions` + `public.profiles.plan_id`  (what the UI shows)
 *   - `user_subscriptions` (what the prediction engine enforces)
 * Nothing else may write paid entitlements — the old client-side plan writes
 * and the spoofable /sync-plan endpoint are gone.
 */

import Stripe from "stripe";
import { sql } from "drizzle-orm";
import { db, userSubscriptions } from "@workspace/db";
import { eq } from "drizzle-orm";
import { logger } from "./logger";

let stripeInstance: Stripe | null = null;

// Pinned so request/response and webhook event types match one API version.
const STRIPE_API_VERSION = "2026-12-16.endive";

// The classic subscription/invoice shape, requested per-call for the
// sync/record helpers and configured on the webhook endpoint, so payloads
// keep the well-known period fields.
const CLASSIC_API_VERSION = "2023-10-16";

export function getStripe(): Stripe {
  const key = process.env.STRIPE_SECRET_KEY;
  if (!key) {
    throw new Error("STRIPE_SECRET_KEY is not configured");
  }
  if (!stripeInstance) {
    stripeInstance = new Stripe(key, { apiVersion: STRIPE_API_VERSION });
  }
  return stripeInstance;
}

export const STRIPE_WEBHOOK_API_VERSION = CLASSIC_API_VERSION;

interface ClassicSubscription {
  id: string;
  status: string;
  cancel_at_period_end: boolean;
  customer: string | { id: string };
  metadata: Record<string, string>;
  items: { data: Array<{ price: { id: string } | null }> };
  current_period_start: number | null;
  current_period_end: number | null;
}

interface ClassicInvoice {
  id: string;
  billing_reason: string | null;
  customer: string | { id: string } | null;
  amount_paid: number;
  currency: string;
  created: number;
  subscription: string | null;
  lines: { data: Array<{ price: { id: string } | null }> };
}

export interface StripePlanRow {
  id: string;
  name: string;
  stripePriceId: string | null;
}

export async function getPaidPlan(planId: string): Promise<StripePlanRow | null> {
  const rows = await db.execute(
    sql`select id, name, stripe_price_id as "stripePriceId" from plans where id = ${planId} and price_cents > 0 and is_active limit 1`,
  );
  return (rows.rows as unknown as StripePlanRow[])[0] ?? null;
}

export async function getPlanByStripePrice(priceId: string): Promise<StripePlanRow | null> {
  const rows = await db.execute(
    sql`select id, name, stripe_price_id as "stripePriceId" from plans where stripe_price_id = ${priceId} limit 1`,
  );
  return (rows.rows as unknown as StripePlanRow[])[0] ?? null;
}

export async function getUserIdByStripeCustomer(customerId: string): Promise<string | null> {
  const rows = await db.execute(
    sql`select user_id from subscriptions where stripe_customer_id = ${customerId} order by created_at desc limit 1`,
  );
  const userId = (rows.rows as { user_id: string }[])[0]?.user_id;
  return userId ?? null;
}

/**
 * A subscription is entitled while Stripe considers it live. `past_due` keeps
 * the plan through Stripe's payment retry window; `canceled`/`unpaid` do not.
 */
function entitledPlanId(status: string, planId: string): string {
  return status === "active" || status === "trialing" || status === "past_due"
    ? planId
    : "free";
}

export async function upsertLocalSubscription(params: {
  userId: string;
  planId: string;
  status: string;
  stripeCustomerId?: string | null;
  stripeSubscriptionId?: string | null;
  currentPeriodStart?: Date | null;
  currentPeriodEnd?: Date | null;
  cancelAtPeriodEnd?: boolean;
}): Promise<void> {
  const effectivePlan = entitledPlanId(params.status, params.planId);

  // 1. Entitlement table (prediction engine).
  const [existing] = await db
    .select({ id: userSubscriptions.id })
    .from(userSubscriptions)
    .where(eq(userSubscriptions.userId, params.userId))
    .limit(1);
  if (existing) {
    await db
      .update(userSubscriptions)
      .set({ planId: effectivePlan, updatedAt: new Date() })
      .where(eq(userSubscriptions.userId, params.userId));
  } else {
    await db.insert(userSubscriptions).values({
      userId: params.userId,
      planId: effectivePlan,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
  }

  // 2. UI subscription row (one per user).
  await db.execute(
    sql`insert into subscriptions
        (user_id, plan_id, status, current_period_start, current_period_end,
         cancel_at_period_end, stripe_customer_id, stripe_subscription_id)
        values (${params.userId}::uuid, ${params.planId}, ${params.status},
                ${params.currentPeriodStart ?? null},
                ${params.currentPeriodEnd ?? null},
                ${params.cancelAtPeriodEnd ?? false},
                ${params.stripeCustomerId ?? null},
                ${params.stripeSubscriptionId ?? null})
        on conflict (user_id) do update set
          plan_id = excluded.plan_id,
          status = excluded.status,
          current_period_start = excluded.current_period_start,
          current_period_end = excluded.current_period_end,
          cancel_at_period_end = excluded.cancel_at_period_end,
          stripe_customer_id = excluded.stripe_customer_id,
          stripe_subscription_id = excluded.stripe_subscription_id,
          updated_at = now()`,
  );

  // 3. Profile plan (what the UI reads from auth).
  await db.execute(
    sql`update profiles set plan_id = ${effectivePlan}, updated_at = now() where id = ${params.userId}::uuid`,
  );
}

/**
 * Pulls a subscription from Stripe and mirrors it locally. Called for
 * checkout.session.completed, customer.subscription.updated and
 * customer.subscription.deleted webhook events.
 */
export async function syncSubscriptionFromStripe(stripeSubscriptionId: string): Promise<void> {
  const stripe = getStripe();
  const subscription = (await stripe.subscriptions.retrieve(stripeSubscriptionId, undefined, {
    apiVersion: CLASSIC_API_VERSION,
  })) as unknown as ClassicSubscription;

  const priceId = subscription.items.data[0]?.price?.id;
  const plan = priceId ? await getPlanByStripePrice(priceId) : null;
  if (!plan) {
    logger.warn(
      { stripeSubscriptionId, priceId },
      "Stripe subscription references an unknown price — skipped",
    );
    return;
  }

  const customerId =
    typeof subscription.customer === "string" ? subscription.customer : subscription.customer.id;
  const userId =
    (subscription.metadata?.userId as string | undefined) ??
    (await getUserIdByStripeCustomer(customerId));
  if (!userId) {
    logger.warn(
      { stripeSubscriptionId, customerId },
      "Stripe subscription has no known local user — skipped",
    );
    return;
  }

  await upsertLocalSubscription({
    userId,
    planId: plan.id,
    status: subscription.status,
    stripeCustomerId: customerId,
    stripeSubscriptionId: subscription.id,
    currentPeriodStart: subscription.current_period_start
      ? new Date(subscription.current_period_start * 1000)
      : null,
    currentPeriodEnd: subscription.current_period_end
      ? new Date(subscription.current_period_end * 1000)
      : null,
    cancelAtPeriodEnd: subscription.cancel_at_period_end,
  });
  logger.info(
    { userId, planId: plan.id, status: subscription.status },
    "Stripe subscription synced",
  );
}

/**
 * Records a successful charge as a payments row (idempotent per invoice).
 */
export async function recordPaidInvoice(invoice: Stripe.Invoice): Promise<void> {
  const classic = invoice as unknown as ClassicInvoice;
  if (classic.billing_reason !== "subscription_create" && classic.billing_reason !== "subscription_cycle") {
    return;
  }
  const customerId =
    typeof classic.customer === "string" ? classic.customer : classic.customer?.id;
  if (!customerId) return;

  const userId = await getUserIdByStripeCustomer(customerId);
  if (!userId) {
    logger.warn({ customerId, invoiceId: classic.id }, "Paid invoice has no known local user — skipped");
    return;
  }

  const priceId = classic.lines.data[0]?.price?.id ?? "";
  const plan = priceId ? await getPlanByStripePrice(priceId) : null;
  const stripeSubscriptionId = classic.subscription;
  const localSubscriptionId = stripeSubscriptionId
    ? await getLocalSubscriptionId(stripeSubscriptionId)
    : null;
  const planId = plan?.id ?? null;

  await db.execute(
    sql`insert into payments
        (user_id, subscription_id, plan_id, amount_cents, currency, status, description,
         stripe_invoice_id, created_at)
        values (${userId}::uuid, ${localSubscriptionId ?? null},
                ${planId}, ${classic.amount_paid}, ${classic.currency}, 'succeeded',
                ${plan ? `${plan.name} plan — month` : null}, ${classic.id},
                to_timestamp(${classic.created})) 
        on conflict (stripe_invoice_id) do nothing`,
  );
}

async function getLocalSubscriptionId(stripeSubscriptionId: string): Promise<string | null> {
  const rows = await db.execute(
    sql`select id from subscriptions where stripe_subscription_id = ${stripeSubscriptionId} limit 1`,
  );
  return (rows.rows as unknown as { id: string }[])[0]?.id ?? null;
}

/**
 * Handles a failed payment by re-syncing the subscription from Stripe so the
 * local status moves to past_due (plan retained through the retry window).
 */
export async function handleFailedInvoice(invoice: Stripe.Invoice): Promise<void> {
  const classic = invoice as unknown as ClassicInvoice;
  if (classic.subscription) {
    await syncSubscriptionFromStripe(classic.subscription);
  }
}
