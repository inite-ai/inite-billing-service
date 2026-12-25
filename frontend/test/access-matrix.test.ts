import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { accessMatrix, CONSOLE_PAGES, INSTALLATION, matrixTitle, policy, sectionOfPath, sectionsFor, type ConsoleSection } from '@/lib/access-policy'
import { checkRouteAccess, getUserToken } from '@/lib/middleware/auth'

/** The session cookie the gate reads, as a test sets it. */
let cookie: string | null = null

vi.mock('next/headers', () => ({
  cookies: async () => ({ get: (name: string) => (name === 'access_token' && cookie ? { value: cookie } : undefined) }),
}))
vi.mock('next/navigation', () => ({
  redirect: (to: string) => {
    throw new Error(`redirect:${to}`)
  },
  notFound: () => {
    throw new Error('not-found')
  },
}))

const { access } = await import('@/lib/access')

const b64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url')
/** An unsigned token: this app decodes claims, the API verifies them. */
const token = (claims: Record<string, unknown>) =>
  `${b64({ alg: 'none' })}.${b64({ sub: 'did:inite:person', exp: Math.floor(Date.now() / 1000) + 3600, ...claims })}.x`

const OPERATOR = { platform_role: 'superadmin', roles: ['admin'] }
const opens = async (run: () => Promise<unknown>) => run().then(() => true, () => false)

beforeEach(() => {
  cookie = null
})

describe('the access matrix, from the policy, through the real gate', () => {
  for (const c of accessMatrix()) {
    it(matrixTitle(c), async () => {
      // A non-member of this installation is a visitor with no session: every signed-in person is an account.
      cookie = c.operator ? token(OPERATOR) : c.role ? token({}) : null
      expect(await opens(() => access.requireSection(c.section, INSTALLATION, c.action))).toBe(c.allowed)
      // The middleware answers the address bar the same way for a read.
      if (c.action === 'read') {
        const path = c.section === 'account' ? '/dashboard' : CONSOLE_PAGES[c.section]
        const user = await getUserToken(new Request('http://localhost' + path, { headers: cookie ? { cookie: `access_token=${cookie}` } : {} }))
        expect(checkRouteAccess(user, path).allowed).toBe(c.allowed)
      }
    })
  }

  it('holds every caller and section the policy has', () => {
    const cases = accessMatrix()
    // Each role, a person with no role and the operator, by every section, by read and write.
    expect(cases).toHaveLength((policy.roles.length + 2) * Object.keys(policy.sections).length * 2)
    // Somebody is refused and somebody is let in: a policy that answers one thing proves no gate.
    expect(new Set(cases.map((c) => c.allowed))).toEqual(new Set([true, false]))
  })
})

describe('who the operator is', () => {
  const consoleOpen = () => opens(() => access.requireSection('paymentProviders', INSTALLATION, 'write'))

  it('is not an organisation admin: `roles` alone opens nothing of the console', async () => {
    cookie = token({ roles: ['admin'], org_role: 'owner', metadata: { isAdmin: true } })
    expect(await consoleOpen()).toBe(false)
  })

  it('is never a demo session', async () => {
    cookie = token({ ...OPERATOR, demo: true })
    expect(await consoleOpen()).toBe(false)
    cookie = token({ ...OPERATOR, org_id: 'a7a71c00-de00-4000-8000-000000000001' })
    expect(await consoleOpen()).toBe(false)
  })

  it('is not an expired session', async () => {
    cookie = token({ ...OPERATOR, exp: Math.floor(Date.now() / 1000) - 10 })
    expect(await consoleOpen()).toBe(false)
  })

  it('has this installation only: another tenant is not found', async () => {
    cookie = token(OPERATOR)
    await expect(access.requireSection('orders', 'elsewhere')).rejects.toMatchObject({ code: 'not_found' })
  })
})

describe('a console page', () => {
  it('sends a visitor to the sign-in, an account to their dashboard, and serves the operator', async () => {
    await expect(access.page('payouts', INSTALLATION)).rejects.toThrow('redirect:/login')
    cookie = token({})
    await expect(access.page('payouts', INSTALLATION)).rejects.toThrow('redirect:/dashboard')
    cookie = token(OPERATOR)
    await expect(access.page('payouts', INSTALLATION)).resolves.toMatchObject({ operator: true, tenantId: INSTALLATION })
  })

  it('draws the whole menu for the operator and none of it for an account', () => {
    const consoleSections = Object.keys(CONSOLE_PAGES)
    expect(sectionsFor({ role: 'account', operator: true }).filter((s) => s !== 'account')).toEqual(consoleSections)
    expect(sectionsFor({ role: 'account' })).toEqual(['account'])
  })
})

// The family's check (`inite-standards access-model`) is not part of this
// repository's CI. This holds the same line here: a page or a route handler added without a guard fails.
describe('every unit asks', () => {
  const root = join(__dirname, '..')
  const walk = (dir: string): string[] =>
    readdirSync(dir).flatMap((name) => {
      const file = join(dir, name)
      return statSync(file).isDirectory() ? walk(file) : [file]
    })
  const files = walk(join(root, 'app')).map((f) => relative(root, f))

  it('each page under /admin is a server page whose first statement is its own section\'s gate', () => {
    const pages = files.filter((f) => f.startsWith('app/admin/') && /(^|\/)page\.(tsx|mdx)$/.test(f))
    const seen: string[] = []
    for (const page of pages) {
      const src = readFileSync(join(root, page), 'utf8')
      const route = '/' + page.replace(/^app\//, '').replace(/\/?page\.(tsx|mdx)$/, '')
      const first = /export default async function \w+\([^)]*\)\s*\{\s*(?:const \w+ = )?await access\.page\('(\w+)', INSTALLATION\)/.exec(src)
      expect(src.startsWith("'use client'"), `${page} is a client component`).toBe(false)
      expect(first, `${page} does not start with access.page(...)`).not.toBeNull()
      expect(CONSOLE_PAGES[first![1] as ConsoleSection], `${page} asks for another page's section`).toBe(route)
      expect(sectionOfPath(route)).toBe(first![1])
      seen.push(first![1])
    }
    expect(seen.sort()).toEqual(Object.keys(CONSOLE_PAGES).sort())
  })

  it('each route handler is behind the policy or named public with its reason', () => {
    const standards = JSON.parse(readFileSync(join(root, '..', '.inite', 'standards.json'), 'utf8'))
    const named = Object.keys(standards.access.public)
    for (const file of files.filter((f) => /(^|\/)route\.tsx?$/.test(f))) {
      const guarded = /\baccess\.(route|requireSection)\(/.test(readFileSync(join(root, file), 'utf8'))
      expect(guarded || named.includes(`frontend/${file}`), `${file} meets no guard and is not named in access.public`).toBe(true)
    }
    for (const key of named) expect(files, `access.public names ${key}, which is gone`).toContain(key.replace(/^frontend\//, ''))
  })
})
