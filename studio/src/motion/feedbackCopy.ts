import type { Locale } from '../i18n/I18n';

export type FeedbackSourceId =
  | 'x'
  | 'wechat_article'
  | 'xiaohongshu'
  | 'bilibili'
  | 'douyin'
  | 'youtube'
  | 'tiktok'
  | 'instagram'
  | 'github'
  | 'ai_assistant'
  | 'search'
  | 'friend'
  | 'other';

export interface FeedbackCopy {
  triggerLabel: string;
  pillLabel: string;
  title: string;
  closeLabel: string;
  messageLabel: string;
  messagePlaceholder: string;
  sourceLabel: string;
  optionalTag: string;
  otherPlaceholder: string;
  contactLabel: string;
  contactPlaceholder: string;
  cancelLabel: string;
  submitLabel: string;
  submittingLabel: string;
  errorFallback: string;
  successTitle: string;
  successBody: string;
  anotherLabel: string;
  doneLabel: string;
  sources: ReadonlyArray<{ id: FeedbackSourceId; label: string }>;
}

function globalSources(friendLabel: string, otherLabel: string): ReadonlyArray<{ id: FeedbackSourceId; label: string }> {
  return [
    { id: 'x', label: 'X / Twitter' },
    { id: 'youtube', label: 'YouTube' },
    { id: 'tiktok', label: 'TikTok' },
    { id: 'instagram', label: 'Instagram' },
    { id: 'github', label: 'GitHub' },
    { id: 'ai_assistant', label: 'Google / AI' },
    { id: 'friend', label: friendLabel },
    { id: 'other', label: otherLabel },
  ];
}

