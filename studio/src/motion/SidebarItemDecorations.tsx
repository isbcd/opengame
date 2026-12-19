import { NanoBananaMark } from '../../../packages/design-system/react/ExternalProductMarks';
import { RemixIcon } from '../icons/RemixIcons';
import './sidebarModelBadge.css';

export function SidebarHoverIcon({ name, filled = false }: { name: string; filled?: boolean }) {
  return (
    <span className="om-app-sidebar-item-icon om-app-sidebar-hover-icon" data-filled={filled || undefined} aria-hidden="true">
      <RemixIcon name={name} size={16} data-variant="line" />
      <RemixIcon name={name} size={16} weight="fill" data-variant="fill" />
    </span>
  );
}

export function SidebarModelBadge({ kind }: { kind: 'image' | 'video' }) {
  return (
    <span className="om-app-sidebar-model-slot" aria-hidden="true">
      <span className="om-badge om-app-sidebar-model">
        {kind === 'image' ? (
          <><NanoBananaMark monochrome />Nano Banana 3</>
        ) : (
          <><span className="om-app-sidebar-seedance-mark" />Seedance 2.6</>
        )}
      </span>
    </span>
  );
}
