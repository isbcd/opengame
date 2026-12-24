import { Button } from 'open-design-ui-studio/button';
import { Dropdown, DropdownTrigger, DropdownContent, DropdownRadioGroup, DropdownRadioItem } from 'open-design-ui-studio/dropdown';
import { RiArrowDownSLine } from 'open-design-ui-studio/icons';

export function AssetChoice({ label, value, options, disabled, onCommit }: {
  label: string;
  value: string;
  options: readonly { value: string; label: string }[];
  disabled?: boolean;
  onCommit: (value: string) => void;
}) {
  return <Dropdown modal={false}>
    <DropdownTrigger disabled={disabled} render={
      <Button variant="secondary" aria-label={label}>
        {options.find(option => option.value === value)?.label}
        <RiArrowDownSLine size={14} />
      </Button>
    } />
    <DropdownContent aria-label={label} align="start">
      <DropdownRadioGroup value={value} onValueChange={next => onCommit(String(next))}>
        {options.map(option => <DropdownRadioItem key={option.value} value={option.value} closeOnClick>{option.label}</DropdownRadioItem>)}
      </DropdownRadioGroup>
    </DropdownContent>
  </Dropdown>;
}
