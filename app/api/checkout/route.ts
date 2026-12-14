import { NextResponse } from 'next/server';
import Stripe from 'stripe';

/**
 * Shape of one cart line as sent by src/lib/checkout.ts (CartItem).
 * Only the fields the webhook needs to fulfil the order are read.
 */
interface CheckoutItem {
  product_variant_id?: string;
  product_id?: string;
  title: string;
  size?: string;
  color?: string;
  unit_price: number;
  quantity: number;
}

interface CheckoutAddress {
  line1?: string;
  line2?: string;
  city?: string;
  state?: string;
  zip?: string;
  country?: string;
}

/** Stripe metadata values are capped at 500 characters each. */
const METADATA_VALUE_MAX = 500;

function toCents(amount: unknown): number {
  return Math.round(Number(amount) * 100);
}

function clean(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

/**
 * Compact per-item summary for session metadata. Stripe line items carry the
 * same data (product_data.metadata) but this copy survives even if the
 * webhook cannot list line items, and it is what the admin can read directly
 * in the Stripe dashboard.
 */
function compactItems(items: CheckoutItem[]) {
  return items.map((item) => ({
    v: clean(item.product_variant_id),
    p: clean(item.product_id),
    t: clean(item.title),
    s: clean(item.size),
    c: clean(item.color),
    q: Number(item.quantity) || 1,
    u: toCents(item.unit_price),
  }));
}

/**
 * Split a long string across items_0, items_1, ... so no value exceeds 500
 * chars. Stripe allows 50 metadata keys per object; we use 10 fixed keys, so
 * the chunk count is capped at 38 (+1 for the count). For a cart that large
 * the webhook falls back to the Stripe line items, which carry the same data.
 */
const METADATA_MAX_CHUNKS = 38;

function chunkMetadata(prefix: string, value: string): Record<string, string> {
  const out: Record<string, string> = {};
  let i = 0;
  for (
    let pos = 0;
    pos < value.length && i < METADATA_MAX_CHUNKS;
    pos += METADATA_VALUE_MAX
  ) {
    out[`${prefix}_${i++}`] = value.slice(pos, pos + METADATA_VALUE_MAX);
  }
  out[`${prefix}_chunks`] = String(i);
  return out;
}

export async function POST(req: Request) {
  const secretKey = process.env.STRIPE_SECRET_KEY;
  if (!secretKey) {
    return NextResponse.json({ error: 'Stripe is not configured on the server' }, { status: 503 });
  }

  try {
    const stripe = new Stripe(secretKey, { apiVersion: '2025-02-24.acacia' });
    const body = await req.json();
    const { items, email, name, address, subtotal, shipping, total, successUrl, cancelUrl } =
      body as {
        items: CheckoutItem[];
        email: string;
        name?: string;
        address?: CheckoutAddress;
        subtotal?: number;
        shipping?: number;
        total?: number;
        successUrl?: string;
        cancelUrl?: string;
      };

    if (!Array.isArray(items) || items.length === 0 || !email) {
      return NextResponse.json({ error: 'Invalid checkout payload' }, { status: 400 });
    }

    for (const item of items) {
      if (!item || !clean(item.title) || !(toCents(item.unit_price) > 0)) {
        return NextResponse.json({ error: 'Invalid cart item' }, { status: 400 });
      }
    }

    const siteUrl =
      process.env.NEXT_PUBLIC_SITE_URL ||
      req.headers.get('origin') ||
      'http://localhost:3000';

    // The checkout form already collects name + US address (required fields),
    // so we pass that through metadata rather than making the customer type it
    // again in Stripe's shipping_address_collection. The webhook stores it on
    // orders.shipping_address.
    const shippingAddress = {
      name: clean(name),
      line1: clean(address?.line1),
      line2: clean(address?.line2),
      city: clean(address?.city),
      state: clean(address?.state),
      zip: clean(address?.zip),
      country: clean(address?.country) || 'US',
    };

    const lineItems: Stripe.Checkout.SessionCreateParams.LineItem[] = items.map((item) => {
      const size = clean(item.size);
      const color = clean(item.color);
      const variantLabel = [size, color].filter(Boolean).join(' / ');
      return {
        price_data: {
          currency: 'usd',
          product_data: {
            name: clean(item.title),
            ...(variantLabel ? { description: variantLabel } : {}),
            metadata: {
              product_variant_id: clean(item.product_variant_id),
              product_id: clean(item.product_id),
              size,
              color,
            },
          },
          unit_amount: toCents(item.unit_price),
        },
        quantity: Number(item.quantity) || 1,
      };
    });

    if (Number(shipping) > 0) {
      lineItems.push({
        price_data: {
          currency: 'usd',
          product_data: { name: 'Shipping', metadata: { kind: 'shipping' } },
          unit_amount: toCents(shipping),
        },
        quantity: 1,
      });
    }

    const session = await stripe.checkout.sessions.create({
      mode: 'payment',
      customer_email: email,
      line_items: lineItems,
      success_url: successUrl || `${siteUrl}/success`,
      cancel_url: cancelUrl || `${siteUrl}/cart`,
      automatic_tax: { enabled: true },
      metadata: {
        subtotal: String(subtotal ?? ''),
        shipping: String(shipping ?? ''),
        total: String(total ?? ''),
        ship_name: shippingAddress.name.slice(0, METADATA_VALUE_MAX),
        ship_line1: shippingAddress.line1.slice(0, METADATA_VALUE_MAX),
        ship_line2: shippingAddress.line2.slice(0, METADATA_VALUE_MAX),
        ship_city: shippingAddress.city.slice(0, METADATA_VALUE_MAX),
        ship_state: shippingAddress.state.slice(0, METADATA_VALUE_MAX),
        ship_zip: shippingAddress.zip.slice(0, METADATA_VALUE_MAX),
        ship_country: shippingAddress.country.slice(0, METADATA_VALUE_MAX),
        ...chunkMetadata('items', JSON.stringify(compactItems(items))),
      },
    });

    return NextResponse.json({ url: session.url, sessionId: session.id });
  } catch (err: unknown) {
    console.error('checkout error:', err);
    const message = err instanceof Error ? err.message : 'Checkout failed';
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
