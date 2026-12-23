import type { ComponentType } from 'react';
import { useAccountDeparture } from '../motion/confirmedAccount';

export function withPrivateView<Props extends object>(View: ComponentType<Props>) {
  return function PrivateView(props: Props) {
    const key = useAccountDeparture();
    return key === null ? null : <View key={key} {...props} />;
  };
}
