import { Test, TestingModule } from '@nestjs/testing';
import { PrismaService } from '../src/common/services/prisma.service';
import { WebhookQueue } from '../src/webhooks/webhook-queue';
import { WebhooksService } from '../src/webhooks/webhooks.service';
import { getQueueToken } from '@nestjs/bullmq';

describe('Webhook Idempotency', () => {
  let service: WebhooksService;
  let prisma: PrismaService;
  let mockQueue: any;

  beforeEach(async () => {
    mockQueue = {
      add: jest.fn().mockResolvedValue({}),
      getJob: jest.fn(),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        WebhooksService,
        WebhookQueue,
        {
          provide: PrismaService,
          useValue: {
            webhookEvent: {
              create: jest.fn(),
              // The duplicate branch now asks what the existing row is doing
              // before deciding whether to re-queue it.
              findUnique: jest.fn().mockResolvedValue({ status: 'processed' }),
            },
          },
        },
        {
          provide: getQueueToken('webhooks'),
          useValue: mockQueue,
        },
      ],
    }).compile();

    service = module.get<WebhooksService>(WebhooksService);
    prisma = module.get<PrismaService>(PrismaService);
  });

  it('should store webhook event idempotently', async () => {
    const mockCreate = prisma.webhookEvent.create as jest.Mock;
    mockCreate.mockResolvedValueOnce({
      id: 'event-id',
      rail: 'ONE',
      webhookId: 'webhook-123',
    });

    await service.storeWebhookEvent('ONE', 'webhook-123', 'payment.order.updated', 'order-id', {
      status: 'paid',
    });

    expect(mockCreate).toHaveBeenCalledWith({
      data: {
        rail: 'ONE',
        webhookId: 'webhook-123',
        eventType: 'payment.order.updated',
        entityId: 'order-id',
        payload: { status: 'paid' },
        status: 'received',
      },
    });
  });

  it('should handle duplicate webhook gracefully (idempotency)', async () => {
    const mockCreate = prisma.webhookEvent.create as jest.Mock;
    const duplicateError = new Error('Unique constraint violation');
    (duplicateError as any).code = 'P2002';
    mockCreate.mockRejectedValueOnce(duplicateError);

    // Should not throw - idempotent behavior
    await expect(
      service.storeWebhookEvent('ONE', 'webhook-123', 'payment.order.updated', 'order-id', {
        status: 'paid',
      }),
    ).resolves.not.toThrow();
  });
});
