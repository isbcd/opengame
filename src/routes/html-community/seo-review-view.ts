import { html } from 'hono/html';
import type { HtmlCommunityService } from '../../services/html-community/service.ts';

type ReviewPage = Awaited<ReturnType<HtmlCommunityService['listSeoReviews']>>;

const languages = ['en', 'zh', 'ja', 'ko', 'de', 'fr', 'ru', 'es', 'pt', 'it', 'tr'] as const;
type Labels = readonly [string, string, string, string, string, string, string, string, string, string, string];
const labels = {
  heading: ['SEO review', 'SEO 内容复核', 'SEO 審査', 'SEO 검토', 'SEO-Prüfung', 'Révision SEO', 'Проверка SEO', 'Revisión SEO', 'Revisão de SEO', 'Revisione SEO', 'SEO incelemesi'],
  empty: ['No drafts to review', '暂无待复核内容', '審査待ちはありません', '검토할 내용 없음', 'Keine offenen Entwürfe', 'Aucun brouillon à vérifier', 'Нет черновиков', 'No hay borradores', 'Nenhum rascunho', 'Nessuna bozza', 'İncelenecek taslak yok'],
  next: ['Next', '下一页', '次へ', '다음', 'Weiter', 'Suivant', 'Далее', 'Siguiente', 'Próxima', 'Avanti', 'İleri'],
  readOnly: [
    'Read only. Use the authenticated review API to approve or reject drafts.',
    '此页只读。请通过已认证的复核 API 通过或拒绝草稿。',
    '閲覧専用です。承認または却下には認証済みの審査 API を使用してください。',
    '읽기 전용입니다. 승인 또는 거부는 인증된 검토 API를 사용하세요.',
    'Schreibgeschützt. Verwenden Sie zum Genehmigen oder Ablehnen die authentifizierte Prüf-API.',
    'Lecture seule. Utilisez l’API de révision authentifiée pour approuver ou refuser les brouillons.',
    'Только чтение. Для одобрения или отклонения черновиков используйте API проверки с авторизацией.',
    'Solo lectura. Usa la API de revisión autenticada para aprobar o rechazar borradores.',
    'Somente leitura. Use a API de revisão autenticada para aprovar ou rejeitar rascunhos.',
    'Sola lettura. Usa l’API di revisione autenticata per approvare o rifiutare le bozze.',
    'Salt okunur. Taslakları onaylamak veya reddetmek için kimlik doğrulamalı inceleme API’sini kullanın.',
  ],
  title: ['Title', '标题', 'タイトル', '제목', 'Titel', 'Titre', 'Заголовок', 'Título', 'Título', 'Titolo', 'Başlık'],
  description: ['Description', '简介', '説明', '설명', 'Beschreibung', 'Description', 'Описание', 'Descripción', 'Descrição', 'Descrizione', 'Açıklama'],
  overview: ['Overview', '介绍', '概要', '개요', 'Überblick', 'Aperçu', 'Обзор', 'Resumen', 'Visão geral', 'Panoramica', 'Genel bakış'],
  topics: ['Category and tags', '分类与标签', 'カテゴリとタグ', '카테고리 및 태그', 'Kategorie und Tags', 'Catégorie et tags', 'Категория и теги', 'Categoría y etiquetas', 'Categoria e tags', 'Categoria e tag', 'Kategori ve etiketler'],
  faq: ['FAQ', '常见问题', 'よくある質問', '자주 묻는 질문', 'FAQ', 'FAQ', 'Вопросы и ответы', 'Preguntas frecuentes', 'Perguntas frequentes', 'Domande frequenti', 'Sık sorulan sorular'],
  translation: ['Chinese translation', '中文译文', '中国語訳', '중국어 번역', 'Chinesische Übersetzung', 'Traduction chinoise', 'Перевод на китайский', 'Traducción al chino', 'Tradução para chinês', 'Traduzione cinese', 'Çince çeviri'],
  review: ['Review required', '需人工复核', '要確認', '확인 필요', 'Prüfung nötig', 'À vérifier', 'Нужна проверка', 'Requiere revisión', 'Revisão necessária', 'Da verificare', 'İnceleme gerekli'],
  thin: ['Limited content', '内容太少', '内容不足', '내용 부족', 'Zu wenig Inhalt', 'Contenu insuffisant', 'Мало данных', 'Poco contenido', 'Pouco conteúdo', 'Contenuto insufficiente', 'Yetersiz içerik'],
  invalid: ['Incomplete fields', '字段不完整', '項目不足', '불완전한 필드', 'Unvollständige Felder', 'Champs incomplets', 'Неполные поля', 'Campos incompletos', 'Campos incompletos', 'Campi incompleti', 'Eksik alanlar'],
  link: ['Web address', '含网址', 'ウェブアドレス', '웹 주소', 'Webadresse', 'Adresse web', 'Веб-адрес', 'Dirección web', 'Endereço web', 'Indirizzo web', 'Web adresi'],
  contact: ['Contact information', '含联系方式', '連絡先', '연락처', 'Kontaktdaten', 'Coordonnées', 'Контактные данные', 'Datos de contacto', 'Dados de contato', 'Contatti', 'İletişim bilgisi'],
  claim: ['Promotional claim', '夸大承诺', '誇大表現', '과장된 표현', 'Werbeversprechen', 'Promesse excessive', 'Завышенные обещания', 'Promesa exagerada', 'Promessa exagerada', 'Promessa esagerata', 'Abartılı vaat'],
  identity: ['Identity claim', '身份或品牌声明', '身元やブランドの表記', '신원 또는 브랜드 주장', 'Identitätsangabe', 'Identité revendiquée', 'Заявление о статусе', 'Identidad declarada', 'Identidade declarada', 'Identità dichiarata', 'Kimlik iddiası'],
} satisfies Record<string, Labels>;

