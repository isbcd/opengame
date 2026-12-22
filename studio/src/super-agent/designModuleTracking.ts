import { sanitizeSnakeEnum } from '../../../tracking/v2/contract';
import { trackV2ElementClicked } from '../motion/trackingV2';
import type { ResolvedV2RouteContext } from '../router/V2RouteContext';

export function trackDesignModuleSwitch(routeCtx: ResolvedV2RouteContext, moduleId: string): void {
  if (routeCtx.suppressed) return;
  trackV2ElementClicked(
    {
      page: routeCtx.page,
      ...(routeCtx.scene ? { scene: routeCtx.scene } : {}),
      area: 'composer',
      element: 'category_select',
      option_value: sanitizeSnakeEnum(moduleId) ?? 'other',
    },
    { studio: routeCtx.studio, workType: routeCtx.workType },
  );
}
