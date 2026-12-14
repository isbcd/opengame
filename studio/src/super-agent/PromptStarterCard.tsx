import { Button } from 'open-design-ui/button';
import type { ReactNode } from 'react';

export function PromptStarterCard({
  label, coverUrl, hint, active, pressed, onClick, children,
}: {
  label: string;
  coverUrl: string;
  hint: string;
  active: boolean;
  pressed?: boolean;
  onClick: () => void;
  children?: ReactNode;
}) {
  return (
    <Button
      type="button"
      variant="plain"
      className="om-sa-prompt-starter-card"
      title={hint}
      aria-pressed={pressed}
      data-active={active ? 'true' : undefined}
      onClick={onClick}
    >
      <img className="om-sa-prompt-starter-thumb" src={coverUrl} alt="" width={28} height={28} decoding="async" />
      <span className="om-sa-prompt-starter-title">{label}</span>
      {children}
    </Button>
  );
}
