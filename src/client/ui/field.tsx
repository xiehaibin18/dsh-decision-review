/** @jsxRuntime classic */
import {
  Field as FieldPrimitive,
  FieldDescription as FieldDescriptionPrimitive,
  FieldLabel as FieldLabelPrimitive,
} from '@ui-sdk/react/field'
import * as React from 'react'
import { cn } from './utils.js'

type FieldProps = Omit<React.ComponentProps<typeof FieldPrimitive>, 'className'> & {
  className?: string
}

export function Field({ className, ...props }: FieldProps) {
  return (
    <FieldPrimitive
      {...props}
      data-orientation="vertical"
      className={cn('dr:flex dr:w-full dr:min-w-0 dr:flex-col dr:gap-[4px]', className)}
    />
  )
}

type FieldLabelProps = Omit<React.ComponentProps<typeof FieldLabelPrimitive>, 'className'> & {
  className?: string
}

export function FieldLabel({ className, ...props }: FieldLabelProps) {
  return (
    <FieldLabelPrimitive
      {...props}
      className={cn('dr:flex dr:w-fit dr:items-center dr:[font-weight:500] dr:select-none', className)}
    />
  )
}

type FieldDescriptionProps = Omit<React.ComponentProps<typeof FieldDescriptionPrimitive>, 'className'> & {
  className?: string
}

export function FieldDescription({ className, ...props }: FieldDescriptionProps) {
  return <FieldDescriptionPrimitive {...props} className={cn('decision-review-field-description', className)} />
}