export function renderSeoReviews(page: ReviewPage, acceptLanguage = '') {
  const requested = acceptLanguage.toLowerCase().split(/[-,;]/)[0];
  const index = Math.max(0, languages.findIndex(language => language === requested));
  const t = (key: keyof typeof labels) => labels[key][index]!;
  const field = (key: keyof typeof labels, value?: string) =>
    value ? html`<dt>${t(key)}</dt><dd>${value}</dd>` : '';
  return html`<!doctype html>
    <html data-motion-ui lang="${languages[index]}">
    <head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
    <meta name="format-detection" content="telephone=no,email=no,address=no,url=no">
    <title>${t('heading')}</title><link rel="stylesheet" href="/design-system/ui.css">
    <style>
      main {max-width: 48rem; margin: auto; padding: var(--motion-space-24); overflow-wrap: anywhere}
      h1 {font-size: var(--motion-text-title)}
      h2 {font-size: var(--motion-text-heading)}
      article {background: var(--motion-inset); padding: var(--motion-space-16); border-radius: var(--motion-radius-xl)}
      article, dt, main > p {margin-top: var(--motion-space-12)}
      dt {color: var(--motion-muted); font-size: var(--motion-text-sm)}
      dd {margin: 0; white-space: pre-wrap}
    </style></head>
    <body><main><h1>${t('heading')}</h1>
    <p>${t('readOnly')}</p>
    ${!page.items.length ? html`<p>${t('empty')}</p>` : ''}
    ${page.items.map(({ title, reasons, draft }) => {
      const zh = draft.suggestedTranslations?.['zh-CN'];
      return html`<article><h2>${title}</h2>
        <p>${reasons.map(reason => t(reason)).join(' · ')}</p>
        <dl>
          ${field('title', draft.seoTitle)}
          ${field('description', draft.seoDescription)}
          ${field('overview', draft.seoOverview)}
          ${field('topics', [draft.suggestedCategory, ...draft.suggestedTags ?? []].filter(Boolean).join(' · '))}
          ${field('faq', draft.faqs?.map(faq => faq.question + '\n' + faq.answer).join('\n\n'))}
          ${field('translation', zh && [zh.title, zh.description].join('\n'))}
        </dl>
      </article>`;
    })}
    ${page.nextOffset === null ? '' : html`<a class="ui-text-link" href="?offset=${page.nextOffset}">${t('next')}</a>`}
    </main></body></html>`;
}
