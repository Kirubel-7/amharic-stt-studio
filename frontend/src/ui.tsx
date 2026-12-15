import { useEffect, useRef } from 'react'
import type { ButtonHTMLAttributes, InputHTMLAttributes, ReactNode } from 'react'
import { X } from 'lucide-react'

export function Button({
  primary = false, className = '', type = 'button', ...props
}: ButtonHTMLAttributes<HTMLButtonElement> & { primary?: boolean }) {
  return <button type={type} className={`button ${primary ? 'button-primary' : ''} ${className}`} {...props} />
}

export function Input({ className = '', ...props }: InputHTMLAttributes<HTMLInputElement>) {
  return <input className={`control ${className}`} {...props} />
}

export function Badge({
  tone = 'neutral', children,
}: { tone?: 'neutral' | 'success' | 'warning'; children: ReactNode }) {
  return <span className={`badge badge-${tone}`}>{children}</span>
}

export function Progress({ value, label }: { value?: number; label: string }) {
  return <progress className="progress" value={value} max={100} aria-label={label} />
}

export function EmptyState({
  icon, title, description, children,
}: { icon: ReactNode; title: string; description: string; children?: ReactNode }) {
  return (
    <div className="empty-state">
      <span className="empty-icon">{icon}</span>
      <h2>{title}</h2>
      <p>{description}</p>
      {children}
    </div>
  )
}

export function Dialog({
  title, onClose, children,
}: { title: string; onClose: () => void; children: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    const dialog = ref.current
    dialog?.showModal()
    return () => dialog?.close()
  }, [])
  return (
    <dialog ref={ref} aria-labelledby="dialog-title" onCancel={(event) => {
      event.preventDefault()
      onClose()
    }}>
      <div className="flex items-center justify-between gap-4">
        <h2 id="dialog-title">{title}</h2>
        <Button aria-label="Close dialog" className="icon-button" onClick={onClose}><X size={16} /></Button>
      </div>
      {children}
    </dialog>
  )
}
