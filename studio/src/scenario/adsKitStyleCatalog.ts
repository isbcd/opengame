import type { ScenarioId } from '../../../shared/scenarios';
import type { CuratedAdTemplate } from './curatedAdTemplates';
import type { MarketingStageId } from './sTierAdTemplates';

export type KitSceneTabId = 'all' | 'launch' | 'storefront' | 'social' | 'promo';

export type KitIndustryCategoryId =
  | 'all'
  | 'beauty'
  | 'tech'
  | 'wellness'
  | 'food'
  | 'fashion';

export type FlagshipCompleteKit = {
  id: string;
  scene: Exclude<KitSceneTabId, 'all'>;
  industry: Exclude<KitIndustryCategoryId, 'all'>;
  scenarioId: ScenarioId;
  pieceCount: number;
  titleZh: string;
  titleEn: string;
  titleKo: string;
  deliverablesZh: string;
  deliverablesEn: string;
  deliverablesKo: string;
  tallImg: string;
  wideImg: string;
  squareImg: string;
  keywords: string;
};

export const FLAGSHIP_COMPLETE_KITS: readonly FlagshipCompleteKit[] = [
  {
    id: 'flagship-white-musk',
    scene: 'storefront',
    industry: 'beauty',
    scenarioId: 'black-friday',
    pieceCount: 6,
    titleZh: 'White Musk · 清爽水光电商套系',
    titleEn: 'White Musk · Fresh Storefront Kit',
    titleKo: '화이트 머스크 · 스토어 6종 키트',
    deliverablesZh: '9:16 短片 · 16:9 商详页 · 4:5 社媒 · 1:1 主图',
    deliverablesEn: '9:16 Reel · 16:9 Page · 4:5 Social · 1:1 Shelf',
    deliverablesKo: '9:16 릴스 · 16:9 상세페이지 · 4:5 소셜 · 1:1 썸네일',
    tallImg: 'https://r.open-design.ai/files/a156f98b230c287bedd60167f6c55063264c6270f10f56ecc2044935ee320cfa',
    wideImg: 'https://r.open-design.ai/files/d0be03e739c9b96a5e797a63f5ea871820c73a71530b981e3799342303c9a146',
    squareImg: 'https://r.open-design.ai/files/cd05f454b41c8d179ea76477044624d08d82fafd40cd5dc11a2ee2570d12f5c2',
    keywords: 'white musk lotion body beauty skincare naver storefront 白麝香 护肤 润肤露 电商',
  },
  {
    id: 'flagship-seed-ds01',
    scene: 'launch',
    industry: 'wellness',
    scenarioId: 'design-full-chain',
    pieceCount: 6,
    titleZh: 'Seed DS-01® · 临床深绿极简套系',
    titleEn: 'Seed DS-01® · Clinical Editorial Kit',
    titleKo: 'Seed DS-01® · 클리니컬 미니멀 키트',
    deliverablesZh: '9:16 短片 · 16:9 独立站 · 4:5 社媒 · 1:1 卖点卡',
    deliverablesEn: '9:16 Film · 16:9 Page · 4:5 Feed · 1:1 Spec',
    deliverablesKo: '9:16 필름 · 16:9 페이지 · 4:5 피드 · 1:1 스펙',
    tallImg: 'https://r.open-design.ai/files/ff3a4b55c4b2fc11a610aa963f3211fe11d7a69098ff30de0ec9db8976e0e182',
    wideImg: 'https://r.open-design.ai/files/1ee8fb52a909e0a2d981d75cee75acf5e5bdc31f07839b09574af4b012a7e82b',
    squareImg: 'https://r.open-design.ai/files/ecca60d8ae906dfbf0217b961b83d9f1bb5206c21526a6b4a0de8ffe3badb044',
    keywords: 'seed ds01 synbiotic probiotic wellness clinical green 益生菌 健康 保健 极简',
  },
  {
    id: 'flagship-aesop-tacit',
    scene: 'launch',
    industry: 'beauty',
    scenarioId: 'design-full-chain',
    pieceCount: 6,
    titleZh: 'Aēsop Tacit · 建筑感香氛首发套系',
    titleEn: 'Aēsop Tacit · Architectural Launch Kit',
    titleKo: '이솝 테싯 · 아키텍처 런칭 키트',
    deliverablesZh: '9:16 移动页 · 16:9 短片 · 4:5 社媒 · 1:1 广告卡',
    deliverablesEn: '9:16 Mobile · 16:9 Film · 4:5 Ad · 1:1 Card',
    deliverablesKo: '9:16 모바일 · 16:9 필름 · 4:5 광고 · 1:1 카드',
    tallImg: 'https://r.open-design.ai/files/e7364233e9c4da301d04b9068c6a32ec2891c97521fd79c31b2ac0c3f6192ea2',
    wideImg: 'https://r.open-design.ai/files/fa2e8ae2194c5759917100f9ddf2fa3650529c77944f8913415329c115951883',
    squareImg: 'https://r.open-design.ai/files/f87250f6fa1add1ce07f1b8afcf8ba7378bd57b07eea4ccf21f4a4aaac169db0',
    keywords: 'aesop tacit perfume fragrance amber yuzu basil 香水 香氛 杂志 首发',
  },
];

