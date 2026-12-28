import * as React from 'react'
import {
  Alert,
  AlertDescription,
  Badge,
  Button,
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  Combobox,
  ComboboxContent,
  ComboboxEmpty,
  ComboboxInput,
  ComboboxItem,
  ComboboxList,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyTitle,
  Field,
  FieldGroup,
  FieldLabel,
  Input,
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Separator,
  ToggleGroup,
  ToggleGroupItem
} from '@chatluna/ui-kit'
import { apiErrorMessage, toast, useTranslate } from '@chatluna/ui-client/client'
import {
  IconArrowDown,
  IconArrowUp,
  IconPlus,
  IconRefresh,
  IconShieldLock,
  IconTrash
} from '@tabler/icons-react'
import { fetchRuleOptions, fetchRules, saveRules } from './api.ts'
import type {
  KbRuleMatchView,
  KbRuleOptionsView,
  KbRulePeerOption,
  KbRuleScene,
  KbRuleView,
  KbRulesKbOption
} from './types.ts'

const LEVEL_VALUES: readonly number[] = [0, 1, 2, 3, 4, 5]
const RULE_PLATFORM_NONE = '__platform_none__'
const RULE_PLATFORM_MANUAL = '__platform_manual__'
const RULE_DEFAULT_GLOBAL = '__default_global__'
const EMPTY_RULE_OPTIONS: KbRuleOptionsView = {
  platforms: [],
  guilds: [],
  users: [],
  kbs: []
}

function sceneOf(value: unknown): KbRuleScene {
  return value === 'direct' || value === 'group' ? value : 'all'
}

function newRuleId(rules: readonly KbRuleView[]): string {
  const base = `rule-${Date.now().toString(36)}`
  const used = new Set(rules.map((rule) => rule.id))
  if (!used.has(base)) return base
  for (let index = 2; index < 1000; index += 1) {
    const candidate = `${base}-${index}`
    if (!used.has(candidate)) return candidate
  }
  return `${base}-${Math.random().toString(36).slice(2, 7)}`
}

function mergeKbOptions(
  primary: readonly KbRulesKbOption[],
  extra: readonly KbRulesKbOption[]
): KbRulesKbOption[] {
  const out: KbRulesKbOption[] = []
  const seen = new Set<string>()
  for (const kb of [...primary, ...extra]) {
    const id = typeof kb.id === 'string' ? kb.id.trim() : ''
    if (id === '' || seen.has(id)) continue
    seen.add(id)
    const name = typeof kb.name === 'string' ? kb.name.trim() : ''
    out.push({ id, name: name === '' ? id : name })
  }
  return out
}

function canonicalKb(value: string, kbs: readonly KbRulesKbOption[]): string {
  const needle = value.trim().toLowerCase()
  for (const kb of kbs) {
    if (kb.id.toLowerCase() === needle || kb.name.toLowerCase() === needle) {
      return kb.name.trim() !== '' ? kb.name : kb.id
    }
  }
  return value.trim()
}

function canonicalSpec(
  spec: readonly string[] | undefined,
  kbs: readonly KbRulesKbOption[]
): string[] {
  if (spec === undefined) return []
  const out: string[] = []
  const seen = new Set<string>()
  for (const item of spec) {
    const value = item.trim() === '*' ? '*' : canonicalKb(item, kbs)
    if (value === '' || seen.has(value.toLowerCase())) continue
    seen.add(value.toLowerCase())
    out.push(value)
  }
  return out
}

function matchSummary(match: KbRuleMatchView | undefined, t: (key: string) => string): string {
  if (match === undefined) return t('rules.match.all')
  const parts: string[] = []
  if (match.scene !== undefined) parts.push(`${t('rules.scene')}: ${t(`rules.scene.${match.scene}`)}`)
  if (match.platform !== undefined && match.platform !== '') parts.push(`platform: ${match.platform}`)
  if (match.guildId !== undefined && match.guildId !== '') parts.push(`guild: ${match.guildId}`)
  if (match.userId !== undefined && match.userId !== '') parts.push(`user: ${match.userId}`)
  if (match.minLevel !== undefined) parts.push(`level ≥ ${match.minLevel}`)
  return parts.length === 0 ? t('rules.match.all') : parts.join(' · ')
}

