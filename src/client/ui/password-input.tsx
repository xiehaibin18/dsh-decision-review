/** @jsxRuntime classic */
import {
  PasswordInput as PasswordInputPrimitive,
  PasswordInputControl,
  PasswordInputToggle,
} from '@ui-sdk/react/password-input'
import * as React from 'react'
import { cn } from './utils.js'

interface PasswordInputProps {
  id?: string
  value: string
  placeholder?: string
  disabled?: boolean
  autoComplete?: string
  'aria-describedby'?: string
  className?: string
  showLabel: string
  hideLabel: string
  onValueChange: (value: string) => void
}

export function PasswordInput({
  id,
  value,
  placeholder,
  disabled,
  autoComplete = 'new-password',
  'aria-describedby': describedBy,
  className,
  showLabel,
  hideLabel,
  onValueChange,
}: PasswordInputProps) {
  const [visible, setVisible] = React.useState(false)

  return (
    <PasswordInputPrimitive
      value={value}
      disabled={disabled}
      autoComplete={autoComplete}
      visible={disabled ? false : visible}
      onVisibleChange={(next) => {
        if (!disabled) setVisible(next)
      }}
      onValueChange={(next) => onValueChange(next)}
      className={cn(
        'decision-review-password-input dr:relative dr:flex dr:w-full dr:min-w-0 dr:items-center',
        className,
      )}
    >
      <PasswordInputControl
        id={id}
        placeholder={placeholder}
        aria-describedby={describedBy}
        className="decision-review-control decision-review-input decision-review-password-control dr:block dr:min-h-[32px] dr:w-full dr:min-w-0 dr:rounded-[var(--decision-review-radius)] dr:py-[6px] dr:ps-[10px] dr:pe-[34px] dr:disabled:cursor-not-allowed dr:disabled:opacity-55"
      />
      <PasswordInputToggle
        aria-label={visible && !disabled ? hideLabel : showLabel}
        className="decision-review-password-toggle dr:inline-flex dr:items-center dr:justify-center dr:rounded-[5px] dr:enabled:cursor-pointer dr:disabled:cursor-not-allowed dr:disabled:opacity-40"
      >
        {(state) => (state.visible ? <EyeOffIcon /> : <EyeIcon />)}
      </PasswordInputToggle>
    </PasswordInputPrimitive>
  )
}

function EyeIcon() {
  return (
    <svg
      aria-hidden="true"
      width="14"
      height="14"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="M2.062 12.348a1 1 0 0 1 0-.696 10.75 10.75 0 0 1 19.876 0 1 1 0 0 1 0 .696 10.75 10.75 0 0 1-19.876 0" />
      <circle cx="12" cy="12" r="3" />
    </svg>
  )
}

function EyeOffIcon() {
  return (
    <svg
      aria-hidden="true"
      width="14"
      height="14"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="M10.733 5.076a10.744 10.744 0 0 1 11.205 6.575 1 1 0 0 1 0 .696 10.747 10.747 0 0 1-1.444 2.49" />
      <path d="M14.084 14.158a3 3 0 0 1-4.242-4.242" />
      <path d="M17.479 17.499a10.75 10.75 0 0 1-15.417-5.151 1 1 0 0 1 0-.696 10.75 10.75 0 0 1 4.446-5.143" />
      <path d="m2 2 20 20" />
    </svg>
  )
}
