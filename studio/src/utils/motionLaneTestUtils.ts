import { onTestFinished } from 'vitest';

export function installMotionLane() {
  const meta = document.createElement('meta');
  meta.dataset.motionLane = 'game-ogsd.example.test';
  document.head.prepend(meta);
  onTestFinished(() => meta.remove());
}
