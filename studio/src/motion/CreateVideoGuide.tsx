import { Button } from 'open-design-ui/button';
import { useEffect, useRef, type ReactNode } from 'react';
import { useI18n } from '../i18n/I18n';
import { Clock, RemixIcon } from '../icons/RemixIcons';
import references from './scene-art/create-video-references.webp';
import poster from './scene-art/create-video-poster.webp';
import clip from './scene-art/video-vfx-bullet.mp4?url';
import styles from './CreateVideoGuide.module.css';

function GuideStep({ number, title, description, children }: {
  number: string; title: string; description: string; children: ReactNode;
}) {
  return <li className={styles.card}>
    <div className={styles.visual}>{children}</div>
    <div className={styles.caption}>
      <h3><span className={styles.number} aria-hidden="true">{number}</span>{title}</h3>
      <p>{description}</p>
    </div>
  </li>;
}

export function CreateVideoGuide({ active, onPrompt }: {
  active: boolean; onPrompt: (prompt: string) => void;
}) {
  const { t } = useI18n();
  const player = useRef<HTMLVideoElement>(null);
  const reference = t('@Reference image');
  const prompt = t('The camera orbits {reference} as raindrops hang over the city at night.', { reference });
  const [before, after] = prompt.split(reference);
  useEffect(() => {
    if (!active) player.current?.pause();
  }, [active]);

  return <section className={styles.guide} aria-label={t('Create AI video in 3 steps')}>
    <h2>{t('Create AI video in 3 steps')}</h2>
    <ol className={styles.steps}>
      <GuideStep number="01" title={t('Add references')} description={t('Add character and scene references to set the style of your video.')}>
        <img className={styles.references} src={references} alt="" width="465" height="382" />
      </GuideStep>
      <GuideStep number="02" title={t('Enter a prompt')} description={t('Describe the camera movement and action, then set the duration, aspect ratio and resolution.')}>
        <div className={styles.demo}>
          <p className={styles.prompt}>{before}<strong>{reference}</strong>{after}</p>
          <div className={styles.settings}>
            <span><Clock /><b>5s</b></span>
            <span><i aria-hidden="true" /><b>16:9</b></span>
            <span className={styles.resolution}><i aria-hidden="true">HD</i><b>1080p</b>
              <RemixIcon className={styles.cursor} name="cursor-fill" />
            </span>
          </div>
        </div>
      </GuideStep>
      <GuideStep number="03" title={t('Generate & export')} description={t('Preview your video, download it or keep refining it.')}>
        <video ref={player} className={styles.player} src={clip} poster={poster} controls playsInline preload="metadata" aria-label={t('Video preview')} />
      </GuideStep>
    </ol>
    <Button variant="plain" className={styles.remix} onClick={() => onPrompt(prompt)}>
      <img src={references} width="54" height="38" alt="" />
      {t('Recreate this shot')}<RemixIcon name="arrow-right-line" />
    </Button>
  </section>;
}
