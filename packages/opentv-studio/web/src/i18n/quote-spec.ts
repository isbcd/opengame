import { quoteSpecMessage, readQuoteSpec, type QuoteField } from '../../../../../packages/opentv-shared/quote-spec.ts';
import type { Locale } from './locale.ts';

type Formatter = (message: string) => string;

function translate([on, off, seconds]: [string, string, string], labels: Record<QuoteField, string>, format: (label: string, options: string) => string): Formatter {
  return message => {
    const { field, options } = readQuoteSpec(message);
    const choices = options.map(value => {
      if (field === 'audio') return value === 'true' || value === 'On' ? on : off;
      if (field === 'duration') return value.slice(0, -1) + seconds;
      return value;
    });
    return format(labels[field], choices.join(field === 'audio' ? ' / ' : ', '));
  };
}

export const quoteSpec: Record<Locale, Formatter> = {
  'en-US': message => {
    const { field, options } = readQuoteSpec(message);
    if (field === 'audio') {
      const choices = options.map(value => value === 'true' || value === 'On' ? 'On' : 'Off');
      return quoteSpecMessage(field, choices.length ? [choices.join(' / ')] : []);
    }
    return quoteSpecMessage(field, options);
  },
  'zh-CN': translate(['开', '关', ' 秒'], {
    resolution: '清晰度', profile: '图片比例和清晰度组合', quality: '画质档位', audio: '声音设置', ratio: '画面比例',
    duration: '时长', count: '生成数量', references: '参考素材', settings: '生成规格',
  }, (field, choices) => `当前${field}不可用。${choices ? '可选 ' + choices + '。' : ''}请调整后重新获取报价。`),
  'ja-JP': translate(['オン', 'オフ', '秒'], {
    resolution: '解像度', profile: '画像の比率と解像度の組み合わせ', quality: '画質', audio: '音声設定', ratio: '縦横比',
    duration: '長さ', count: '生成数', references: '参照素材', settings: '生成設定',
  }, (field, choices) => `この${field}は利用できません。${choices ? choices + ' から選択できます。' : ''}設定を変更し、見積もりを再取得してください。`),
  'ko-KR': translate(['켜기', '끄기', '초'], {
    resolution: '해상도', profile: '이미지 비율 및 해상도 조합', quality: '화질', audio: '오디오 설정', ratio: '화면 비율',
    duration: '길이', count: '생성 수량', references: '참조 자료', settings: '생성 설정',
  }, (field, choices) => `현재 ${field} 항목을 사용할 수 없습니다. ${choices ? choices + ' 중에서 선택할 수 있습니다. ' : ''}설정을 변경하고 견적을 다시 받으세요.`),
  'de-DE': translate(['Ein', 'Aus', ' s'], {
    resolution: 'Auflösung', profile: 'Bildformat', quality: 'Qualität', audio: 'Ton', ratio: 'Seitenverhältnis',
    duration: 'Dauer', count: 'Anzahl der Ausgaben', references: 'Referenzmaterial', settings: 'Generierungseinstellungen',
  }, (field, choices) => `${field} nicht verfügbar. ${choices ? 'Zur Auswahl stehen ' + choices + '. ' : ''}Einstellungen ändern und neues Angebot anfordern.`),
  'es-ES': translate(['Activado', 'Desactivado', ' s'], {
    resolution: 'Resolución', profile: 'Formato de imagen', quality: 'Calidad', audio: 'Audio', ratio: 'Relación de aspecto',
    duration: 'Duración', count: 'Cantidad de resultados', references: 'Material de referencia', settings: 'Configuración de generación',
  }, (field, choices) => `${field} no disponible. ${choices ? 'Puedes elegir entre ' + choices + '. ' : ''}Ajusta la configuración y solicita un nuevo presupuesto.`),
  'fr-FR': translate(['Activé', 'Désactivé', ' s'], {
    resolution: 'Résolution', profile: 'Format d’image', quality: 'Qualité', audio: 'Audio', ratio: 'Rapport largeur/hauteur',
    duration: 'Durée', count: 'Nombre de résultats', references: 'Contenu de référence', settings: 'Configuration de génération',
  }, (field, choices) => `${field} indisponible. ${choices ? 'Choisissez parmi ' + choices + '. ' : ''}Modifiez les paramètres et demandez un nouveau devis.`),
  'it-IT': translate(['Attivo', 'Disattivo', ' s'], {
    resolution: 'Risoluzione', profile: 'Formato immagine', quality: 'Qualità', audio: 'Audio', ratio: 'Proporzioni',
    duration: 'Durata', count: 'Numero di risultati', references: 'Materiale di riferimento', settings: 'Configurazione di generazione',
  }, (field, choices) => `Opzione non disponibile per «${field}». ${choices ? 'Puoi scegliere tra ' + choices + '. ' : ''}Modifica le impostazioni e richiedi un nuovo preventivo.`),
  'pt-BR': translate(['Ativado', 'Desativado', ' s'], {
    resolution: 'Resolução', profile: 'Formato da imagem', quality: 'Qualidade', audio: 'Áudio', ratio: 'Proporção',
    duration: 'Duração', count: 'Quantidade de resultados', references: 'Material de referência', settings: 'Configuração de geração',
  }, (field, choices) => `${field} indisponível. ${choices ? 'Escolha entre ' + choices + '. ' : ''}Ajuste as configurações e solicite uma nova cotação.`),
  'ru-RU': translate(['Вкл.', 'Выкл.', ' с'], {
    resolution: 'Разрешение', profile: 'Формат изображения', quality: 'Качество', audio: 'Звук', ratio: 'Соотношение сторон',
    duration: 'Длительность', count: 'Количество результатов', references: 'Исходные материалы', settings: 'Параметры генерации',
  }, (field, choices) => `Недоступное значение параметра «${field}». ${choices ? 'Можно выбрать ' + choices + '. ' : ''}Измените настройки и заново запросите расчёт стоимости.`),
  'tr-TR': translate(['Açık', 'Kapalı', ' sn'], {
    resolution: 'Çözünürlük', profile: 'Görüntü biçimi', quality: 'Kalite', audio: 'Ses', ratio: 'En boy oranı',
    duration: 'Süre', count: 'Çıktı sayısı', references: 'Referans içeriği', settings: 'Üretim ayarları',
  }, (field, choices) => `${field} kullanılamıyor. ${choices ? 'Şu seçenekler mevcut — ' + choices + '. ' : ''}Ayarları değiştirip yeni bir fiyat teklifi alın.`),
};
