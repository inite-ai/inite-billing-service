import { Logger } from '@nestjs/common';
import { EmailService } from '../src/notifications/email.service';
import {
  parseSendingSettings,
  SendingSettingsService,
} from '../src/notifications/sending-settings.service';
import { OutreachTriggersScheduler } from '../src/outreach/outreach-triggers.scheduler';

/**
 * NOTIFICATIONS_EMAIL_ENABLED and OUTREACH_ENABLED are runtime settings an
 * operator changes, not environment variables: both off until turned on,
 * recorded when changed, and never guessed when they cannot be read.
 */
const storeOf = (initial: string | null = null) => {
  let value = initial;
  return {
    get: jest.fn(async (_key: string): Promise<string | null> => value),
    set: jest.fn(async (_key: string, next: string) => {
      value = next;
    }),
  };
};

/** A SecurityEventsService stand-in: `withChange` runs the change with a marked client. */
const recorder = (fails = false) => {
  const tx = { isTransaction: true };
  const events = {
    tx,
    withChange: jest.fn(async (_event: any, change: (client: any) => Promise<unknown>) => {
      if (fails) throw new Error('row not written');
      return change(tx);
    }),
    recordChange: jest.fn(async () => undefined),
  };
  return events;
};

beforeEach(() => jest.spyOn(Logger.prototype, 'warn').mockImplementation());
afterEach(() => jest.restoreAllMocks());

describe('SendingSettingsService', () => {
  it('both switches are off until told otherwise, and for anything malformed', () => {
    expect(parseSendingSettings(null)).toEqual({
      emailEnabled: false,
      outreachEnabled: false,
      updatedAt: null,
    });
    for (const raw of [
      '',
      'not json',
      '[]',
      '{"emailEnabled":"true","outreachEnabled":1}',
      '{"emailEnabled":null}',
    ]) {
      expect(parseSendingSettings(raw)).toMatchObject({
        emailEnabled: false,
        outreachEnabled: false,
      });
    }
    expect(parseSendingSettings('{"emailEnabled":true}')).toMatchObject({
      emailEnabled: true,
      outreachEnabled: false,
    });
  });

  it('reads the store before it answers, and not again for a while', async () => {
    const store = storeOf('{"emailEnabled":true,"outreachEnabled":true}');
    const service = new SendingSettingsService(store as any);
    expect(await service.emailEnabled()).toBe(true);
    expect(await service.outreachEnabled()).toBe(true);
    expect(await service.emailEnabled()).toBe(true);
    expect(store.get).toHaveBeenCalledTimes(1);
  });

  it('picks up another instance’s change once its copy is old', async () => {
    const store = storeOf();
    const service = new SendingSettingsService(store as any);
    const now = jest.spyOn(Date, 'now').mockReturnValue(1_000_000);
    expect(await service.emailEnabled()).toBe(false);
    await store.set('sending:settings', '{"emailEnabled":true}');
    expect(await service.emailEnabled()).toBe(false);
    now.mockReturnValue(1_000_000 + 15_000);
    expect(await service.emailEnabled()).toBe(true);
  });

  it('jobs that ask together share one read', async () => {
    const store = storeOf('{"emailEnabled":true}');
    const service = new SendingSettingsService(store as any);
    await expect(
      Promise.all([service.emailEnabled(), service.emailEnabled(), service.outreachEnabled()]),
    ).resolves.toEqual([true, true, false]);
    expect(store.get).toHaveBeenCalledTimes(1);
  });

  it('has no answer when the store was never readable: it throws, it does not say off', async () => {
    const store = storeOf();
    store.get.mockRejectedValue(new Error('redis down'));
    const service = new SendingSettingsService(store as any);
    await expect(service.emailEnabled()).rejects.toThrow('redis down');
    await expect(service.outreachEnabled()).rejects.toThrow('redis down');
  });

  it('a store that cannot be read leaves the last value in force', async () => {
    const store = storeOf();
    const service = new SendingSettingsService(store as any);
    const now = jest.spyOn(Date, 'now').mockReturnValue(1_000_000);
    await service.update({ emailEnabled: true });
    store.get.mockRejectedValue(new Error('redis down'));
    now.mockReturnValue(1_000_000 + 60_000);
    expect(await service.emailEnabled()).toBe(true);
    // Asked once per interval while it is down, not by every job.
    expect(await service.emailEnabled()).toBe(true);
    expect(store.get).toHaveBeenCalledTimes(2);
  });

  it('a change takes effect in this process at once and is stored for the others', async () => {
    const store = storeOf();
    const service = new SendingSettingsService(store as any);
    await service.update({ emailEnabled: true });
    expect(await service.emailEnabled()).toBe(true);
    expect(await service.outreachEnabled()).toBe(false);
    // The switch not named stays as it is stored.
    await service.update({ outreachEnabled: true });
    expect(JSON.parse(store.set.mock.calls[1][1])).toMatchObject({
      emailEnabled: true,
      outreachEnabled: true,
    });
    await service.update({ emailEnabled: false });
    expect(await service.current()).toMatchObject({ emailEnabled: false, outreachEnabled: true });
  });

  it('refuses what is not true or false, and an empty change, and stores nothing', async () => {
    const store = storeOf();
    const service = new SendingSettingsService(store as any);
    await expect(service.update({ emailEnabled: 'true' })).rejects.toThrow(/true or false/);
    await expect(service.update({ outreachEnabled: 1 })).rejects.toThrow(/true or false/);
    await expect(service.update({})).rejects.toThrow(/Name a setting/);
    expect(store.set).not.toHaveBeenCalled();
  });

  it('records each switch that changed, old and new, with the write', async () => {
    const store = storeOf();
    const events = recorder();
    const service = new SendingSettingsService(store as any, events as any);
    await service.update({ emailEnabled: true, outreachEnabled: true });
    expect(events.withChange).toHaveBeenCalledWith(
      { event: 'setting.changed', key: 'NOTIFICATIONS_EMAIL_ENABLED', old: false, new: true },
      expect.any(Function),
    );
    expect(events.recordChange).toHaveBeenCalledWith(
      { event: 'setting.changed', key: 'OUTREACH_ENABLED', old: false, new: true },
      events.tx,
    );
    expect(store.set).toHaveBeenCalledTimes(1);

    // Saved again as it is: nothing changed, so nothing is recorded.
    await service.update({ emailEnabled: true });
    expect(events.withChange).toHaveBeenCalledTimes(1);
  });

  it('a change that cannot be recorded is not made', async () => {
    const store = storeOf();
    const service = new SendingSettingsService(store as any, recorder(true) as any);
    await expect(service.update({ emailEnabled: true })).rejects.toThrow('row not written');
    expect(store.set).not.toHaveBeenCalled();
    expect(await service.emailEnabled()).toBe(false);
  });
});

