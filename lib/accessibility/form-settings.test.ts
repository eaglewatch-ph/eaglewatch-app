import { describe, it, expect } from 'vitest'
import {
  DEFAULT_FORM_SETTINGS, FORM_FIELD_KEYS, LOCKED_FIELDS, parseFormSettingsForSave, resolveFormSettings,
} from './form-settings'

describe('resolveFormSettings (the read path a guard goes through)', () => {
  it('nothing stored is exactly today\'s built-in form', () => {
    expect(resolveFormSettings(null)).toEqual(DEFAULT_FORM_SETTINGS)
    expect(resolveFormSettings('garbage')).toEqual(DEFAULT_FORM_SETTINGS)
  })

  it('a bad value on one key falls back for that key only; a locked field cannot be hidden', () => {
    const s = resolveFormSettings({
      fields: { city: { label: 'Lungsod', status: 'hidden' }, contact_number: { status: 'hidden' }, address_line_1: { label: 'x'.repeat(121) } },
      title: 7,
    })
    expect(s.fields.city).toEqual({ ...DEFAULT_FORM_SETTINGS.fields.city, label: 'Lungsod', status: 'hidden' })
    expect(s.fields.contact_number.status).toBe('required')
    expect(s.fields.address_line_1.label).toBe(DEFAULT_FORM_SETTINGS.fields.address_line_1.label)
    expect(s.title).toBe(DEFAULT_FORM_SETTINGS.title)
  })

  it('an empty help or intro is kept as "show nothing"; an empty label falls back', () => {
    const s = resolveFormSettings({ intro: '  ', fields: { city: { help: '', label: ' ' } } })
    expect(s.intro).toBe('')
    expect(s.fields.city.help).toBe('')
    expect(s.fields.city.label).toBe('City')
  })
})

describe('parseFormSettingsForSave (the strict path an admin save goes through)', () => {
  it('an over-cap label is refused and the message never echoes the input', () => {
    const r = parseFormSettingsForSave({ fields: { city: { label: 'Z'.repeat(121) } } })
    expect(r).toEqual({ ok: false, error: 'Text too long: City (max 120 characters).' })
  })

  it('an empty label is refused (no silent default on save)', () => {
    const r = parseFormSettingsForSave({ title: '   ' })
    expect(r.ok).toBe(false)
  })

  it('a crafted payload: unknown keys are dropped, locked fields come back required, a bad status is refused', () => {
    const r = parseFormSettingsForSave({ evil: 1, fields: { evil_key: {}, civil_status: { status: 'hidden' }, contact_number: { status: 'optional' } } })
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(Object.keys(r.settings.fields)).toEqual([...FORM_FIELD_KEYS])
    expect(JSON.stringify(r.settings)).not.toContain('evil')
    for (const k of LOCKED_FIELDS) expect(r.settings.fields[k].status).toBe('required')
    expect(parseFormSettingsForSave({ fields: { city: { status: 'gone' } } }).ok).toBe(false)
  })

  it('trims and keeps an empty help text', () => {
    const r = parseFormSettingsForSave({ title: '  Hello  ', fields: { city: { help: '' } } })
    expect(r.ok && r.settings.title).toBe('Hello')
    expect(r.ok && r.settings.fields.city.help).toBe('')
  })
})
