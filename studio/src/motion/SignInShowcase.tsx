import type { RefObject } from 'react';
import { useI18n } from '../i18n/I18n';
import { PromoClip, usePromoPlayback } from './EntitlementPromoMedia';
import { MODEL_LOGO_ASSETS } from './exploreModelLogos';
import mark from '../../../packages/design-system/brand/loading-mark.svg';

const tiles = [
  ['remix-linear-loops.mp4', 'Viral remix'],
  ['graphic-1-thumb.webp', 'Product poster'],
  ['game-setting-cyberpunk.webp', 'Game worlds'],
  ['game-style-voxel.webp', 'Games'],
  ['animated-ui-kit-poster.webp', 'UI kits'],
  ['top1-figma.mp4', 'Prototypes'],
  ['motion-hero.mp4', 'Promo film'],
  ['gradients-haze-poster.webp', ''],
] as const;

export function SignInShowcase({ dialog }: { dialog: RefObject<HTMLDialogElement | null> }) {
  const { t } = useI18n();
  const playback = usePromoPlayback(dialog, true);
  return <>
    {tiles.map(([file, label]) => {
      const src = '/editor-assets/epm-' + file;
      return <div key={file} className="om-auth-tile" aria-hidden="true">
        {file.endsWith('.mp4')
          ? <PromoClip slot={file} src={src} playable={playback.has(file)} staggerRank={playback.get(file)} />
          : <img src={src} alt="" />}
        {label ? <span>{t(label)}</span> : <img className="om-auth-mark" src={mark} alt="" />}
      </div>;
    })}
    <h2><img src={mark} alt="" />OpenDesign</h2>
    <div className="om-auth-models">
      <div>{[...MODEL_LOGO_ASSETS, ...MODEL_LOGO_ASSETS].map(({ src, label }, index) =>
        <img src={src} key={index} alt={index < MODEL_LOGO_ASSETS.length ? label : ''} />)}</div>
    </div>
  </>;
}
