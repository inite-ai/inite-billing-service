/* eslint-disable */
/**
 * Applies a metered-features catalogue (docs/catalog/education-metering-*.json)
 * to billing: one MeteredFeature per entry, under the file's service, with
 * its unit, creditsPerUnit and tierRates.
 *
 * Runs inside the billing container with billing's own Prisma client, fed on
 * stdin by apply-metered-features.sh, which prepends the catalogue as
 * `globalThis.CATALOG` and the mode as `globalThis.MODE`:
 *
 *   backup   prints the feature rows this run may touch, writes nothing;
 *   dry-run  does the whole apply in one transaction, prints, rolls back;
 *   apply    the same, committed.
 *
 * Idempotent. All or nothing: a missing service, or a code that belongs to
 * another service, stops the run before anything is committed. Never reads or
 * prints a service's keys. Prints only `code | service | unit | rate | tiers | active`.
 *
 * Locally, against a test database: node apply-metered-features.js <catalogue.json> [mode]
 */
const fs = require('fs');
const { PrismaClient, Prisma } = require('@prisma/client');

const CATALOG = globalThis.CATALOG ?? JSON.parse(fs.readFileSync(process.argv[2] || '', 'utf8'));
const MODE = globalThis.MODE ?? process.argv[3] ?? process.env.MODE ?? 'dry-run';
if (!['backup', 'dry-run', 'apply'].includes(MODE)) {
  console.error(`unknown mode ${MODE}: backup | dry-run | apply`);
  process.exit(2);
}

class Refused extends Error {}
class RolledBack extends Error {}

/** JSON with keys sorted: jsonb does not keep key order. */
const canon = (v) =>
  JSON.stringify(v && typeof v === 'object' ? Object.keys(v).sort().reduce((o, k) => ((o[k] = v[k]), o), {}) : v);

function check(f) {
  if (!/^[a-z0-9][a-z0-9._-]{0,99}$/.test(f.code)) throw new Refused(`bad code ${f.code}`);
  if (!/^\d+(\.\d{1,6})?$/.test(String(f.creditsPerUnit)))
    throw new Refused(`${f.code}: creditsPerUnit is a decimal string with at most 6 places`);
  for (const [tier, rate] of Object.entries(f.tierRates || {})) {
    if (typeof rate !== 'number' || !(rate >= 0)) throw new Refused(`${f.code}: tier ${tier} rate`);
  }
}

async function apply(tx) {
  const service = await tx.service.findUnique({
    where: { code: CATALOG.service },
    select: { id: true, code: true },
  });
  if (!service) throw new Refused(`service ${CATALOG.service} does not exist`);
  const rows = [];
  for (const f of CATALOG.features) {
    check(f);
    const want = {
      name: f.name,
      unit: f.unit,
      creditsPerUnit: new Prisma.Decimal(String(f.creditsPerUnit)),
      tierRates: f.tierRates || {},
      serviceId: service.id,
      isActive: true,
    };
    let row = await tx.meteredFeature.findUnique({ where: { code: f.code } });
    if (!row) {
      row = await tx.meteredFeature.create({ data: { code: f.code, ...want } });
    } else {
      if (row.serviceId && row.serviceId !== service.id)
        throw new Refused(`${f.code} belongs to another service`);
      const differs =
        row.name !== want.name ||
        row.unit !== want.unit ||
        !new Prisma.Decimal(row.creditsPerUnit).equals(want.creditsPerUnit) ||
        canon(row.tierRates) !== canon(want.tierRates) ||
        row.serviceId !== service.id ||
        !row.isActive;
      if (differs) row = await tx.meteredFeature.update({ where: { id: row.id }, data: want });
    }
    rows.push([row.code, service.code, row.unit, String(row.creditsPerUnit), canon(row.tierRates), row.isActive]);
  }
  return rows;
}

async function backup(prisma) {
  const rows = await prisma.meteredFeature.findMany({
    where: { code: { in: CATALOG.features.map((f) => f.code) } },
  });
  process.stdout.write(JSON.stringify({ meteredFeatures: rows }, null, 2) + '\n');
}

async function main() {
  const prisma = new PrismaClient();
  try {
    if (MODE === 'backup') return await backup(prisma);
    let rows;
    try {
      await prisma.$transaction(
        async (tx) => {
          rows = await apply(tx);
          if (MODE === 'dry-run') throw new RolledBack();
        },
        { timeout: 60000, maxWait: 10000, isolationLevel: 'Serializable' },
      );
    } catch (e) {
      if (!(e instanceof RolledBack)) throw e;
    }
    const out = ['code | service | unit | rate | tiers | active'];
    for (const r of rows) out.push(r.map(String).join(' | '));
    process.stdout.write(out.join('\n') + '\n');
    process.stderr.write(MODE === 'apply' ? 'committed\n' : 'dry run: rolled back, nothing written\n');
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((e) => {
  process.stderr.write(
    (e instanceof Refused
      ? `refused, nothing written: ${e.message}`
      : `failed, nothing written: ${e && e.message ? e.message.split('\n')[0] : e}`) + '\n',
  );
  process.exit(1);
});
