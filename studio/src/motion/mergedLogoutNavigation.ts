import { readPublicBase } from '../../../shared/public-base';
import { readWorkspacePage } from './workspacePageRouting';
import { studioPathname } from '../utils/publicBase';
import { isEditorSpaPath } from '../../../shared/spa-routes';
import { requestedProject } from './workspaceRouting';
import { isDesktopApp } from '../utils/platformHost';
import { redirectAfterLogout } from '../utils/motionLane';
import { getPrivateSwrIdentity } from './swrCache';

export function leavePrivatePageAfterMergedLogout(readChange: () => number) {
  if (isDesktopApp() || !readPublicBase()) return;
  const change = readChange();
  queueMicrotask(() => {
    if (change !== readChange() || getPrivateSwrIdentity() !== null) return;
    const { search, hash, pathname } = window.location;
    const page = readWorkspacePage(search, hash, pathname);
    const path = studioPathname(pathname);
    // Public destinations can retain the last editor's project hash.
    const privateEditor = isEditorSpaPath(path, search, hash)
      && (!page.templates || requestedProject(search, hash, pathname) !== null || new URLSearchParams(search).get('session'));
    const privateKit = page.brandKit && page.brandKit !== 'official' && page.brandKit !== 'new';
    // Public galleries and guest composers can hold unsent work. Only leave account-owned destinations.
    if (page.designScene === 'projects' || page.designProject || page.assets || page.scenarioRun
      || page.superAgentChat || privateEditor || privateKit) {
      redirectAfterLogout();
    }
  });
}