function specSummary(spec: readonly string[], t: (key: string) => string): string {
  if (spec.includes('*')) return '*'
  return spec.length === 0 ? t('common.none') : spec.join(', ')
}

function SpecPicker({
  label,
  value,
  kbs,
  onChange
}: {
  label: string
  value: readonly string[]
  kbs: readonly KbRulesKbOption[]
  onChange(next: string[]): void
}) {
  const t = useTranslate('kb')
  const wildcard = value.includes('*')
  const options: string[] = []
  const seen = new Set<string>()
  for (const kb of kbs) {
    const option = kb.name.trim() !== '' ? kb.name : kb.id
    if (option === '' || seen.has(option.toLowerCase())) continue
    seen.add(option.toLowerCase())
    options.push(option)
  }
  for (const item of value) {
    if (item === '*' || seen.has(item.toLowerCase())) continue
    seen.add(item.toLowerCase())
    options.push(item)
  }
  const pressed = wildcard ? ['*'] : [...value]
  const handleValueChange = (nextValues: string[]) => {
    if (nextValues.includes('*')) {
      if (!wildcard) onChange(['*'])
      return
    }
    if (wildcard) {
      onChange([])
      return
    }
    const next = value.filter((item) => nextValues.includes(item))
    for (const item of nextValues) {
      if (!next.includes(item)) next.push(item)
    }
    onChange(next)
  }
  return (
    <Field>
      <FieldLabel>{label}</FieldLabel>
      <ToggleGroup
        multiple
        wrap
        size="sm"
        className="kb-spec-picker"
        aria-label={label}
        value={pressed}
        onValueChange={handleValueChange}
      >
        <ToggleGroupItem value="*" className="kb-spec-chip">
          {t('rules.wildcard')}
        </ToggleGroupItem>
        {options.map((option) => (
          <ToggleGroupItem
            key={option}
            value={option}
            className="kb-spec-chip"
            disabled={wildcard}
          >
            {option}
          </ToggleGroupItem>
        ))}
      </ToggleGroup>
    </Field>
  )
}

function RuleLevelSelect({
  value,
  disabled,
  onChange
}: {
  value: string
  disabled: boolean
  onChange(next: string): void
}) {
  const t = useTranslate('kb')
  const label = value === '' ? t('rules.level.any') : t(`rules.level.${value}`)
  return (
    <Select
      value={value === '' ? 'none' : value}
      disabled={disabled}
      onValueChange={(next) => onChange(next === 'none' ? '' : String(next))}
    >
      <SelectTrigger id="kb-rule-level" className="kb-rule-select" aria-label={t('rules.minLevel')}>
        <SelectValue>{label}</SelectValue>
      </SelectTrigger>
      <SelectContent>
        <SelectGroup>
          <SelectItem value="none">{t('rules.level.any')}</SelectItem>
          {LEVEL_VALUES.map((level) => (
            <SelectItem key={level} value={String(level)}>
              {t(`rules.level.${level}`)}
            </SelectItem>
          ))}
        </SelectGroup>
      </SelectContent>
    </Select>
  )
}

