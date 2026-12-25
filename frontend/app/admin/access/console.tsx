'use client'

import { useCallback, useEffect, useState } from 'react'
import { useTranslations } from 'next-intl'
import { ShieldCheck } from 'lucide-react'
import toast from 'react-hot-toast'
import api from '@/lib/api'
import { Card } from '@/components/ui/Card'
import { Button } from '@/components/ui/Button'
import { Select } from '@/components/ui/Select'
import { Input } from '@/components/ui/Input'
import { Table, Thead, Tbody, Tr, Th, Td } from '@/components/ui/Table'
import { PageHeader } from '@/components/ui/PageHeader'
import { ErrorState } from '@/components/ui/ErrorState'
import { EmptyState } from '@/components/ui/EmptyState'
import { TableSkeleton } from '@/components/ui/Skeleton'
import { getErrorMessage } from '@/lib/api-error'

type Mode = 'off' | 'observe' | 'enforce'

interface AccessSettings {
  mode: Mode
  groups: Record<string, Mode>
  updatedAt: string | null
  defaultMode: Mode
  modes: Mode[]
  shared: boolean
  availableGroups: { group: string; routes: number; targets: number }[]
}

interface WouldDeny {
  days: number
  total: number
  routes: { route: string; group: string; count: number }[]
  rows: {
    route: string
    group: string
    principal: string
    client: string | null
    reason: string
    count: number
    lastSeen: string
  }[]
}

const USER_LIMITS = ['requestsPerHour', 'requestsPerDay', 'tokensPerDay'] as const
const DEMO_LIMITS = [
  'demoRequestsPerHour',
  'demoRequestsPerDay',
  'demoTokensPerDay',
  'demoAddressRequestsPerHour',
] as const
type BudgetField = (typeof USER_LIMITS)[number] | (typeof DEMO_LIMITS)[number]
type BudgetLimits = Record<BudgetField, number>

/** The assistant chat budget: GET /v1/admin/assistant/budget. */
interface AssistantBudget {
  limits: BudgetLimits
  defaults: BudgetLimits
  max: BudgetLimits
  updatedAt: string | null
  shared: boolean
}

const asText = (limits: BudgetLimits) =>
  Object.fromEntries(Object.entries(limits).map(([field, n]) => [field, String(n)])) as Record<BudgetField, string>

/** '' in a group's select: no override, the group follows the general mode. */
const INHERIT = ''

