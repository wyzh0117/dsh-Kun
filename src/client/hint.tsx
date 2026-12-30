import { cloneElement, useCallback, useEffect, useState, type HTMLAttributes, type ReactElement } from 'react'
import { Tooltip } from '@deepseek-ai/dsh-client-ui-primitives/client'

// Native Tooltip owns placement, timing and keyboard modality. Its independent
// hover/focus triggers can outlive a sibling's activation or a scrolled anchor.
let owner: (() => void) | undefined

export function Hint({ label, children, side = 'bottom' }: {
  label: string; children: ReactElement; side?: 'top' | 'bottom'
}) {
  const anchor = children as ReactElement<HTMLAttributes<HTMLElement>>
  const [dismissed, dismiss] = useState(false)
  const release = useCallback(() => {
    if (owner !== release) return
    owner = undefined
    window.removeEventListener('scroll', release, true)
    window.removeEventListener('blur', release)
    dismiss(true)
  }, [])
  useEffect(() => release, [release])
  // One disabled render cancels both a delayed native show and a visible bubble,
  // without remounting the focused button.
  useEffect(() => { if (dismissed) dismiss(false) }, [dismissed])
  const claim = () => {
    if (owner === release) return
    owner?.()
    owner = release
    window.addEventListener('scroll', release, true)
    window.addEventListener('blur', release)
  }
  return <Tooltip label={label} side={side} delayMs={400} portal disabled={dismissed}>
    {cloneElement(anchor, {
      onPointerEnter(event) {
        if (event.pointerType !== 'touch') claim()
        anchor.props.onPointerEnter?.(event)
      },
      onPointerLeave(event) { release(); anchor.props.onPointerLeave?.(event) },
      onFocus(event) { claim(); anchor.props.onFocus?.(event) },
      onBlur(event) { release(); anchor.props.onBlur?.(event) },
      onClick(event) { release(); anchor.props.onClick?.(event) },
    })}
  </Tooltip>
}
