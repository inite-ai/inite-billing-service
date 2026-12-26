import { ForbiddenException, Logger, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../../common/services/prisma.service';
import { checkoutLinkMatches } from '../checkout-link';
import { isGuestUserId } from './types';

/**
 * Who may open a session that is not theirs by user id: the holder of its
 * checkout link, and the first signed-in user to open a guest order.
 */
export class SessionAccess {
  constructor(
    private readonly prisma: PrismaService,
    private readonly logger: Logger,
  ) {}

  /** Throws the same "not found" as a missing order: a wrong token says nothing. */
  assertLink(order: { id: string; metadata: unknown }, token: string): void {
    if (!checkoutLinkMatches(order.metadata, token)) {
      this.logger.warn(`Checkout ${order.id} denied: link token does not match`);
      throw new NotFoundException('Checkout session not found');
    }
  }

  /**
   * A service that sells without accounts (mikefluff.com) opens a checkout
   * for a namespaced guest id — `mikefluff:<hex>` — that no INITE user has.
   * The hosted checkout page makes the buyer sign in, and the order then
   * belongs to someone else, so every guest purchase stopped at "session not
   * found". The first signed-in user to open such an order takes it, as long
   * as nothing has happened to it yet: still `created`, no payment started.
   * The guest id stays in `metadata.guestUserId` for the selling service,
   * which reconciles by order id. An order owned by a real user is never
   * claimable. Returns the user id the order now belongs to; throws
   * Forbidden when it cannot be claimed.
   */
  async claimGuestOrder(
    order: { id: string; userId: string; status: string; metadata: unknown },
    userId: string,
  ): Promise<string> {
    const forbidden = () => {
      // Which two ids disagreed: without this a buyer's "session not found"
      // left nothing on the server to explain it. DIDs are pseudonymous.
      this.logger.warn(
        `Checkout ${order.id} denied: owner ${order.userId.slice(0, 20)} requester ${userId.slice(0, 20)} status ${order.status}`,
      );
      return new ForbiddenException('You do not have access to this session');
    };
    const guestId = order.userId;
    if (!isGuestUserId(guestId) || isGuestUserId(userId) || order.status !== 'created') {
      throw forbidden();
    }
    const intents = await this.prisma.paymentIntent.count({ where: { orderId: order.id } });
    if (intents > 0) throw forbidden();

    const metadata = {
      ...((order.metadata as Record<string, any>) || {}),
      guestUserId: guestId,
      claimedAt: new Date().toISOString(),
    };
    // Conditional on the guest still owning it and it still being `created`:
    // two users opening the same link at once — one of them gets it.
    const claimed = await this.prisma.order.updateMany({
      where: { id: order.id, userId: guestId, status: 'created' },
      data: { userId, metadata },
    });
    if (claimed.count !== 1) {
      // Lost a race. Fine if the winner was this same user (two tabs).
      const now = await this.prisma.order.findUnique({
        where: { id: order.id },
        select: { userId: true, metadata: true },
      });
      if (now?.userId !== userId) throw forbidden();
      order.metadata = now.metadata;
      return userId;
    }
    this.logger.log(`Guest order ${order.id} claimed: ${guestId} -> ${userId}`);
    order.metadata = metadata;
    return userId;
  }
}
