import { useEffect, useRef, useState } from 'react';
import { useI18n } from '../i18n/I18n';
import { cards, modelIcons, type ShowcaseCard } from './signInShowcaseImages';
import { canLoadShowcase, showcaseTimeout } from './signInShowcaseLoader';

function useMotionAllowed() {
  const [allowed, setAllowed] = useState(false);
  useEffect(() => {
    const motion = window.matchMedia?.('(prefers-reduced-motion: reduce)');
    if (!motion) return;
    const update = () => setAllowed(!motion.matches && !document.hidden && Boolean(canLoadShowcase()));
    update();
    motion.addEventListener('change', update);
    document.addEventListener('visibilitychange', update);
    return () => {
      motion.removeEventListener('change', update);
      document.removeEventListener('visibilitychange', update);
    };
  }, []);
  return allowed;
}

function Artwork({ card, motion }: { card: ShowcaseCard; motion: boolean }) {
  const { t } = useI18n();
  const [remote, setRemote] = useState(() => Boolean(card.poster && canLoadShowcase()));
  const [ready, setReady] = useState(false);
  const poster = useRef<HTMLImageElement>(null);
  useEffect(() => {
    if (!remote || !poster.current) return;
    let disposed = false;
    const fallback = () => { if (!disposed) setRemote(false); };
    const timer = window.setTimeout(fallback, showcaseTimeout);
    void poster.current.decode().then(() => {
      if (!disposed) setReady(true);
    }, fallback).finally(() => clearTimeout(timer));
    return () => { disposed = true; clearTimeout(timer); };
  }, [remote]);

  return <div className="om-auth-tile" data-art={card.slot}>
    {!ready && <img src={card.fallback} alt="" />}
    {remote && <img ref={poster} src={card.poster?.url} alt="" hidden={!ready} decoding="async" />}
    {motion && ready && card.clip && <video src={card.clip.url} autoPlay muted playsInline loop
      onPlaying={event => { event.currentTarget.dataset.playing = 'true'; }}
      onError={event => { delete event.currentTarget.dataset.playing; }} />}
    {card.label && <span>{t(card.label)}</span>}
  </div>;
}

export function SignInShowcase() {
  const motion = useMotionAllowed();
  return <>
    <div aria-hidden="true">
      {cards.map(card => <Artwork key={card.slot} card={card} motion={motion} />)}
    </div>
    <div className="om-auth-lockup">
      <h2><span className="sr-only">OpenDesign</span></h2>
      <div className="om-auth-models" aria-hidden="true">
        <div>{[0, 1].map(copy => modelIcons.map(({ src, tile }) =>
          <img key={copy + src} src={src} data-tile-icon={tile || undefined} alt="" onError={event => { event.currentTarget.hidden = true; }} />))}</div>
      </div>
    </div>
  </>;
}