export const KIT_INDUSTRY_OPTIONS: readonly {
  id: KitIndustryCategoryId;
  zh: string;
  en: string;
  ko: string;
}[] = [
  { id: 'all', zh: '全部品类', en: 'All categories', ko: '전체 카테고리' },
  { id: 'beauty', zh: '美妆香氛', en: 'Beauty & Fragrance', ko: '뷰티 · 향수' },
  { id: 'tech', zh: '3C 数码', en: 'Tech & Audio', ko: '테크 · 오디오' },
  { id: 'wellness', zh: '健康家居', en: 'Wellness & Home', ko: '웰니스 · 리빙' },
  { id: 'food', zh: '食品饮品', en: 'Food & Beverage', ko: '푸드 · 음료' },
  { id: 'fashion', zh: '服饰箱包', en: 'Fashion & Gear', ko: '패션 · 기어' },
];

export function mapMarketingStageToKitScene(stage: MarketingStageId): Exclude<KitSceneTabId, 'all'> {
  if (stage === 'launch') return 'launch';
  if (stage === 'convert') return 'storefront';
  if (stage === 'acquire') return 'social';
  return 'promo';
}

const KIT_SCENE_LABEL: Record<Exclude<KitSceneTabId, 'all'>, { zh: string; en: string; ko: string }> = {
  launch: { zh: '新品首发', en: 'Product Launch', ko: '신제품 런칭' },
  storefront: { zh: '电商上架', en: 'Storefront', ko: '스토어 입점' },
  social: { zh: 'TikTok / UGC', en: 'TikTok / UGC', ko: 'TikTok / UGC' },
  promo: { zh: '大促活动', en: 'Promo & Sale', ko: '프로모션' },
};

export function formatKitStyleSubtitle(
  scene: Exclude<KitSceneTabId, 'all'>,
  isZh: boolean,
  isKo: boolean,
): string {
  const s = KIT_SCENE_LABEL[scene];
  if (isZh) return `${s.zh} · 6 件全渠道`;
  if (isKo) return `${s.ko} · 6종 전채널`;
  return `${s.en} · 6-piece kit`;
}

