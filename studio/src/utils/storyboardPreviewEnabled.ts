// Only a configured test service emits the preview marker. A query string cannot enable it.
export const socialTestLane = typeof document !== 'undefined' && Boolean(
  document.head.querySelector('meta[name="openmotion-runtime"][content="cloud-diskless"][data-social-preview="1"]'),
);

export const storyboardPreviewEnabled = import.meta.env.DEV || socialTestLane;

export function socialGalleryEnabled() {
  return socialTestLane || (import.meta.env.DEV && String(import.meta.env.VITE_SOCIAL_PREVIEW) === 'true');
}
