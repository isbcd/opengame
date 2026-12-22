import { assetPath } from '../../../shared/public-base';

export function ShortDramaPreview({ title }: { title: string }) {
  return (
    <iframe
      className="om-short-drama-preview"
      title={title}
      sandbox="allow-scripts"
      allow="autoplay"
      src={assetPath('/short-drama-preview/index.html')}
    />
  );
}