const INDUSTRY_BY_ID: Record<string, Exclude<KitIndustryCategoryId, 'all'>> = {
  'conv-offer-skincare': 'beauty',
  'suite-solis-page': 'beauty',
  'suite-solis-detail': 'beauty',
  'suite-solis-film': 'beauty',
  'curated-s-perfume-film': 'beauty',
  'curated-s-peptide-cream': 'beauty',
  'curated-s-fragrance-duo': 'beauty',
  'curated-ambre-perfume': 'beauty',
  'trend-glazed-serum': 'beauty',
  'trend-honey-oil-drip': 'beauty',
  'trend-butter-blush': 'beauty',
  'trend-mirror-lip-ugc': 'beauty',
  'trend-seoul-cushion': 'beauty',
  'trend-foam-cloud': 'beauty',
  'conv-offer-perfume': 'beauty',
  'curated-noir-gift': 'beauty',

  'curated-s-camera-macro': 'tech',
  'curated-s-smart-ring': 'tech',
  'curated-s-speaker-film': 'tech',
  'suite-aura-page': 'tech',
  'suite-aura-detail': 'tech',
  'suite-aura-film': 'tech',
  'trend-chrome-earbuds': 'tech',
  'trend-te-pocket-synth': 'tech',
  'trend-glass-smartwatch': 'tech',
  'trend-desk-pov-reel': 'tech',
  'trend-keycap-macro': 'tech',
  'trend-spatial-glass-ui': 'tech',

  'curated-s-lamp-page': 'wellness',
  'curated-s-candle-trio': 'wellness',
  'suite-biome-page': 'wellness',
  'suite-biome-detail': 'wellness',
  'suite-biome-film': 'wellness',
  'trend-ceramic-home': 'wellness',
  'trend-gym-bottle-ugc': 'wellness',
  'trend-unboxing-pov': 'wellness',
  'trend-jelly-lamp': 'wellness',
  'conv-proof-blanket': 'wellness',
  'curated-s-titanium-flask': 'wellness',
  'curated-s-pet-carry': 'wellness',

  'curated-s-espresso-pour': 'food',
  'curated-s-coffee-page': 'food',
  'curated-s-matcha-kit': 'food',
  'curated-s-olive-oil': 'food',
  'curated-s-pour-over': 'food',
  'trend-neo-chinese-tea': 'food',
  'curated-kaze-tea': 'food',
  'trend-camp-mug': 'food',
  'trend-melting-cacao': 'food',
  'trend-matcha-cloud': 'food',

  'curated-s-aluminum-luggage': 'fashion',
  'curated-s-linen-editorial': 'fashion',
  'curated-s-eyewear-film': 'fashion',
  'curated-s-court-tote': 'fashion',
  'curated-s-eyewear-case': 'fashion',
  'curated-northline-bag': 'fashion',
  'trend-giant-bag-paris': 'fashion',
  'trend-tokyo-trench': 'fashion',
  'trend-glacier-sneaker': 'fashion',
  'trend-cyber-sunglasses': 'fashion',
  'trend-gorpcore-shell': 'fashion',
  'trend-silk-wind': 'fashion',
  'trend-ski-goggles': 'fashion',
  'trend-trail-pack': 'fashion',
};

export function classifyTemplateIndustry(item: CuratedAdTemplate): Exclude<KitIndustryCategoryId, 'all'> {
  const direct = INDUSTRY_BY_ID[item.id];
  if (direct) return direct;
  const hay = `${item.id} ${item.titleEn} ${item.titleZh} ${item.subEn}`.toLowerCase();
  if (/perfume|serum|cream|lip|blush|skincare|fragrance|cleanser|护肤|香氛|香水|美妆/.test(hay)) return 'beauty';
  if (/audio|speaker|camera|ring|watch|earbud|keyboard|synth|tech|耳机|相机|音响|数码/.test(hay)) return 'tech';
  if (/coffee|espresso|matcha|tea|olive|cacao|chocolate|咖啡|抹茶|茶|食品/.test(hay)) return 'food';
  if (/bag|tote|linen|eyewear|sunglass|sneaker|luggage|trench|scarf|shell|服饰|箱包|墨镜/.test(hay)) return 'fashion';
  return 'wellness';
}

