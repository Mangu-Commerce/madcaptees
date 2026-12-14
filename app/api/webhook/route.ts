import { NextResponse } from 'next/server';
import Stripe from 'stripe';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';

export const runtime = 'nodejs';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

interface ShippingAddress {
  name: string;
  line1: string;
  line2: string;
  city: string;
  state: string;
  zip: string;
  country: string;
}

interface OrderLine {
  product_variant_id: string | null;
  title_at_time: string;
  size_at_time: string;
  color_at_time: string;
  quantity: number;
  unit_price: number; // dollars, matches order_items.unit_price decimal(10,2)
  total_price: number;
}

/** Compact item shape written by app/api/checkout/route.ts into session metadata. */
interface CompactItem {
  v?: string; // product_variant_id
  p?: string; // product_id
  t?: string; // title
  s?: string; // size
  c?: string; // color
  q?: number; // quantity
  u?: number; // unit price in cents
}

function str(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function variantIdOrNull(value: string | undefined | null): string | null {
  return value && UUID_RE.test(value) ? value : null;
}

/**
 * Shipping address, in order of preference:
 *  1. Address collected by Stripe Checkout (only present if the session was
 *     created with shipping_address_collection; validated by Stripe).
 *  2. Address the customer typed into our checkout form, passed via metadata.
 */
function resolveShippingAddress(session: Stripe.Checkout.Session): ShippingAddress | null {
  // API 2025-02-24 moved shipping_details under collected_information; keep
  // reading the legacy field for older sessions.
  const collected =
    session.collected_information?.shipping_details ?? session.shipping_details ?? null;
  if (collected?.address) {
    return {
      name: collected.name ?? '',
      line1: collected.address.line1 ?? '',
      line2: collected.address.line2 ?? '',
      city: collected.address.city ?? '',
      state: collected.address.state ?? '',
      zip: collected.address.postal_code ?? '',
      country: collected.address.country ?? 'US',
    };
  }

  const m = session.metadata ?? {};
  if (m.ship_line1 || m.ship_city || m.ship_zip) {
    return {
      name: str(m.ship_name),
      line1: str(m.ship_line1),
      line2: str(m.ship_line2),
      city: str(m.ship_city),
      state: str(m.ship_state),
      zip: str(m.ship_zip),
      country: str(m.ship_country) || 'US',
    };
  }

  return null;
}

/** Rebuild the items JSON that checkout split across items_0..items_N. */
function itemsFromMetadata(metadata: Stripe.Metadata | null | undefined): OrderLine[] | null {
  if (!metadata) return null;
  const chunks = Number(metadata.items_chunks);
  if (!Number.isFinite(chunks) || chunks <= 0) return null;

  let json = '';
  for (let i = 0; i < chunks; i++) {
    const part = metadata[`items_${i}`];
    if (typeof part !== 'string') return null;
    json += part;
  }

  try {
    const parsed = JSON.parse(json) as CompactItem[];
    if (!Array.isArray(parsed) || parsed.length === 0) return null;
    return parsed.map((item) => {
      const quantity = Math.max(1, Math.round(Number(item.q) || 1));
      const unitPrice = (Number(item.u) || 0) / 100;
      return {
        product_variant_id: variantIdOrNull(item.v),
        title_at_time: str(item.t) || 'Item',
        size_at_time: str(item.s),
        color_at_time: str(item.c),
        quantity,
        unit_price: unitPrice,
        total_price: Math.round(unitPrice * quantity * 100) / 100,
      };
    });
  } catch {
    return null; // truncated (very large cart) or malformed; fall back to line items
  }
}

/** Fallback: read the Stripe line items, whose product metadata carries size/colour. */
async function itemsFromStripe(stripe: Stripe, sessionId: string): Promise<OrderLine[]> {
  const lines: OrderLine[] = [];
  const lineItems = await stripe.checkout.sessions.listLineItems(sessionId, {
    limit: 100,
    expand: ['data.price.product'],
  });

  for (const line of lineItems.data) {
    const product =
      line.price && typeof line.price.product === 'object' && !('deleted' in line.price.product)
        ? (line.price.product as Stripe.Product)
        : null;
    const meta = product?.metadata ?? {};
    if (meta.kind === 'shipping') continue;

    const quantity = Math.max(1, line.quantity ?? 1);
    const unitCents = line.price?.unit_amount ?? Math.round((line.amount_subtotal ?? 0) / quantity);
    const unitPrice = unitCents / 100;
    lines.push({
      product_variant_id: variantIdOrNull(meta.product_variant_id),
      title_at_time: product?.name || line.description || 'Item',
      size_at_time: str(meta.size),
      color_at_time: str(meta.color),
      quantity,
      unit_price: unitPrice,
      total_price: Math.round(unitPrice * quantity * 100) / 100,
    });
  }

  return lines;
}

/**
 * Insert order_items. product_variant_id is a FK to product_variants; if the
 * cart was built from seed data (non-UUID ids) or a variant has since been
 * deleted, retry with the FK nulled so the order still records what was bought.
 */
async function insertOrderItems(supabase: SupabaseClient, orderId: string, lines: OrderLine[]) {
  if (lines.length === 0) return;
  const rows = lines.map((line) => ({ ...line, order_id: orderId }));

  const { error } = await supabase.from('order_items').insert(rows);
  if (!error) return;

  console.warn('order_items insert failed, retrying without variant FK:', error.message);
  const { error: retryError } = await supabase
    .from('order_items')
    .insert(rows.map((row) => ({ ...row, product_variant_id: null })));
  if (retryError) {
    console.error('order_items insert failed:', retryError.message);
  }
}

export async function POST(req: Request) {
  const secretKey = process.env.STRIPE_SECRET_KEY;
  const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET;
  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;

  if (!secretKey || !webhookSecret || !supabaseUrl || !serviceKey) {
    return NextResponse.json({ error: 'Webhook environment not configured' }, { status: 503 });
  }

  const stripe = new Stripe(secretKey, { apiVersion: '2025-02-24.acacia' });
  const rawBody = await req.text();
  const signature = req.headers.get('stripe-signature');

  if (!signature) {
    return NextResponse.json({ error: 'Missing stripe-signature' }, { status: 400 });
  }

  let event: Stripe.Event;
  try {
    event = stripe.webhooks.constructEvent(rawBody, signature, webhookSecret);
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : 'Invalid signature';
    return NextResponse.json({ error: message }, { status: 400 });
  }

  if (event.type === 'checkout.session.completed') {
    const session = event.data.object as Stripe.Checkout.Session;
    const supabase = createClient(supabaseUrl, serviceKey);

    const { data: existing } = await supabase
      .from('orders')
      .select('id')
      .eq('stripe_session_id', session.id)
      .maybeSingle();

    if (!existing) {
      const email =
        session.customer_details?.email ||
        session.customer_email ||
        'unknown@checkout.stripe';
      const total = (session.amount_total ?? 0) / 100;
      const subtotal = Number(session.metadata?.subtotal || total);
      const shippingCost = Number(session.metadata?.shipping || 0);

      const { data: order, error: orderError } = await supabase
        .from('orders')
        .insert({
          stripe_session_id: session.id,
          stripe_payment_intent_id:
            typeof session.payment_intent === 'string' ? session.payment_intent : null,
          total_amount: total,
          subtotal,
          shipping_cost: shippingCost,
          status: 'paid',
          email,
          shipping_address: resolveShippingAddress(session),
        })
        .select('id')
        .single();

      if (orderError || !order) {
        console.error('order insert failed:', orderError?.message);
        // 500 so Stripe retries; the stripe_session_id unique index guards against duplicates.
        return NextResponse.json({ error: 'Order insert failed' }, { status: 500 });
      }

      let lines = itemsFromMetadata(session.metadata);
      if (!lines) {
        try {
          lines = await itemsFromStripe(stripe, session.id);
        } catch (err: unknown) {
          console.error('listLineItems failed:', err instanceof Error ? err.message : err);
          lines = [];
        }
      }
      await insertOrderItems(supabase, order.id, lines);
    }
  }

  return NextResponse.json({ received: true });
}
