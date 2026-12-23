import { ApplicationAccountMenu } from './ApplicationChrome';
import { HelpMenu } from './AppsCornerEntries';
import type { CreativePage } from './exploreTracking';
import type { SettingsSection } from './workspacePageRouting';

export function SidebarFooter({
  showFooterAccount,
  showHelp,
  settings,
  navigateAndClose,
  openSettings,
  trackingPage,
  onPointerEnter,
}: {
  showFooterAccount: boolean;
  showHelp: boolean;
  settings: SettingsSection | null;
  navigateAndClose: (action: () => void) => void;
  openSettings: (section: SettingsSection) => void;
  trackingPage: CreativePage;
  onPointerEnter: () => void;
}) {
  if (!showFooterAccount && !showHelp) return null;
  return (
    <div className="om-app-sidebar-foot" onPointerEnter={onPointerEnter}>
      {showFooterAccount && (
        <div className="om-app-sidebar-foot-account">
          <ApplicationAccountMenu
            variant="sidebar"
            settings={settings}
            openSettings={section => navigateAndClose(() => openSettings(section))}
            trackingPage={trackingPage}
          />
        </div>
      )}
      {showHelp && <HelpMenu inDrawer />}
    </div>
  );
}