function RulePlatformSelect({
  value,
  platforms,
  disabled,
  onChange
}: {
  value: string
  platforms: readonly string[]
  disabled: boolean
  onChange(next: string): void
}) {
  const t = useTranslate('kb')
  const known = value !== '' && platforms.includes(value)
  const custom = value !== '' && !known
  const [manual, setManual] = React.useState(custom)
  const showManual = !known && (manual || custom)
  const selected = showManual ? RULE_PLATFORM_MANUAL : value === '' ? RULE_PLATFORM_NONE : value
  let display = value
  if (showManual) display = t('rules.platform.manual')
  else if (value === '') display = t('rules.platform.any')
  return (
    <div className="kb-rule-picker">
      <Select
        value={selected}
        disabled={disabled}
        onValueChange={(next) => {
          const picked = String(next)
          if (picked === RULE_PLATFORM_MANUAL) {
            setManual(true)
            if (!custom) onChange('')
            return
          }
          setManual(false)
          onChange(picked === RULE_PLATFORM_NONE ? '' : picked)
        }}
      >
        <SelectTrigger id="kb-rule-platform" className="kb-rule-select" aria-label={t('rules.platform')}>
          <SelectValue>{display}</SelectValue>
        </SelectTrigger>
        <SelectContent>
          <SelectGroup>
            <SelectItem value={RULE_PLATFORM_NONE}>{t('rules.platform.any')}</SelectItem>
            {platforms.map((platform) => (
              <SelectItem key={platform} value={platform}>
                {platform}
              </SelectItem>
            ))}
            <SelectItem value={RULE_PLATFORM_MANUAL}>{t('rules.platform.manual')}</SelectItem>
          </SelectGroup>
        </SelectContent>
      </Select>
      {showManual && (
        <Input
          id="kb-rule-platform-manual"
          type="text"
          value={value}
          placeholder={t('rules.platform.manualPlaceholder')}
          disabled={disabled}
          maxLength={256}
          autoComplete="off"
          aria-label={t('rules.platform.manual')}
          onChange={(event: React.ChangeEvent<HTMLInputElement>) => onChange(event.target.value)}
        />
      )}
    </div>
  )
}

function pickerMatches(label: string, query: string): boolean {
  const needle = query.trim().toLowerCase()
  return needle === '' || label.toLowerCase().includes(needle)
}

function RulePicker({
  id,
  value,
  options,
  placeholder,
  emptyLabel,
  disabled,
  onChange
}: {
  id: string
  value: string
  options: readonly KbRulePeerOption[]
  placeholder: string
  emptyLabel: string
  disabled: boolean
  onChange(next: string): void
}) {
  const items: string[] = []
  const labels = new Map<string, string>()
  for (const item of options) {
    const raw = typeof item.id === 'string' ? item.id : String(item.id)
    if (raw === '' || labels.has(raw)) continue
    items.push(raw)
    const name = typeof item.name === 'string' ? item.name.trim() : ''
    labels.set(raw, name === '' ? raw : `${name} · ${raw}`)
  }
  return (
    <Combobox
      items={items}
      value={items.includes(value) ? value : null}
      inputValue={value}
      disabled={disabled}
      filter={(item, query) => pickerMatches(labels.get(String(item)) ?? String(item), query)}
      onInputValueChange={(next) => onChange(next)}
      onValueChange={(next) => onChange(typeof next === 'string' ? next : '')}
    >
      <ComboboxInput
        id={id}
        className="kb-rule-picker-input"
        placeholder={placeholder}
        disabled={disabled}
        autoComplete="off"
        aria-label={placeholder}
      />
      <ComboboxContent>
        <ComboboxEmpty>{emptyLabel}</ComboboxEmpty>
        <ComboboxList>
          {(raw: unknown) => {
            const itemValue = typeof raw === 'string' ? raw : String(raw)
            return (
              <ComboboxItem key={itemValue} value={itemValue}>
                <span className="kb-rule-picker-name">{labels.get(itemValue) ?? itemValue}</span>
              </ComboboxItem>
            )
          }}
        </ComboboxList>
      </ComboboxContent>
    </Combobox>
  )
}

function RuleDefaultKbSelect({
  value,
  kbs,
  disabled,
  onChange
}: {
  value: string
  kbs: readonly KbRulesKbOption[]
  disabled: boolean
  onChange(next: string): void
}) {
  const t = useTranslate('kb')
  const entries: { value: string; label: string }[] = []
  const seen = new Set<string>()
  for (const kb of kbs) {
    const id = kb.id.trim()
    if (id === '' || seen.has(id)) continue
    seen.add(id)
    const name = kb.name.trim()
    entries.push({ value: id, label: name === '' ? id : name })
  }
  if (value !== '' && !seen.has(value)) entries.push({ value, label: value })
  const current = entries.find((entry) => entry.value === value)
  return (
    <Select
      value={value === '' ? RULE_DEFAULT_GLOBAL : value}
      disabled={disabled}
      onValueChange={(next) => onChange(next === RULE_DEFAULT_GLOBAL ? '' : String(next))}
    >
      <SelectTrigger id="kb-rule-default" className="kb-rule-select" aria-label={t('rules.defaultKb')}>
        <SelectValue>{value === '' ? t('rules.defaultKbPlaceholder') : current?.label ?? value}</SelectValue>
      </SelectTrigger>
      <SelectContent>
        <SelectGroup>
          <SelectItem value={RULE_DEFAULT_GLOBAL}>{t('rules.defaultKbPlaceholder')}</SelectItem>
          {entries.map((entry) => (
            <SelectItem key={entry.value} value={entry.value}>
              {entry.label}
            </SelectItem>
          ))}
        </SelectGroup>
      </SelectContent>
    </Select>
  )
}

