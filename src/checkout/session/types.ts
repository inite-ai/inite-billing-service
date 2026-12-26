import { CheckoutSessionResponseDto } from '../../common/dto/checkout.dto';
import { isOrgSubscriber } from '../../common/validators/is-user-id';

/**
 * What a checkout session is asked with and answered with, and the two rules
 * about a session that need no database: the address of its hosted page and
 * which user ids are a selling service's guests.
 */

/** Languages the hosted checkout page has messages for (frontend/i18n/locales.ts). */
const CHECKOUT_LOCALES = ['en', 'ru', 'pt', 'es'];

/** The hosted checkout page, opened in the buyer's language when one is given and supported. */
export function checkoutPageUrl(frontendUrl: string, orderId: string, locale?: string): string {
  const url = `${frontendUrl}/checkout/${orderId}`;
  const lang = locale?.trim().toLowerCase().split(/[-_]/)[0];
  return lang && CHECKOUT_LOCALES.includes(lang) ? `${url}?locale=${lang}` : url;
}

/**
 * A user id a selling service made up for a buyer without an account:
 * namespaced, `<service>:<id>`. INITE user ids are uuids and never contain a
 * colon.
 */
export function isGuestUserId(userId: string | null | undefined): boolean {
  // INITE accounts are DIDs (`did:key:...`), which contain colons too. Only a
  // service namespace (`mikefluff:<hex>`) marks a guest; without this every
  // unpaid order of a real user was claimable by whoever opened its link.
  // An organisation (`org:<uuid>`) is no guest either: its plan would move to
  // the person who opened the page.
  return (
    typeof userId === 'string' &&
    userId.includes(':') &&
    !userId.startsWith('did:') &&
    !isOrgSubscriber(userId)
  );
}

/** The most lines and the most of one line a cart may hold. */
export const CART_MAX_LINES = 20;
export const CART_MAX_QTY = 99;

/** One open line, as the service sent it (checked in createOpenSession). */
export interface OpenLineInput {
  productCode: string;
  amount: string;
  currency: string;
  title: string;
  ref: string;
  quantity?: number;
}

export interface OpenSessionInput {
  line: OpenLineInput;
  successUrl: string;
  errorUrl: string;
  metadata?: Record<string, unknown>;
  locale?: string;
}

export interface OpenSessionResponse extends CheckoutSessionResponseDto {
  amount: string;
  currency: string;
  /** The rails that can take this amount; a provider whose minimum it misses is left out. */
  rails: string[];
  /** What payment grants, when the product grants anything. */
  entitlementKey?: string;
}

export interface CartSessionInput {
  lines: Array<{ priceCode: string; quantity: number }>;
  successUrl: string;
  errorUrl: string;
  metadata?: Record<string, unknown>;
  locale?: string;
}