export const FEEDBACK_COPY_BY_LOCALE: Record<Locale, FeedbackCopy> = {
  'zh-CN': {
    triggerLabel: '反馈与建议',
    pillLabel: '反馈',
    title: '反馈与建议',
    closeLabel: '关闭',
    messageLabel: '想和我们说点什么？',
    messagePlaceholder: '遇到什么问题，或者有好点子？都可以直接写下来…',
    sourceLabel: '你是从哪儿发现我们的？',
    optionalTag: '选填',
    otherPlaceholder: '方便告诉我们具体是哪儿吗？',
    contactLabel: '怎么联系到你',
    contactPlaceholder: '微信或邮箱，方便我们回复你',
    cancelLabel: '取消',
    submitLabel: '发送反馈',
    submittingLabel: '发送中…',
    errorFallback: '发送失败了，请稍后再试一次',
    successTitle: '收到啦！',
    successBody: '谢谢你的分享，我们会认真看每一条反馈。',
    anotherLabel: '再说一条',
    doneLabel: '好的',
    sources: [
      { id: 'x', label: 'X / Twitter' },
      { id: 'wechat_article', label: '公众号' },
      { id: 'xiaohongshu', label: '小红书' },
      { id: 'bilibili', label: 'B站' },
      { id: 'douyin', label: '抖音' },
      { id: 'youtube', label: 'YouTube' },
      { id: 'github', label: 'GitHub' },
      { id: 'friend', label: '朋友推荐' },
      { id: 'other', label: '其他' },
    ],
  },
  en: {
    triggerLabel: 'Share feedback',
    pillLabel: 'Feedback',
    title: 'Share feedback',
    closeLabel: 'Close',
    messageLabel: "What's on your mind?",
    messagePlaceholder: 'Run into a snag or have an idea? Tell us anything…',
    sourceLabel: 'How did you find us?',
    optionalTag: 'Optional',
    otherPlaceholder: 'Where did you hear about us?',
    contactLabel: 'How can we reach you?',
    contactPlaceholder: 'Email or Discord so we can reply',
    cancelLabel: 'Cancel',
    submitLabel: 'Send feedback',
    submittingLabel: 'Sending…',
    errorFallback: "Couldn't send right now. Please try again.",
    successTitle: 'Got it, thank you!',
    successBody: 'We read every note and appreciate you taking the time.',
    anotherLabel: 'Send another',
    doneLabel: 'Done',
    sources: globalSources('Friend', 'Other'),
  },
  ja: {
    triggerLabel: 'フィードバックを送る',
    pillLabel: 'ご意見',
    title: 'フィードバック',
    closeLabel: '閉じる',
    messageLabel: 'ご意見・ご要望をお聞かせください',
    messagePlaceholder: '不具合やアイデアなど、何でもお気軽にどうぞ…',
    sourceLabel: 'どこで知りましたか？',
    optionalTag: '任意',
    otherPlaceholder: '差し支えなければ教えてください',
    contactLabel: '連絡先',
    contactPlaceholder: 'メールまたは Discord（返信が必要な場合）',
    cancelLabel: 'キャンセル',
    submitLabel: '送信する',
    submittingLabel: '送信中…',
    errorFallback: '送信できませんでした。もう一度お試しください。',
    successTitle: 'ありがとうございます！',
    successBody: 'いただいたご意見はすべて目を通し、改善に活かします。',
    anotherLabel: 'もう一件送る',
    doneLabel: '完了',
    sources: globalSources('友人の紹介', 'その他'),
  },
  ko: {
    triggerLabel: '피드백 보내기',
    pillLabel: '피드백',
    title: '피드백 보내기',
    closeLabel: '닫기',
    messageLabel: '어떤 이야기를 들려주실래요?',
    messagePlaceholder: '불편한 점이나 좋은 아이디어가 있다면 자유롭게 적어주세요…',
    sourceLabel: '어디서 알게 되셨나요?',
    optionalTag: '선택',
    otherPlaceholder: '구체적인 경로를 알려주세요',
    contactLabel: '연락처',
    contactPlaceholder: '답변받으실 이메일 또는 Discord',
    cancelLabel: '취소',
    submitLabel: '보내기',
    submittingLabel: '전송 중…',
    errorFallback: '전송하지 못했습니다. 잠시 후 다시 시도해 주세요.',
    successTitle: '소중한 의견 감사합니다!',
    successBody: '보내주신 내용은 하나도 빠짐없이 꼼꼼히 확인하겠습니다.',
    anotherLabel: '하나 더 쓰기',
    doneLabel: '완료',
    sources: globalSources('지인 추천', '기타'),
  },
  de: {
    triggerLabel: 'Feedback geben',
    pillLabel: 'Feedback',
    title: 'Feedback geben',
    closeLabel: 'Schließen',
    messageLabel: 'Was liegt dir auf dem Herzen?',
    messagePlaceholder: 'Problem entdeckt oder eine Idee? Schreib es uns einfach…',
    sourceLabel: 'Wie hast du uns gefunden?',
    optionalTag: 'Optional',
    otherPlaceholder: 'Wo hast du von uns gehört?',
    contactLabel: 'Wie erreichen wir dich?',
    contactPlaceholder: 'E-Mail oder Discord für eine Antwort',
    cancelLabel: 'Abbrechen',
    submitLabel: 'Senden',
    submittingLabel: 'Wird gesendet…',
    errorFallback: 'Konnte nicht gesendet werden. Bitte erneut versuchen.',
    successTitle: 'Danke dir!',
    successBody: 'Wir lesen jede Rückmeldung und freuen uns über deine Hilfe.',
    anotherLabel: 'Noch eins senden',
    doneLabel: 'Fertig',
    sources: globalSources('Empfehlung', 'Sonstiges'),
  },
  fr: {
    triggerLabel: 'Donner un avis',
    pillLabel: 'Avis',
    title: 'Partager un avis',
    closeLabel: 'Fermer',
    messageLabel: "Qu'aimeriez-vous nous dire ?",
    messagePlaceholder: 'Un souci ou une idée ? Dites-nous tout simplement…',
    sourceLabel: 'Comment nous avez-vous connus ?',
    optionalTag: 'Facultatif',
    otherPlaceholder: 'Où avez-vous entendu parler de nous ?',
    contactLabel: 'Comment vous répondre ?',
    contactPlaceholder: 'E-mail ou Discord pour le suivi',
    cancelLabel: 'Annuler',
    submitLabel: 'Envoyer',
    submittingLabel: 'Envoi…',
    errorFallback: "Impossible d'envoyer pour le moment. Réessayez.",
    successTitle: 'Merci beaucoup !',
    successBody: 'Nous lisons chaque retour avec attention.',
    anotherLabel: 'Envoyer un autre',
    doneLabel: 'Terminer',
    sources: globalSources('Bouche-à-oreille', 'Autre'),
  },
  ru: {
    triggerLabel: 'Оставить отзыв',
    pillLabel: 'Отзыв',
    title: 'Обратная связь',
    closeLabel: 'Закрыть',
    messageLabel: 'Чем хотите поделиться?',
    messagePlaceholder: 'Нашли ошибку или есть идея? Напишите нам…',
    sourceLabel: 'Откуда вы о нас узнали?',
    optionalTag: 'Необязательно',
    otherPlaceholder: 'Уточните, пожалуйста',
    contactLabel: 'Как с вами связаться?',
    contactPlaceholder: 'Email или Discord для ответа',
    cancelLabel: 'Отмена',
    submitLabel: 'Отправить',
    submittingLabel: 'Отправка…',
    errorFallback: 'Не удалось отправить. Попробуйте ещё раз.',
    successTitle: 'Спасибо!',
    successBody: 'Мы внимательно читаем каждый отзыв.',
    anotherLabel: 'Написать ещё',
    doneLabel: 'Готово',
    sources: globalSources('От друзей', 'Другое'),
  },
  es: {
    triggerLabel: 'Enviar comentarios',
    pillLabel: 'Opinión',
    title: 'Cuéntanos qué piensas',
    closeLabel: 'Cerrar',
    messageLabel: '¿Qué quieres compartir?',
    messagePlaceholder: '¿Algún problema o una idea? Escríbenos lo que quieras…',
    sourceLabel: '¿Cómo nos conociste?',
    optionalTag: 'Opcional',
    otherPlaceholder: '¿Dónde escuchaste de nosotros?',
    contactLabel: '¿Cómo te contactamos?',
    contactPlaceholder: 'Email o Discord para responderte',
    cancelLabel: 'Cancelar',
    submitLabel: 'Enviar',
    submittingLabel: 'Enviando…',
    errorFallback: 'No se pudo enviar ahora. Inténtalo de nuevo.',
    successTitle: '¡Gracias!',
    successBody: 'Leemos cada mensaje y valoramos mucho tu tiempo.',
    anotherLabel: 'Enviar otro',
    doneLabel: 'Listo',
    sources: globalSources('Recomendación', 'Otro'),
  },
  'pt-BR': {
    triggerLabel: 'Enviar feedback',
    pillLabel: 'Feedback',
    title: 'Enviar feedback',
    closeLabel: 'Fechar',
    messageLabel: 'O que você quer contar pra gente?',
    messagePlaceholder: 'Encontrou algum problema ou tem uma ideia? Conte aqui…',
    sourceLabel: 'Como você nos conheceu?',
    optionalTag: 'Opcional',
    otherPlaceholder: 'Onde você ouviu falar da gente?',
    contactLabel: 'Como podemos falar com você?',
    contactPlaceholder: 'E-mail ou Discord para respondermos',
    cancelLabel: 'Cancelar',
    submitLabel: 'Enviar',
    submittingLabel: 'Enviando…',
    errorFallback: 'Não foi possível enviar agora. Tente novamente.',
    successTitle: 'Obrigado!',
    successBody: 'Lemos cada mensagem com carinho para melhorar sempre.',
    anotherLabel: 'Enviar outro',
    doneLabel: 'Concluir',
    sources: globalSources('Indicação', 'Outro'),
  },
  it: {
    triggerLabel: 'Invia feedback',
    pillLabel: 'Feedback',
    title: 'Invia un feedback',
    closeLabel: 'Chiudi',
    messageLabel: 'Cosa vorresti dirci?',
    messagePlaceholder: 'Hai trovato un problema o hai un’idea? Scrivici pure…',
    sourceLabel: 'Come ci hai scoperto?',
    optionalTag: 'Facoltativo',
    otherPlaceholder: 'Dove hai sentito parlare di noi?',
    contactLabel: 'Come possiamo risponderti?',
    contactPlaceholder: 'Email o Discord per ricontattarti',
    cancelLabel: 'Annulla',
    submitLabel: 'Invia',
    submittingLabel: 'Invio…',
    errorFallback: 'Impossibile inviare ora. Riprova.',
    successTitle: 'Grazie mille!',
    successBody: 'Leggiamo ogni messaggio con attenzione.',
    anotherLabel: 'Invia un altro',
    doneLabel: 'Fatto',
    sources: globalSources('Passaparola', 'Altro'),
  },
  tr: {
    triggerLabel: 'Geri bildirim gönder',
    pillLabel: 'Görüş',
    title: 'Geri bildirim',
    closeLabel: 'Kapat',
    messageLabel: 'Bize ne söylemek istersin?',
    messagePlaceholder: 'Bir sorun mu gördün ya da bir fikrin mi var? Yazabilirsin…',
    sourceLabel: 'Bizi nereden duydun?',
    optionalTag: 'İsteğe bağlı',
    otherPlaceholder: 'Nereden gördüğünü kısaca yazabilirsin',
    contactLabel: 'Sana nasıl ulaşalım?',
    contactPlaceholder: 'Dönüş yapabilmemiz için e-posta veya Discord',
    cancelLabel: 'Vazgeç',
    submitLabel: 'Gönder',
    submittingLabel: 'Gönderiliyor…',
    errorFallback: 'Şu an gönderilemedi. Lütfen tekrar dene.',
    successTitle: 'Teşekkürler!',
    successBody: 'Her mesajı tek tek okuyoruz, desteğin için sağ ol.',
    anotherLabel: 'Bir tane daha yaz',
    doneLabel: 'Tamam',
    sources: globalSources('Arkadaş', 'Diğer'),
  },
};

export function getFeedbackCopy(locale: Locale): FeedbackCopy {
  return FEEDBACK_COPY_BY_LOCALE[locale] ?? FEEDBACK_COPY_BY_LOCALE.en;
}
