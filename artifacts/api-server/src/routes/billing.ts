/**
 * Billing routes:
 *   POST /checkout  — create a Stripe Checkout session for a paid plan (user)
 *   POST /portal    — open the Stripe billing portal to manage/cancel (user)
 * and the raw-body Stripe webhook handler mounted at /stripe/webhook in app.ts.
 */

import { Router, type Request, type Response } from "express";
import Stripe from "stripe";
import { requireUser } from "../lib/supabase-auth";
import {
  getPaidPlan,
  getStripe,
  handleFailedInvoice,
  recordPaidInvoice,
  syncSubscriptionFromStripe,
} from "../lib/stripe-billing";
import { logger } from "../lib/logger";
import { sql } from "drizzle-orm";
import { db } from "@workspace/db";

const APP_URL = (process.env.APP_URL ?? "https://49s.goldsig.com").replace(/\/$/, "");

export const billingRouter = Router();

billingRouter.post("/checkout", requireUser, async (req: Request, res: Response) => {
  const planId = typeof req.body?.planId === "string" ? req.body.planId : "";
  const userId = req.userId as string;

  const plan = await getPaidPlan(planId);
  if (!plan || !plan.stripePriceId) {
    res.status(400).json({ error: "That plan is not available for purchase" });
    return;
  }

  try {
    const session = await getStripe().checkout.sessions.create({
      mode: "subscription",
      line_items: [{ price: plan.stripePriceId, quantity: 1 }],
      client_reference_id: userId,
      metadata: { userId, planId },
      // Standard Stripe (card fees only) — the account enables Managed
      // Payments by default, which would add 3.5% per transaction.
      managed_payments: { enabled: false },
      success_url: `${APP_URL}/app/subscription?success=1&session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `${APP_URL}/app/plans?canceled=1`,
      allow_promotion_codes: true,
    });
    if (!session.url) {
      res.status(502).json({ error: "Stripe did not return a checkout URL" });
      return;
    }
    res.json({ url: session.url });
  } catch (error) {
    logger.error({ error }, "Failed to create Stripe checkout session");
    res.status(500).json({ error: "Could not start checkout — please try again" });
  }
});

billingRouter.post("/portal", requireUser, async (req: Request, res: Response) => {
  const userId = req.userId as string;

  try {
    const rows = await db.execute(
      sql`select stripe_customer_id from subscriptions
          where user_id = ${userId}::uuid and stripe_customer_id is not null
          order by created_at desc limit 1`,
    );
    const customerId = (rows.rows as { stripe_customer_id: string }[])[0]?.stripe_customer_id;
    if (!customerId) {
      res.status(400).json({ error: "No billing account yet — choose a plan first" });
      return;
    }

    const portal = await getStripe().billingPortal.sessions.create({
      customer: customerId,
      return_url: `${APP_URL}/app/subscription`,
    });
    res.json({ url: portal.url });
  } catch (error) {
    logger.error({ error }, "Failed to create Stripe billing portal session");
    res.status(500).json({ error: "Could not open billing portal — please try again" });
  }
});

/**
 * Stripe webhook. Mounted with express.raw BEFORE the global JSON body
 * parser (see app.ts) so the raw body is available for signature checks.
 * Acknowledges immediately and processes afterwards so Stripe never waits.
 */
export async function stripeWebhookHandler(req: Request, res: Response): Promise<void> {
  const secret = process.env.STRIPE_WEBHOOK_SECRET;
  const signature = req.headers["stripe-signature"];

  if (!secret) {
    res.status(500).json({ error: "Webhook secret not configured" });
    return;
  }

  let event: Stripe.Event;
  try {
    event = getStripe().webhooks.constructEvent(
      req.body,
      typeof signature === "string" ? signature : "",
      secret,
    );
  } catch (error) {
    res.status(400).json({ error: "Invalid webhook signature" });
    return;
  }

  res.status(200).json({ received: true });

  try {
    switch (event.type) {
      case "checkout.session.completed": {
        const session = event.data.object as Stripe.Checkout.Session;
        if (session.mode === "subscription" && typeof session.subscription === "string") {
          await syncSubscriptionFromStripe(session.subscription);
        }
        break;
      }
      case "customer.subscription.updated":
      case "customer.subscription.deleted": {
        const subscription = event.data.object as Stripe.Subscription;
        await syncSubscriptionFromStripe(subscription.id);
        break;
      }
      case "invoice.payment_succeeded": {
        await recordPaidInvoice(event.data.object as Stripe.Invoice);
        break;
      }
      case "invoice.payment_failed": {
        await handleFailedInvoice(event.data.object as Stripe.Invoice);
        break;
      }
      default:
        break;
    }
  } catch (error) {
    logger.error({ error, eventType: event.type }, "Stripe webhook processing failed");
  }
}