function RuleEditorDialog({
  mode,
  rule,
  kbs,
  options,
  onCancel,
  onApply
}: {
  mode: 'create' | 'edit'
  rule: KbRuleView
  kbs: readonly KbRulesKbOption[]
  options: KbRuleOptionsView
  onCancel(): void
  onApply(rule: KbRuleView): void
}) {
  const t = useTranslate('kb')
  const [scene, setScene] = React.useState<KbRuleScene>(sceneOf(rule.match?.scene))
  const [platform, setPlatform] = React.useState(rule.match?.platform ?? '')
  const [guildId, setGuildId] = React.useState(rule.match?.guildId ?? '')
  const [userId, setUserId] = React.useState(rule.match?.userId ?? '')
  const [minLevel, setMinLevel] = React.useState(
    rule.match?.minLevel === undefined ? '' : String(rule.match.minLevel)
  )
  const [defaultKb, setDefaultKb] = React.useState(rule.defaultKb ?? '')
  const [readableKbs, setReadableKbs] = React.useState(() => canonicalSpec(rule.readableKbs, kbs))
  const [writableKbs, setWritableKbs] = React.useState(() => canonicalSpec(rule.writableKbs, kbs))
  const [manageableKbs, setManageableKbs] = React.useState(() => canonicalSpec(rule.manageableKbs, kbs))

  const activePlatform = platform.trim()
  const guildOptions = activePlatform === ''
    ? options.guilds
    : options.guilds.filter((item) => (item.platform ?? '') === '' || item.platform === activePlatform)
  const userOptions = activePlatform === ''
    ? options.users
    : options.users.filter((item) => (item.platform ?? '') === '' || item.platform === activePlatform)

  const submit = (event: React.FormEvent) => {
    event.preventDefault()
    const parsedLevel = Number(minLevel)
    const levelValue = minLevel !== '' && Number.isInteger(parsedLevel) && parsedLevel >= 0 && parsedLevel <= 5
      ? parsedLevel
      : undefined
    const match: KbRuleMatchView = {
      scene,
      ...(activePlatform === '' ? {} : { platform: activePlatform }),
      ...(guildId.trim() === '' ? {} : { guildId: guildId.trim() }),
      ...(userId.trim() === '' ? {} : { userId: userId.trim() }),
      ...(levelValue === undefined ? {} : { minLevel: levelValue })
    }
    const next: KbRuleView = {
      id: rule.id,
      match,
      ...(defaultKb.trim() === '' ? {} : { defaultKb: defaultKb.trim() }),
      readableKbs,
      writableKbs,
      manageableKbs,
      ...(rule.isOwner === true ? { isOwner: true } : {})
    }
    onApply(next)
  }

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onCancel()
      }}
    >
      <DialogContent className="max-h-[88dvh] overflow-y-auto sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>
            {mode === 'create' ? t('rules.createTitle') : t('rules.editTitle')}
          </DialogTitle>
          <DialogDescription>{t('rules.editorHint')}</DialogDescription>
        </DialogHeader>
        <form onSubmit={submit}>
          <FieldGroup>
            <Card className="kb-rule-card" size="sm">
              <CardContent>
                <FieldGroup>
                  <div className="kb-settings-fields">
                    <Field>
                      <FieldLabel htmlFor="kb-rule-scene">{t('rules.scene')}</FieldLabel>
                      <Select value={scene} onValueChange={(value) => setScene(sceneOf(value))}>
                        <SelectTrigger id="kb-rule-scene" className="kb-rule-select" aria-label={t('rules.scene')}>
                          <SelectValue>{t(`rules.scene.${scene}`)}</SelectValue>
                        </SelectTrigger>
                        <SelectContent>
                          <SelectGroup>
                            <SelectItem value="all">{t('rules.scene.all')}</SelectItem>
                            <SelectItem value="direct">{t('rules.scene.direct')}</SelectItem>
                            <SelectItem value="group">{t('rules.scene.group')}</SelectItem>
                          </SelectGroup>
                        </SelectContent>
                      </Select>
                    </Field>
                    <Field>
                      <FieldLabel htmlFor="kb-rule-level">{t('rules.minLevel')}</FieldLabel>
                      <RuleLevelSelect value={minLevel} disabled={false} onChange={setMinLevel} />
                    </Field>
                    <Field>
                      <FieldLabel htmlFor="kb-rule-platform">{t('rules.platform')}</FieldLabel>
                      <RulePlatformSelect
                        value={platform}
                        platforms={options.platforms}
                        disabled={false}
                        onChange={setPlatform}
                      />
                    </Field>
                    <Field>
                      <FieldLabel htmlFor="kb-rule-guild">{t('rules.guildId')}</FieldLabel>
                      <RulePicker
                        id="kb-rule-guild"
                        value={guildId}
                        options={guildOptions}
                        placeholder={t('rules.guild.pickerPlaceholder')}
                        emptyLabel={t('rules.guild.pickerEmpty')}
                        disabled={false}
                        onChange={setGuildId}
                      />
                    </Field>
                    <Field>
                      <FieldLabel htmlFor="kb-rule-user">{t('rules.userId')}</FieldLabel>
                      <RulePicker
                        id="kb-rule-user"
                        value={userId}
                        options={userOptions}
                        placeholder={t('rules.user.pickerPlaceholder')}
                        emptyLabel={t('rules.user.pickerEmpty')}
                        disabled={false}
                        onChange={setUserId}
                      />
                    </Field>
                    <Field>
                      <FieldLabel htmlFor="kb-rule-default">{t('rules.defaultKb')}</FieldLabel>
                      <RuleDefaultKbSelect
                        value={defaultKb}
                        kbs={kbs}
                        disabled={false}
                        onChange={setDefaultKb}
                      />
                    </Field>
                  </div>
                  <SpecPicker
                    label={t('rules.readableKbs')}
                    value={readableKbs}
                    kbs={kbs}
                    onChange={setReadableKbs}
                  />
                  <SpecPicker
                    label={t('rules.writableKbs')}
                    value={writableKbs}
                    kbs={kbs}
                    onChange={setWritableKbs}
                  />
                  <SpecPicker
                    label={t('rules.manageableKbs')}
                    value={manageableKbs}
                    kbs={kbs}
                    onChange={setManageableKbs}
                  />
                </FieldGroup>
              </CardContent>
            </Card>
            <DialogFooter>
              <Button type="button" variant="outline" onClick={onCancel}>
                {t('actions.cancel')}
              </Button>
              <Button type="submit">
                {mode === 'create' ? t('rules.applyCreate') : t('rules.applyEdit')}
              </Button>
            </DialogFooter>
          </FieldGroup>
        </form>
      </DialogContent>
    </Dialog>
  )
}