/** Curated Kit-style titles for flagship openers so cards read as cohesive brand-kit directions, not single shots. */
const KIT_STYLE_TITLE_OVERRIDE: Record<string, { zh: string; en: string }> = {
  'conv-offer-skincare': { zh: '暖沙礼盒大促套系', en: 'Warm Sand Gift Kit' },
  'curated-s-camera-macro': { zh: '银铝旁轴精工套系', en: 'Brushed Metal 3C Kit' },
  'curated-s-lamp-page': { zh: '包豪斯暖光工业套系', en: 'Bauhaus Warm Light Kit' },
  'curated-s-perfume-film': { zh: '玄武岩暗调香氛套系', en: 'Basalt Noir Fragrance Kit' },
  'curated-s-aluminum-luggage': { zh: '洞石铝镁出行套系', en: 'Travertine Travel Kit' },
  'curated-s-smart-ring': { zh: '钛金穿戴极简套系', en: 'Titanium Wearable Kit' },
  'curated-s-espresso-pour': { zh: '米兰晨光咖啡套系', en: 'Milanese Espresso Kit' },
  'curated-s-speaker-film': { zh: '建筑声学客厅套系', en: 'Architectural Hi-Fi Kit' },
  'curated-s-candle-trio': { zh: '洞石香氛礼盒套系', en: 'Travertine Candle Kit' },
  'suite-aura-detail': { zh: '暗调声学旗舰套系', en: 'Obsidian Audio Kit' },
  'suite-solis-page': { zh: '暖石光影护肤套系', en: 'Sunlit Stone Skincare Kit' },
  'curated-s-linen-editorial': { zh: '地中海亚麻画报套系', en: 'Mediterranean Linen Kit' },
  'curated-s-peptide-cream': { zh: '丝绒面霜质感套系', en: 'Velvet Cream Texture Kit' },
  'curated-s-coffee-page': { zh: '精品烘焙独立站套系', en: 'Specialty Roastery Kit' },
  'curated-s-matcha-kit': { zh: '宇治茶道礼盒套系', en: 'Ceremonial Matcha Kit' },
  'curated-s-eyewear-film': { zh: '清水混凝土墨镜套系', en: 'Concrete Eyewear Kit' },
  'curated-s-titanium-flask': { zh: '火山岩户外器物套系', en: 'Volcanic Slate Flask Kit' },
  'curated-s-court-tote': { zh: '红土球场运动套系', en: 'Clay Court Club Kit' },
  'curated-s-fragrance-duo': { zh: '日夜双瓶香氛套系', en: 'Day & Night Scent Kit' },
};

function stripBrandPrefix(raw: string): string {
  const parts = raw.split(/\s*[·｜|]\s*/);
  if (parts.length >= 2) {
    const tail = parts.slice(1).join(' · ').trim();
    if (tail.length >= 4) return tail;
  }
  return raw.trim();
}

export function formatKitStyleTitle(item: CuratedAdTemplate, isZh: boolean): string {
  const override = KIT_STYLE_TITLE_OVERRIDE[item.id];
  if (override) return isZh ? override.zh : override.en;

  const base = stripBrandPrefix(isZh ? item.titleZh : item.titleEn);
  if (isZh) {
    const cleaned = base
      .replace(/16:9\s*/g, '')
      .replace(/(买赠机制图|官网首屏|独立站首屏|独立站|电影帧|短片|大片|特写|画报|宣传片|首屏)$/u, '')
      .trim();
    if (!cleaned) return `${base}套系`;
    return cleaned.endsWith('套系') || cleaned.endsWith('套装') ? cleaned : `${cleaned}套系`;
  }

  const cleanedEn = base
    .replace(/\b(16:9|DTC Hero Page|DTC Page|Launch Page|Film Still|Commercial Still|Still|Film|Page|Macro|Lookbook)\b/gi, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
  if (!cleanedEn) return `${base} Kit`;
  return /\bkit\b/i.test(cleanedEn) ? cleanedEn : `${cleanedEn} Kit`;
}
