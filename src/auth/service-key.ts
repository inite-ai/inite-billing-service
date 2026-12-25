import { emitSecurityEvent } from '../security-events/emit';
import type { ServiceKeyDoor } from '../security-events/catalogue';
import { serviceKeyRef } from '../security-events/scrub';

interface ServiceRow {
  id: string;
  code: string;
  isActive: boolean;
}

/**
 * The one lookup of a presented `x-api-key`, for the three guards that take
 * one. Returns the service the key names, or null; whether it is switched on
 * is still the guard's question, as before.
 *
 * A key that names no service, or a service that is switched off, is recorded
 * as `service_key.rejected`. The event carries a short keyed hash of the key
 * (security-events/scrub.ts), never the key.
 */
export async function findServiceByKey<T extends ServiceRow>(
  prisma: { service: { findUnique(args: { where: { apiKey: string } }): Promise<T | null> } },
  apiKey: string,
  door: ServiceKeyDoor,
): Promise<T | null> {
  const service = await prisma.service.findUnique({ where: { apiKey } });
  if (!service || !service.isActive) {
    // Recording never fails the lookup: without a reference the event still says a key was rejected.
    const keyRef = await serviceKeyRef(apiKey).catch(() => 'unavailable');
    emitSecurityEvent({
      event: 'service_key.rejected',
      reason: service ? 'inactive_service' : 'unknown_key',
      door,
      keyRef,
      targetId: service?.id ?? null,
      clientId: service?.code ?? null,
    });
  }
  return service;
}