export default function AdminAccessPage() {
  const t = useTranslations('admin.access')
  const tc = useTranslations('common')

  const [settings, setSettings] = useState<AccessSettings | null>(null)
  const [mode, setMode] = useState<Mode>('observe')
  const [groups, setGroups] = useState<Record<string, Mode>>({})
  const [counts, setCounts] = useState<WouldDeny | null>(null)
  const [days, setDays] = useState('7')
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  // PROBLEM_LEGACY_MEMBERS: whether errors still carry statusCode, message, error.
  const [legacy, setLegacy] = useState<'on' | 'off'>('on')
  const [legacyStored, setLegacyStored] = useState<'on' | 'off'>('on')
  const [savingLegacy, setSavingLegacy] = useState(false)
  // The assistant chat budget. Absent when the API does not have it (yet).
  const [budget, setBudget] = useState<AssistantBudget | null>(null)
  const [budgetText, setBudgetText] = useState<Record<BudgetField, string> | null>(null)
  const [savingBudget, setSavingBudget] = useState(false)

  const applyBudget = (b: AssistantBudget) => {
    setBudget(b)
    setBudgetText(asText(b.limits))
  }

  const apply = (s: AccessSettings) => {
    setSettings(s)
    setMode(s.mode)
    setGroups(s.groups)
  }

  const load = useCallback(async () => {
    setLoading(true)
    setLoadError(null)
    try {
      const [s, c, p] = await Promise.all([
        api.get('/v1/admin/access/settings'),
        api.get('/v1/admin/access/would-deny', { params: { days } }),
        api.get('/v1/admin/problems/settings'),
      ])
      apply(s.data)
      setLegacy(p.data.legacyMembers)
      setLegacyStored(p.data.legacyMembers)
      setCounts(c.data)
      // On its own: the rest of the page does not depend on it.
      try {
        applyBudget((await api.get('/v1/admin/assistant/budget')).data)
      } catch {
        setBudget(null)
        setBudgetText(null)
      }
    } catch (e: unknown) {
      const err = e as { response?: { data?: { message?: string } } }
      setLoadError(getErrorMessage(err, tc('loadFailed')))
    } finally {
      setLoading(false)
    }
  }, [days, tc])

  useEffect(() => { load() }, [load])

  const enforcing = mode === 'enforce' || Object.values(groups).includes('enforce')
  const dirty =
    !!settings && (mode !== settings.mode || JSON.stringify(groups) !== JSON.stringify(settings.groups))

  const save = async () => {
    // Enforcing refuses requests that pass today: ask once, naming what it does.
    if (enforcing && !window.confirm(t('enforceConfirm'))) return
    setSaving(true)
    try {
      const res = await api.put('/v1/admin/access/settings', { mode, groups })
      apply(res.data)
      toast.success(t('saved'))
    } catch (e: unknown) {
      const err = e as { response?: { data?: { message?: string } } }
      toast.error(getErrorMessage(err, t('saveFailed')))
    } finally {
      setSaving(false)
    }
  }

  const saveLegacy = async () => {
    // Off takes members out of every error body: ask once, naming what it does.
    if (legacy === 'off' && !window.confirm(t('legacyMembers.offConfirm'))) return
    setSavingLegacy(true)
    try {
      const res = await api.put('/v1/admin/problems/settings', { legacyMembers: legacy })
      setLegacy(res.data.legacyMembers)
      setLegacyStored(res.data.legacyMembers)
      toast.success(t('legacyMembers.saved'))
    } catch (e: unknown) {
      toast.error(getErrorMessage(e, t('saveFailed')))
    } finally {
      setSavingLegacy(false)
    }
  }

  const budgetValue = (field: BudgetField): number | null => {
    const raw = budgetText?.[field]?.trim() ?? ''
    if (!/^\d+$/.test(raw)) return null
    const n = Number(raw)
    return budget && n <= budget.max[field] ? n : null
  }
  const budgetFields = [...USER_LIMITS, ...DEMO_LIMITS]
  const budgetValid = budgetFields.every((field) => budgetValue(field) !== null)
  const budgetDirty = !!budget && budgetFields.some((field) => budgetValue(field) !== budget.limits[field])

  const saveBudget = async () => {
    if (!budget || !budgetValid) return
    setSavingBudget(true)
    try {
      const limits = Object.fromEntries(budgetFields.map((field) => [field, budgetValue(field)]))
      applyBudget((await api.put('/v1/admin/assistant/budget', limits)).data)
      toast.success(t('assistantBudget.saved'))
    } catch (e: unknown) {
      toast.error(getErrorMessage(e, t('saveFailed')))
    } finally {
      setSavingBudget(false)
    }
  }

  const budgetInput = (field: BudgetField) => (
    <div key={field}>
      <Input
        label={t(`assistantBudget.fields.${field}`)}
        inputMode="numeric"
        value={budgetText?.[field] ?? ''}
        onChange={(e) => setBudgetText((current) => (current ? { ...current, [field]: e.target.value } : current))}
        error={budget && budgetValue(field) === null ? t('assistantBudget.invalid', { max: budget.max[field] }) : undefined}
      />
      {budget && (
        <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
          {t('assistantBudget.default', { value: budget.defaults[field] })}
        </p>
      )}
    </div>
  )

  const modeOptions = (settings?.modes ?? ['off', 'observe', 'enforce']).map((m) => ({
    value: m,
    label: t(`mode.${m}`),
  }))

  const setGroup = (group: string, value: string) => {
    setGroups((current) => {
      const next = { ...current }
      if (value === INHERIT) delete next[group]
      else next[group] = value as Mode
      return next
    })
  }

  const deniedIn = (group: string) =>
    counts?.routes.filter((r) => r.group === group).reduce((sum, r) => sum + r.count, 0) ?? 0

  return (
    <div>
      <PageHeader title={t('title')} subtitle={t('subtitle')} />

      {loading ? (
        <Card><TableSkeleton /></Card>
      ) : loadError ? (
        <Card><ErrorState message={loadError} onRetry={load} /></Card>
      ) : !settings || !counts ? null : (
        <div className="space-y-6">
          <Card>
            <div className="p-5 space-y-4">
              <h2 className="text-base font-semibold text-slate-900 dark:text-slate-100">{t('legacyMembers.title')}</h2>
              <div className="max-w-sm">
                <Select
                  label={t('legacyMembers.label')}
                  options={[
                    { value: 'on', label: t('legacyMembers.on') },
                    { value: 'off', label: t('legacyMembers.off') },
                  ]}
                  value={legacy}
                  onChange={(e) => setLegacy(e.target.value as 'on' | 'off')}
                />
              </div>
              <p className="text-sm text-slate-500 dark:text-slate-400">
                {t(legacy === 'on' ? 'legacyMembers.helpOn' : 'legacyMembers.helpOff')}
              </p>
              <Button onClick={saveLegacy} disabled={savingLegacy || legacy === legacyStored}>
                {t('legacyMembers.save')}
              </Button>
            </div>
          </Card>
          {budget && budgetText && (
            <Card>
              <div className="p-5 space-y-4">
                <h2 className="text-base font-semibold text-slate-900 dark:text-slate-100">{t('assistantBudget.title')}</h2>
                <p className="text-sm text-slate-500 dark:text-slate-400">{t('assistantBudget.help')}</p>
                <h3 className="text-sm font-semibold text-slate-800 dark:text-slate-200">{t('assistantBudget.users')}</h3>
                <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">{USER_LIMITS.map(budgetInput)}</div>
                <h3 className="text-sm font-semibold text-slate-800 dark:text-slate-200">{t('assistantBudget.demo')}</h3>
                <p className="text-sm text-slate-500 dark:text-slate-400">{t('assistantBudget.demoHelp')}</p>
                <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">{DEMO_LIMITS.map(budgetInput)}</div>
                {!budget.shared && (
                  <p className="text-sm text-amber-600 dark:text-amber-400">{t('assistantBudget.notShared')}</p>
                )}
                <div className="flex items-center gap-4">
                  <Button onClick={saveBudget} loading={savingBudget} disabled={!budgetDirty || !budgetValid}>
                    {t('assistantBudget.save')}
                  </Button>
                  {budget.updatedAt && (
                    <span className="text-xs text-slate-500 dark:text-slate-400">
                      {t('updatedAt', { at: new Date(budget.updatedAt).toLocaleString() })}
                    </span>
                  )}
                </div>
              </div>
            </Card>
          )}
          <Card>
            <div className="p-5 space-y-4">
              <div className="max-w-sm">
                <Select
                  label={t('modeLabel')}
                  options={modeOptions}
                  value={mode}
                  onChange={(e) => setMode(e.target.value as Mode)}
                />
              </div>
              <p className="text-sm text-slate-500 dark:text-slate-400">{t(`modeHelp.${mode}`)}</p>
              {!settings.shared && (
                <p className="text-sm text-amber-600 dark:text-amber-400">{t('notShared')}</p>
              )}
            </div>
            <Table>
              <Thead>
                <tr>
                  <Th>{t('group')}</Th>
                  <Th>{t('routes')}</Th>
                  <Th>{t('targets')}</Th>
                  <Th>{t('wouldDeny', { days: counts.days })}</Th>
                  <Th>{t('groupMode')}</Th>
                </tr>
              </Thead>
              <Tbody>
                {settings.availableGroups.map((g) => (
                  <Tr key={g.group}>
                    <Td className="font-mono text-xs">{g.group}</Td>
                    <Td className="tabular-nums">{g.routes}</Td>
                    <Td className="tabular-nums">{g.targets}</Td>
                    <Td className="tabular-nums">{deniedIn(g.group)}</Td>
                    <Td>
                      <div className="w-44">
                        <Select
                          aria-label={t('groupModeFor', { group: g.group })}
                          options={[{ value: INHERIT, label: t('inherit') }, ...modeOptions]}
                          value={groups[g.group] ?? INHERIT}
                          onChange={(e) => setGroup(g.group, e.target.value)}
                        />
                      </div>
                    </Td>
                  </Tr>
                ))}
              </Tbody>
            </Table>
            <div className="p-5 flex items-center gap-4">
              <Button onClick={save} loading={saving} disabled={!dirty} variant={enforcing ? 'danger' : 'primary'}>
                {tc('save')}
              </Button>
              {settings.updatedAt && (
                <span className="text-xs text-slate-500 dark:text-slate-400">
                  {t('updatedAt', { at: new Date(settings.updatedAt).toLocaleString() })}
                </span>
              )}
            </div>
          </Card>

          <Card>
            <div className="p-5 flex flex-wrap items-end justify-between gap-4">
              <div>
                <h2 className="text-base font-semibold text-slate-800 dark:text-slate-100">{t('countsTitle')}</h2>
                <p className="text-sm text-slate-500 dark:text-slate-400">{t('countsHelp', { total: counts.total })}</p>
              </div>
              <div className="w-40">
                <Select
                  aria-label={t('period')}
                  options={['1', '7', '30', '40'].map((d) => ({ value: d, label: t('lastDays', { days: Number(d) }) }))}
                  value={days}
                  onChange={(e) => setDays(e.target.value)}
                />
              </div>
            </div>
            {counts.rows.length === 0 ? (
              <EmptyState icon={ShieldCheck} title={t('empty')} subtitle={t('emptyHelp')} />
            ) : (
              <Table>
                <Thead>
                  <tr>
                    <Th>{t('route')}</Th>
                    <Th>{t('principal')}</Th>
                    <Th>{t('client')}</Th>
                    <Th>{t('reason')}</Th>
                    <Th>{t('count')}</Th>
                    <Th>{t('lastSeen')}</Th>
                  </tr>
                </Thead>
                <Tbody>
                  {counts.rows.map((r) => (
                    <Tr key={`${r.route}|${r.principal}|${r.client}|${r.reason}`}>
                      <Td className="font-mono text-xs">{r.route}</Td>
                      <Td>{r.principal}</Td>
                      <Td className="font-mono text-xs">{r.client ?? '—'}</Td>
                      <Td className="font-mono text-xs">{r.reason}</Td>
                      <Td className="tabular-nums">{r.count}</Td>
                      <Td>{r.lastSeen}</Td>
                    </Tr>
                  ))}
                </Tbody>
              </Table>
            )}
          </Card>
        </div>
      )}
    </div>
  )
}
