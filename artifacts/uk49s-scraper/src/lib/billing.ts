import { supabase } from '@/integrations/supabase/client';
import type { Plan } from '@/lib/plans';

export interface Subscription {
  id: string;
  user_id: string;
  plan_id: string;
  status: string;
  current_period_start: string;
  current_period_end: string;
  cancel_at_period_end: boolean;
  created_at: string;
}

export interface Payment {
  id: string;
  plan_id: string | null;
  amount_cents: number;
  currency: string;
  status: string;
  description: string | null;
  created_at: string;
}

export async function getMySubscription(userId: string): Promise<Subscription | null> {
  const { data } = await supabase
    .from('subscriptions')
    .select('*')
    .eq('user_id', userId)
    .order('created_at', { ascending: false })
    .limit(1)
    .maybeSingle();
  return (data as Subscription | null) ?? null;
}

export async function getMyPayments(userId: string): Promise<Payment[]> {
  const { data } = await supabase
    .from('payments')
    .select('id, plan_id, amount_cents, currency, status, description, created_at')
    .eq('user_id', userId)
    .order('created_at', { ascending: false });
  return (data as Payment[]) ?? [];
}

/**
 * Calls a billing endpoint on the API server with the user's Supabase access
 * token. The API (not the browser) talks to Stripe; paid entitlements can
 * only be changed by the Stripe webhook.
 */
async function billingRequest(path: string, body: unknown): Promise<{ url: string }> {
  const { data } = await supabase.auth.getSession();
  const token = data.session?.access_token;
  if (!token) throw new Error('Sign in required');

  const response = await fetch(path, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify(body),
  });
  const json = (await response.json().catch(() => null)) as { url?: string; error?: string } | null;
  if (!response.ok) throw new Error(json?.error ?? 'Request failed — please try again');
  if (!json?.url) throw new Error('No checkout URL returned — please try again');
  return { url: json.url };
}

/** Redirects to Stripe Checkout for a paid plan. */
export async function startCheckout(plan: Plan): Promise<void> {
  const { url } = await billingRequest('/api/billing/checkout', { planId: plan.id });
  window.location.href = url;
}

/** Redirects to the Stripe billing portal (upgrade, cancel, payment methods). */
export async function openBillingPortal(): Promise<void> {
  const { url } = await billingRequest('/api/billing/portal', {});
  window.location.href = url;
}
