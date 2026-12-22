import type { ComponentType } from 'react';
import { usePrivateViewKey } from './usePrivateViewKey';

export function withPrivateView<Props extends object>(View: ComponentType<Props>) {
  return function PrivateView(props: Props) {
    const key = usePrivateViewKey();
    return key === null ? null : <View key={key} {...props} />;
  };
}
