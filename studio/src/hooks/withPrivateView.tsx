import { useSyncExternalStore, type ComponentType } from 'react';
import { readPrivateView, subscribePrivateView } from '../motion/privateSession';

export function withPrivateView<Props extends object>(View: ComponentType<Props>) {
  return function PrivateView(props: Props) {
    const { revision, guest } = useSyncExternalStore(subscribePrivateView, readPrivateView);
    return guest ? null : <View key={revision} {...props} />;
  };
}