describe('EmailService and the email switch', () => {
  const env: Record<string, string> = {
    NOTIFICATIONS_EMAIL_ENABLED: 'true',
    RESEND_API_KEY: 'test-placeholder-key',
    EMAIL_FROM: 'Billing <billing@example.com>',
  };
  const config = { get: (key: string) => env[key] } as any;
  const mail = { to: 'someone@example.com', subject: 'Receipt', html: '<p>hi</p>' };
  let fetchMock: jest.SpyInstance;

  beforeEach(() => {
    jest.spyOn(Logger.prototype, 'log').mockImplementation();
    fetchMock = jest
      .spyOn(global, 'fetch')
      .mockResolvedValue({ ok: true, json: async () => ({ id: 'msg-1' }) } as any);
  });

  it('hands nothing to the provider while the setting is off, whatever the environment says', async () => {
    const settings = new SendingSettingsService(storeOf() as any);
    await expect(new EmailService(config, settings).send(mail)).resolves.toEqual({ skipped: true });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('sends once an operator has turned it on, and stops when it is turned off', async () => {
    const settings = new SendingSettingsService(storeOf() as any);
    const email = new EmailService(config, settings);
    await settings.update({ emailEnabled: true });
    await expect(email.send(mail)).resolves.toEqual({ id: 'msg-1' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await settings.update({ emailEnabled: false });
    await expect(email.send(mail)).resolves.toEqual({ skipped: true });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('fails, to be retried, when the setting cannot be read: the email is not written off', async () => {
    const store = storeOf();
    store.get.mockRejectedValue(new Error('redis down'));
    const email = new EmailService(config, new SendingSettingsService(store as any));
    await expect(email.send(mail)).rejects.toThrow('redis down');
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('the outreach sweep and the outreach switch', () => {
  const build = (enabled: () => Promise<boolean>) => {
    const prisma: any = {
      funnelEvent: { findMany: jest.fn().mockResolvedValue([]) },
      subscription: { findMany: jest.fn().mockResolvedValue([]) },
    };
    const config = { get: (key: string) => (key === 'OUTREACH_ENABLED' ? 'true' : undefined) };
    const scheduler = new OutreachTriggersScheduler(prisma, config as any, { enabled } as any);
    return { scheduler, prisma };
  };

  it('queues nothing while the setting is off, whatever the environment says', async () => {
    const { scheduler, prisma } = build(async () => false);
    await scheduler.run();
    expect(prisma.funnelEvent.findMany).not.toHaveBeenCalled();
    expect(prisma.subscription.findMany).not.toHaveBeenCalled();
  });

  it('looks for triggers once an operator has turned it on', async () => {
    const { scheduler, prisma } = build(async () => true);
    await scheduler.run();
    expect(prisma.funnelEvent.findMany).toHaveBeenCalled();
  });

  it('skips the sweep, without throwing, when the setting cannot be read', async () => {
    const error = jest.spyOn(Logger.prototype, 'error').mockImplementation();
    const { scheduler, prisma } = build(async () => {
      throw new Error('redis down');
    });
    await expect(scheduler.run()).resolves.toBeUndefined();
    expect(prisma.funnelEvent.findMany).not.toHaveBeenCalled();
    expect(error).toHaveBeenCalledTimes(1);
  });
});
