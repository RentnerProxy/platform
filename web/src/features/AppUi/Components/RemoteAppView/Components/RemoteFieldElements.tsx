import { uiKitCatalog, uiKitLimits } from '@rentnerproxy/app-contracts'
import { EmailInput, NumberInput, Textarea, TextInput } from '@rentnerkev/inputs'
import { CustomSelect } from '@rentnerkev/select/select'
import { CustomTooltip } from '@rentnerkev/tooltips/tooltip'
import { CircleHelp } from 'lucide-react'
import { useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react'

import type { RemoteFieldRule, RemoteFormValue } from '@/lib/AppUi/remote-forms.ts'
import OptionToggle from '@/shared/Forms/OptionToggle.tsx'
import useTranslationStore from '@/shared/Language/Hooks/useTranslationStore.ts'
import { appUiTones } from '../../../appUiPresentation.ts'
import { useRemoteFieldBinding } from '../Hooks/useRemoteForm.ts'
import useRemoteProperties from '../Hooks/useRemoteProperties.ts'
import type { RemoteElementProps } from '../Types/remote-app-view.types.ts'
import RemoteUiIcon from './RemoteUiIcon.tsx'

const toggleRule: RemoteFieldRule = { kind: 'toggle' }
const unitParts: Record<'ms' | 's' | 'percent', string> = {
    ms: 'millisecond',
    s: 'second',
    percent: 'percent',
}

function readText(value: RemoteFormValue | undefined) {
    return typeof value === 'string' ? value : undefined
}
function readNumber(value: RemoteFormValue | undefined) {
    return typeof value === 'number' || value === null ? value : undefined
}
function readChoice(value: RemoteFormValue | undefined) {
    return typeof value === 'string' || value === null ? value : undefined
}
function readFlag(value: RemoteFormValue | undefined) {
    return typeof value === 'boolean' ? value : undefined
}
function formatNumber(value: number | null) {
    return value === null ? '' : String(value)
}
function submitOnEnter(event: KeyboardEvent<HTMLInputElement>, submit: () => void) {
    if (event.key !== 'Enter' || event.nativeEvent.isComposing) return
    event.preventDefault()
    submit()
}

/** A field label with the app's help text in a tooltip, as the platform's own fields show it. */
function RemoteFieldLabel({
    label,
    help,
}: {
    readonly label: string
    readonly help?: string | undefined
}) {
    if (!help) return label
    return (
        <span className="inline-flex items-center gap-1.5">
            {label}
            <CustomTooltip collisionPadding={10} content={help}>
                <button
                    type="button"
                    aria-label={help}
                    className="inline-flex cursor-help rounded-full text-muted focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent-ring"
                >
                    <CircleHelp aria-hidden="true" className="size-3.5" />
                </button>
            </CustomTooltip>
        </span>
    )
}

export function RemoteTextField({ entry, emit }: RemoteElementProps) {
    const props = useRemoteProperties(uiKitCatalog['ui-text-field'].properties, entry)
    const { locale } = useTranslationStore()
    const { kind, required, minLength, maxLength } = props
    const rule = useMemo<RemoteFieldRule>(
        () => ({
            kind: 'text',
            required: required === true,
            minLength,
            maxLength,
            format: kind === 'email' ? 'email' : kind === 'url' ? 'url' : undefined,
        }),
        [kind, maxLength, minLength, required],
    )
    const field = useRemoteFieldBinding({
        entry,
        name: props.name,
        own: props.value,
        empty: '',
        readOnly: props.readonly === true,
        disabled: props.disabled === true,
        read: readText,
        rule,
    })
    const common = {
        id: field.id,
        name: props.name,
        label: <RemoteFieldLabel label={props.label} help={props.help} />,
        description: props.description,
        error: props.error ?? null,
        value: field.value,
        required: required === true,
        readOnly: field.readOnly,
        disabled: field.disabled,
        placeholder: props.placeholder,
        minLength,
        maxLength: maxLength ?? uiKitLimits.textLength,
        locale,
        onValueChange: (value: string) => {
            field.setValue(value)
            emit('change', { value })
        },
        onBlur: () => emit('blur', { value: field.value }),
    }
    if (kind === 'multiline') return <Textarea {...common} />
    const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => submitOnEnter(event, field.submit)
    if (kind === 'email')
        return <EmailInput {...common} type="email" inputMode="email" onKeyDown={onKeyDown} />
    return (
        <TextInput
            {...common}
            inputMode={kind === 'url' ? 'url' : undefined}
            onKeyDown={onKeyDown}
        />
    )
}

export function RemoteNumberField({ entry, emit }: RemoteElementProps) {
    const props = useRemoteProperties(uiKitCatalog['ui-number-field'].properties, entry)
    const { locale } = useTranslationStore()
    const { required, min, max, step, unit } = props
    const input = useRef<HTMLInputElement>(null)
    const [text, setText] = useState<{ value: string; unreadable: boolean }>()
    const unreadable = text?.unreadable ?? false
    const rule = useMemo<RemoteFieldRule>(
        () => ({ kind: 'number', required: required === true, min, max, step, unreadable }),
        [max, min, required, step, unreadable],
    )
    const field = useRemoteFieldBinding<number | null>({
        entry,
        name: props.name,
        own: props.value,
        empty: null,
        readOnly: props.readonly === true,
        disabled: props.disabled === true,
        read: readNumber,
        rule,
    })
    const { value: fieldValue, resetCount } = field
    const [shown, setShown] = useState({ value: fieldValue, resetCount })
    const reset = shown.resetCount !== resetCount
    if (reset || !Object.is(shown.value, fieldValue)) {
        setShown({ value: fieldValue, resetCount })
        if (reset || unreadable || Number(text?.value || 'NaN') !== fieldValue) setText(undefined)
    }
    useLayoutEffect(() => {
        // A browser can keep incomplete text on screen even when the controlled value is empty.
        if (resetCount === undefined) return
        const element = input.current
        if (element?.validity.badInput) element.value = ''
    }, [resetCount])
    const unitLabel = useMemo(() => {
        if (unit === undefined || unit === 'count') return undefined
        return new Intl.NumberFormat(locale, {
            style: 'unit',
            unit: unitParts[unit],
            unitDisplay: 'short',
        })
            .formatToParts(1)
            .find((part) => part.type === 'unit')?.value
    }, [locale, unit])

    return (
        <NumberInput
            ref={input}
            id={field.id}
            name={props.name}
            label={
                <RemoteFieldLabel
                    label={unitLabel ? `${props.label} (${unitLabel})` : props.label}
                    help={props.help}
                />
            }
            description={props.description}
            error={props.error ?? null}
            value={text?.value ?? formatNumber(fieldValue)}
            required={required === true}
            readOnly={field.readOnly}
            disabled={field.disabled}
            {...(min === undefined ? {} : { minValue: min })}
            {...(max === undefined ? {} : { maxValue: max })}
            step={step}
            locale={locale}
            validationMode="external"
            aria-invalid={unreadable ? true : undefined}
            // React's change event can miss input when the native value is still empty.
            onChange={() => {}}
            onInput={({ currentTarget: { validity, value } }) => {
                if (field.readOnly || field.disabled) return
                const parsed = value.trim() === '' ? null : Number(value)
                const incomplete =
                    validity.badInput || (parsed !== null && !Number.isFinite(parsed))
                setText({ value, unreadable: incomplete })
                if (incomplete) return
                field.setValue(parsed)
                emit('change', { value: parsed })
            }}
            onBlur={() => emit('blur', { value: field.value })}
            onKeyDown={(event) => submitOnEnter(event, field.submit)}
        />
    )
}

export function RemoteToggle({ entry, emit }: RemoteElementProps) {
    const props = useRemoteProperties(uiKitCatalog['ui-toggle'].properties, entry)
    const field = useRemoteFieldBinding({
        entry,
        name: props.name,
        own: props.checked,
        empty: false,
        readOnly: false,
        disabled: props.disabled === true,
        read: readFlag,
        rule: toggleRule,
    })
    return (
        <div className="grid gap-1.5">
            <OptionToggle
                name={props.name}
                label={props.label}
                checked={field.value}
                disabled={field.disabled || field.readOnly}
                onChange={(event) => {
                    field.setValue(event.target.checked)
                    emit('change', { value: event.target.checked })
                }}
            />
            {props.description ? (
                <p className="m-0 text-xs leading-relaxed text-muted">{props.description}</p>
            ) : null}
        </div>
    )
}

export function RemoteSelect({ entry, emit }: RemoteElementProps) {
    const props = useRemoteProperties(uiKitCatalog['ui-select'].properties, entry)
    const { required, options } = props
    const choices = useMemo(
        () =>
            options.map((option) => ({
                value: option.value,
                label: option.label,
                ...(option.description ? { subOption: option.description } : {}),
                ...(option.disabled ? { disabled: true } : {}),
            })),
        [options],
    )
    const rule = useMemo<RemoteFieldRule>(
        () => ({
            kind: 'select',
            required: required === true,
            options: options.map((option) => option.value),
        }),
        [options, required],
    )
    const field = useRemoteFieldBinding<string | null>({
        entry,
        name: props.name,
        own: props.value,
        empty: null,
        readOnly: props.readonly === true,
        disabled: props.disabled === true,
        read: readChoice,
        rule,
    })
    const badges = useMemo(
        () =>
            new Map(
                options.flatMap((option) => (option.badge ? [[option.value, option.badge]] : [])),
            ),
        [options],
    )
    const change = (value: string | null) => {
        field.setValue(value)
        emit('change', { value })
    }
    const common = {
        id: field.id,
        name: props.name,
        label: <RemoteFieldLabel label={props.label} help={props.help} />,
        description: props.description,
        error: props.error ?? null,
        options: choices,
        value: field.value,
        required: required === true,
        readOnly: field.readOnly,
        disabled: field.disabled,
        searchable: props.searchable === true,
        ...(props.placeholder ? { placeholder: props.placeholder } : {}),
        ...(badges.size > 0
            ? {
                  renderOption: (option: { value: string; label: string }) => {
                      const badge = badges.get(option.value)
                      if (!badge) return option.label
                      const tone = appUiTones[badge.tone]
                      return (
                          <span className="inline-flex items-center gap-2">
                              <span
                                  className={`inline-flex size-5 shrink-0 items-center justify-center rounded-full border ${tone.className}`}
                              >
                                  {badge.icon ? (
                                      <RemoteUiIcon icon={badge.icon} className="size-3" />
                                  ) : (
                                      <tone.Icon aria-hidden="true" className="size-3" />
                                  )}
                              </span>
                              {option.label}
                          </span>
                      )
                  },
              }
            : {}),
    }
    if (props.clearable) return <CustomSelect {...common} clearable onValueChange={change} />
    return <CustomSelect {...common} onValueChange={(value: string) => change(value)} />
}
