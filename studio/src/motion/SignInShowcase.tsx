import { useI18n } from '../i18n/I18n';

const columns = [
  ['card-media', 'game-style-voxel', 'strip-image-thumb'],
  ['hadal-play-poster', 'game-setting-cyberpunk', 'game-lanternfall-thumb'],
  ['graphic-1-thumb', 'graphic-2', 'motion-hero-poster'],
];

export function SignInShowcase() {
  const { t, locale } = useI18n();
  return <>
    <div className="om-auth-art" aria-hidden="true">
      {columns.map(column => <div key={column[0]}>
        {column.map(file => <img key={file} src={`/editor-assets/epm-${file}.webp`} alt="" />)}
      </div>)}
    </div>
    <div className="om-auth-caption">
      <h2>{locale === 'en' ? <>Sign in to <strong>build games</strong></> : t('Sign in to build games')}</h2>
      <p>{t('Free starter credits for new accounts')}</p>
    </div>
  </>;
}
