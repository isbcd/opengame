import type { ReactNode } from 'react';
import { Button } from 'open-design-ui-studio/button';
import { Dropdown, DropdownTrigger, DropdownContent, DropdownRadioGroup, DropdownRadioItem } from 'open-design-ui-studio/dropdown';
import { RiArrowDownSLine } from 'open-design-ui-studio/icons';

export function AssetChoice({ label, value, options, disabled, popupClassName, onCommit }: {
  label: string;
  value: string;
  options: readonly { value: string; label: string; icon?: ReactNode; description?: string; disabled?: boolean }[];
  disabled?: boolean;
  popupClassName?: string;
  onCommit: (value: string) => void;
}) {
  const selected = options.find(option => option.value === value);
  return <Dropdown modal={false}>
    <DropdownTrigger disabled={disabled} render={
      <Button variant="secondary" aria-label={label}>
        {selected?.icon}{selected?.label}
        <RiArrowDownSLine size={14} />
      </Button>
    } />
    <DropdownContent positionerClassName="z-200" className={popupClassName} aria-label={label} align="start">
      <DropdownRadioGroup value={value} onValueChange={next => onCommit(String(next))}>
        {options.map(option => <DropdownRadioItem key={option.value} value={option.value} disabled={option.disabled} closeOnClick>
          {option.icon}<span>{option.label}{option.description && <small className="block text-[var(--od-muted)]">{option.description}</small>}</span>
        </DropdownRadioItem>)}
      </DropdownRadioGroup>
    </DropdownContent>
  </Dropdown>;
}