export function RulesPanel({ onChanged }: { onChanged(): void }) {
  const t = useTranslate('kb')
  const [rules, setRules] = React.useState<readonly KbRuleView[]>([])
  const [baseline, setBaseline] = React.useState('[]')
  const [kbs, setKbs] = React.useState<readonly KbRulesKbOption[]>([])
  const [ruleOptions, setRuleOptions] = React.useState<KbRuleOptionsView>(EMPTY_RULE_OPTIONS)
  const [loading, setLoading] = React.useState(true)
  const [saving, setSaving] = React.useState(false)
  const [error, setError] = React.useState<string>()
  const [editor, setEditor] = React.useState<
    { mode: 'create' | 'edit'; index: number; rule: KbRuleView } | undefined
  >()

  const load = React.useCallback(() => {
    let active = true
    setLoading(true)
    setError(undefined)
    fetchRules().then(
      (data) => {
        if (!active) return
        setRules(data.rules)
        setBaseline(JSON.stringify(data.rules))
        setKbs(data.kbs)
      },
      (reason: unknown) => {
        if (active) setError(apiErrorMessage(reason))
      }
    ).finally(() => {
      if (active) setLoading(false)
    })
    return () => {
      active = false
    }
  }, [])

  const loadOptions = React.useCallback(() => {
    let active = true
    fetchRuleOptions().then(
      (data) => {
        if (active) setRuleOptions(data)
      },
      () => {
        if (active) setRuleOptions(EMPTY_RULE_OPTIONS)
      }
    )
    return () => {
      active = false
    }
  }, [])

  React.useEffect(() => load(), [load])
  React.useEffect(() => loadOptions(), [loadOptions])

  const mergedKbs = React.useMemo(
    () => mergeKbOptions(kbs, ruleOptions.kbs),
    [kbs, ruleOptions.kbs]
  )
  const dirty = JSON.stringify(rules) !== baseline

  const applyRule = (next: KbRuleView) => {
    if (editor === undefined) return
    const id = typeof next.id === 'string' ? next.id.trim() : ''
    const normalized: KbRuleView = { ...next, id: id === '' ? newRuleId(rules) : id }
    if (editor.mode === 'create') {
      setRules([...rules, normalized])
    } else {
      setRules(rules.map((rule, index) => (index === editor.index ? normalized : rule)))
    }
    setEditor(undefined)
  }

  const moveRule = (index: number, delta: number) => {
    const target = index + delta
    if (target < 0 || target >= rules.length) return
    const next = [...rules]
    const item = next[index]
    const swap = next[target]
    if (item === undefined || swap === undefined) return
    next[index] = swap
    next[target] = item
    setRules(next)
  }

  const removeRule = (index: number) => {
    const rule = rules[index]
    if (rule === undefined) return
    if (!window.confirm(t('rules.deleteConfirm', { id: rule.id }))) return
    setRules(rules.filter((_, at) => at !== index))
  }

  const save = () => {
    if (saving) return
    if (rules.length === 0 && !window.confirm(t('rules.emptyConfirm'))) return
    setSaving(true)
    setError(undefined)
    saveRules(rules).then(
      (data) => {
        setRules(data.rules)
        setBaseline(JSON.stringify(data.rules))
        setKbs(data.kbs)
        toast.success(t('rules.saved'))
        onChanged()
      },
      (reason: unknown) => {
        const message = apiErrorMessage(reason)
        setError(message)
        toast.error(message)
      }
    ).finally(() => setSaving(false))
  }

  return (
    <section className="kb-engine-section kb-rules-panel">
      <div className="kb-section-head">
        <h3 className="kb-section-title">{t('rules.title')}</h3>
        <span className="kb-muted kb-rules-hint">{t('rules.hint')}</span>
        <div className="kb-hero-actions">
          <Button
            variant="outline"
            size="sm"
            disabled={loading || saving}
            onClick={() => {
              load()
              loadOptions()
            }}
          >
            <IconRefresh size={15} aria-hidden="true" />
            {t('actions.refresh')}
          </Button>
          <Button
            variant="outline"
            size="sm"
            disabled={loading || saving}
            onClick={() => setEditor({ mode: 'create', index: -1, rule: { id: newRuleId(rules), match: { scene: 'all' }, readableKbs: [], writableKbs: [], manageableKbs: [] } })}
          >
            <IconPlus size={15} aria-hidden="true" />
            {t('rules.add')}
          </Button>
          <Button size="sm" disabled={!dirty || saving || loading} onClick={save}>
            {saving ? t('rules.saving') : t('rules.save')}
          </Button>
        </div>
      </div>

      {error !== undefined && (
        <Alert variant="destructive">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}

      {(rules.length > 0 || (!loading && error === undefined)) && (
        <div className="kb-rules-list">
          {!loading && error === undefined && (
            <Card className="kb-rule-card kb-rule-system" size="sm">
              <CardHeader className="kb-rule-head">
                <span className="kb-rule-system-icon" aria-hidden="true">
                  <IconShieldLock size={16} />
                </span>
                <CardTitle className="kb-rule-system-title">{t('rules.systemOwnerTitle')}</CardTitle>
                <Badge variant="secondary">{t('rules.systemBadge')}</Badge>
              </CardHeader>
              <CardContent>
                <p className="kb-rule-system-desc">{t('rules.systemOwnerDesc')}</p>
              </CardContent>
            </Card>
          )}
          {rules.map((rule, index) => (
            <Card key={rule.id} className="kb-rule-card" size="sm">
              <CardHeader className="kb-rule-head">
                <span className="kb-rule-order kb-num">#{index + 1}</span>
                <CardTitle className="kb-rule-id">{rule.id}</CardTitle>
                {rule.isOwner === true && <Badge variant="secondary">{t('rules.owner')}</Badge>}
                <div className="kb-rule-actions">
                  <Button
                    variant="ghost"
                    size="icon-sm"
                    aria-label={t('rules.moveUp')}
                    title={t('rules.moveUp')}
                    disabled={index === 0 || saving}
                    onClick={() => moveRule(index, -1)}
                  >
                    <IconArrowUp size={14} aria-hidden="true" />
                  </Button>
                  <Button
                    variant="ghost"
                    size="icon-sm"
                    aria-label={t('rules.moveDown')}
                    title={t('rules.moveDown')}
                    disabled={index === rules.length - 1 || saving}
                    onClick={() => moveRule(index, 1)}
                  >
                    <IconArrowDown size={14} aria-hidden="true" />
                  </Button>
                  <Button
                    variant="ghost"
                    size="sm"
                    disabled={saving}
                    onClick={() => setEditor({ mode: 'edit', index, rule })}
                  >
                    {t('rules.edit')}
                  </Button>
                  <Button
                    variant="ghost"
                    size="sm"
                    className="kb-danger-action"
                    disabled={saving}
                    onClick={() => removeRule(index)}
                  >
                    <IconTrash size={14} aria-hidden="true" />
                    {t('actions.delete')}
                  </Button>
                </div>
              </CardHeader>
              <Separator />
              <CardContent className="kb-rule-grid">
                <span>
                  <strong>{t('rules.match')}</strong>
                  {matchSummary(rule.match, t)}
                </span>
                <span>
                  <strong>{t('rules.defaultKb')}</strong>
                  {rule.defaultKb ?? t('common.none')}
                </span>
                <span>
                  <strong>{t('rules.readableKbs')}</strong>
                  {specSummary(canonicalSpec(rule.readableKbs, mergedKbs), t)}
                </span>
                <span>
                  <strong>{t('rules.writableKbs')}</strong>
                  {specSummary(canonicalSpec(rule.writableKbs, mergedKbs), t)}
                </span>
                <span>
                  <strong>{t('rules.manageableKbs')}</strong>
                  {specSummary(canonicalSpec(rule.manageableKbs, mergedKbs), t)}
                </span>
              </CardContent>
            </Card>
          ))}
        </div>
      )}

      {!loading && error === undefined && rules.length === 0 && (
        <Empty>
          <EmptyHeader>
            <EmptyTitle>{t('rules.emptyTitle')}</EmptyTitle>
            <EmptyDescription>{t('rules.emptyWarning')}</EmptyDescription>
          </EmptyHeader>
        </Empty>
      )}

      {loading && rules.length === 0 && <p className="kb-muted">{t('common.loading')}</p>}

      {editor !== undefined && (
        <RuleEditorDialog
          mode={editor.mode}
          rule={editor.rule}
          kbs={mergedKbs}
          options={ruleOptions}
          onCancel={() => setEditor(undefined)}
          onApply={applyRule}
        />
      )}

      {dirty && (
        <p className="kb-rules-dirty">{t('rules.dirtyHint')}</p>
      )}
    </section>
  )
}
