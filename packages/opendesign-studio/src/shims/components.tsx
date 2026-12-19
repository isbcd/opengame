import {
  forwardRef,
  useEffect,
  type CSSProperties,
  type FormEventHandler,
  type HTMLAttributes,
  type InputHTMLAttributes,
  type ReactNode,
  type SelectHTMLAttributes,
  type TextareaHTMLAttributes,
} from 'react';
import { createPortal } from 'react-dom';

const CONTROL_STYLE: CSSProperties = {
  display: 'block',
  width: '100%',
  boxSizing: 'border-box',
  padding: '8px 10px',
  borderRadius: 10,
  border: '1px solid var(--border, #26282b)',
  background: 'var(--bg-subtle, #18191b)',
  color: 'var(--text, #f5f5f7)',
  fontFamily: 'inherit',
  fontSize: 13,
  lineHeight: 1.45,
};

export const Input = forwardRef<HTMLInputElement, InputHTMLAttributes<HTMLInputElement>>(
  function Input({ className, style, ...props }, ref) {
    return (
      <input
        ref={ref}
        className={className ? `od-cloud-input ${className}` : 'od-cloud-input'}
        style={{ ...CONTROL_STYLE, ...style }}
        {...props}
      />
    );
  },
);

export const Textarea = forwardRef<HTMLTextAreaElement, TextareaHTMLAttributes<HTMLTextAreaElement>>(
  function Textarea({ className, style, ...props }, ref) {
    return (
      <textarea
        ref={ref}
        className={className ? `od-cloud-textarea ${className}` : 'od-cloud-textarea'}
        style={{ ...CONTROL_STYLE, minHeight: 76, resize: 'vertical', ...style }}
        {...props}
      />
    );
  },
);

export const Select = forwardRef<HTMLSelectElement, SelectHTMLAttributes<HTMLSelectElement>>(
  function Select({ className, style, ...props }, ref) {
    return (
      <select
        ref={ref}
        className={className ? `od-cloud-select ${className}` : 'od-cloud-select'}
        style={{ ...CONTROL_STYLE, ...style }}
        {...props}
      />
    );
  },
);

export interface DialogProps {
  as?: 'div' | 'form';
  role?: 'dialog' | 'alertdialog';
  className?: string;
  ariaLabelledBy?: string;
  ariaDescribedBy?: string;
  inertBackground?: boolean;
  closeOnEscape?: boolean;
  onClose?: () => void;
  onSubmit?: FormEventHandler<HTMLFormElement>;
  children?: ReactNode;
}

export function Dialog({
  as = 'div',
  role = 'dialog',
  className,
  ariaLabelledBy,
  ariaDescribedBy,
  closeOnEscape = true,
  onClose,
  onSubmit,
  children,
}: DialogProps) {
  useEffect(() => {
    if (!closeOnEscape || !onClose) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [closeOnEscape, onClose]);

  const panelStyle: CSSProperties = {
    background: '#141516',
    color: '#f5f5f7',
    border: '1px solid #26282b',
    borderRadius: 16,
    boxShadow: '0 24px 64px rgba(0, 0, 0, 0.55)',
    maxWidth: 'calc(100vw - 32px)',
    maxHeight: 'calc(100dvh - 32px)',
    overflow: 'auto',
    padding: 20,
  };

  const content =
    as === 'form' ? (
      <form
        role={role}
        aria-modal="true"
        aria-labelledby={ariaLabelledBy}
        aria-describedby={ariaDescribedBy}
        className={className}
        style={panelStyle}
        onSubmit={onSubmit}
        onClick={event => event.stopPropagation()}
      >
        {children}
      </form>
    ) : (
      <div
        role={role}
        aria-modal="true"
        aria-labelledby={ariaLabelledBy}
        aria-describedby={ariaDescribedBy}
        className={className}
        style={panelStyle}
        onClick={event => event.stopPropagation()}
      >
        {children}
      </div>
    );

  const backdrop = (
    <div
      data-theme="dark"
      className="od-cloud-surface"
      style={{
        position: 'fixed',
        inset: 'var(--om-desktop-safe-top, 0px) 0 0 0',
        zIndex: 1200,
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        padding: 16,
        background: 'rgba(0, 0, 0, 0.64)',
        backdropFilter: 'blur(6px)',
      }}
      onClick={() => onClose?.()}
    >
      {content}
    </div>
  );

  if (typeof document !== 'undefined' && document.body) {
    return createPortal(backdrop, document.body);
  }
  return backdrop;
}

export function DialogTitle({ className, ...props }: HTMLAttributes<HTMLHeadingElement>) {
  return <h2 className={className} {...props} />;
}

export function DialogDescription({ className, ...props }: HTMLAttributes<HTMLParagraphElement>) {
  return <p className={className} {...props} />;
}

export function DialogFooter({ className, ...props }: HTMLAttributes<HTMLDivElement>) {
  return <div className={className} {...props} />;
}
