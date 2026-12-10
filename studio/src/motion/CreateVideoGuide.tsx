import { Button } from 'open-design-ui/button';
import { useId, type ReactNode } from 'react';
import { useI18n } from '../i18n/I18n';
import { Clock, RemixIcon } from '../icons/RemixIcons';
import { GuideVideo } from './GuideVideo';
import references from './scene-art/create-video-references.webp';
import poster from './scene-art/create-video-poster.webp';
import clip from './scene-art/video-vfx-bullet.mp4?url';
import styles from './CreateVideoGuide.module.css';

function GuideStep({ number, title, description, children }: {
  number: string; title: string; description: string; children: ReactNode;
}) {
  return <li className={styles.card}>
    <div className={styles.caption}>
      <h3><span className={styles.number} aria-hidden="true">{number}</span>{title}</h3>
      <p>{description}</p>
    </div>
    <div className={styles.visual}>{children}</div>
  </li>;
}

export function CreateVideoGuide({ active, onPrompt }: {
  active: boolean; onPrompt: (prompt: string) => void;
}) {
  const { t } = useI18n();
  const headingId = useId();
  const reference = t('@Reference image');
  const prompt = t('The camera orbits {reference} as raindrops hang over the city at night.', { reference });
  const [before, after] = prompt.split(reference);

  return <section className={styles.guide} aria-labelledby={headingId}>
    <h2 id={headingId}>{t('Shoot an AI blockbuster in 3 steps')}</h2>
    <p className={styles.subtitle}>{t('Turn reference materials into moving images and bring your ideas to life.')}</p>
    <ol className={styles.steps}>
      <GuideStep number="01" title={t('Add references')} description={t('Add character and scene references to set the style of your video.')}>
        <div className={styles.references}>
          <img src={references} alt="" width="465" height="382" />
          <span className={styles.sceneLabel}>{t('Scene reference')}</span>
          <span className={styles.characterLabel}>{t('Character reference')}</span>
        </div>
      </GuideStep>
      <GuideStep number="02" title={t('Enter a prompt')} description={t('Describe the camera movement and action, then set the duration, aspect ratio and resolution.')}>
        <div className={styles.demo}>
          <p className={styles.prompt}>{before}<strong>{reference}</strong>{after}</p>
          <div className={styles.settings}>
            <span><Clock /><b>5s</b></span>
            <span><i aria-hidden="true" /><b>16:9</b></span>
            <span className={styles.resolution}><i aria-hidden="true">HD</i><b>1080p</b>
              <svg className={styles.cursor} viewBox="0 0 26 30" aria-hidden="true" focusable="false">
                <path strokeWidth="1.6" strokeLinejoin="round" d="M9 16V4a2 2 0 0 1 4 0v8-2a2 2 0 0 1 4 0v3-1.5a2 2 0 0 1 4 0V15v-1.5a1.8 1.8 0 0 1 3.6 0V20c0 2.6-1.5 4.8-2.2 7.4H10c-.6-2-1.6-3.5-3.1-5.3l-4.6-5.5a2 2 0 0 1 2.9-2.8L9 17.5Z" />
              </svg>
            </span>
          </div>
        </div>
      </GuideStep>
      <GuideStep number="03" title={t('Generate & export')} description={t('Preview your video, download it or keep refining it.')}>
        <GuideVideo className={styles.player} clip={clip} poster={poster} active={active} label={t('Video preview')} />
      </GuideStep>
    </ol>
    <Button variant="plain" className={styles.remix} onClick={() => onPrompt(prompt)}>
      <img src={references} width="54" height="38" alt="" />
      {t('Recreate this shot')}<RemixIcon name="arrow-right-line" />
    </Button>
  </section>;
}
