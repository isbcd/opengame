export type ShowcaseImage = Readonly<{
  url: string;
  sha256: string;
  bytes: number;
  width: number;
  height: number;
  alt: string;
}>;

function webp(sha256: string, bytes: number, width: number, height: number, alt: string): ShowcaseImage {
  return { url: `https://releases.open-design.ai/open-game/media/sha256/${sha256}.webp`, sha256, bytes, width, height, alt };
}

export const showcaseImages = {
  viral: webp('199d8a1ff3c867e482a028468d2a3e2a511619ed6b567839aa483881d9eec539', 61138, 540, 540, 'viral video poster'),
  ad: webp('b9f923b4572851a55dbc369c02192a35fb458d841450ba483d434b7cdb531af0', 10870, 480, 508, 'brand ad poster'),
  prototype: webp('9c20a058482b60a4ce9583c8451804cb18122729c737a1bf35087c9f9a924ad9', 20108, 720, 464, 'prototype poster'),
  image: webp('5b1c8d0472174ed9000b47918ab8b13693e502094e8ce8df60390443dad88b8f', 59900, 760, 428, 'image gen'),
  brand: webp('3d6770f160d5dec93f14e750a18fad947e9fac82b0997edadf82a074516a6f8b', 4822, 240, 240, 'brand tile'),
} as const;

function mp4(sha256: string, bytes: number, width: number, height: number, alt: string): ShowcaseImage {
  return { url: `https://releases.open-design.ai/open-game/media/sha256/${sha256}.mp4`, sha256, bytes, width, height, alt };
}

export const showcaseVideos = {
  'brand-ad': mp4('0257dabf1e0d6d605e9fe886127606ca796f3ab9e0708da55fd4126cb731e79c', 561216, 480, 508, 'brand ad'),
  'prototype': mp4('0102aa7d03ba30b0ad9eb493c87ec3cf5064c2e39b6cdc3aa9dd6715a5c6f20f', 690585, 720, 464, 'prototype'),
  'viral-video': mp4('5e85502d0ffbfb81228327d360352c455494d0740d0ea32b2082430cf993b3b5', 590010, 540, 540, 'viral video'),
} as const;

export type ShowcaseCard = {
  slot: string;
  label?: string;
  fallback: string;
  poster?: ShowcaseImage;
  clip?: ShowcaseImage;
};

const local = (name: string) => `/editor-assets/epm-${name}.webp`;

export const cards: ShowcaseCard[] = [
  { slot: 'viral', label: 'Remix Viral Videos', fallback: local('motion-hero-poster'), poster: showcaseImages.viral, clip: showcaseVideos['viral-video'] },
  { slot: 'ad', label: 'Brand Ads', fallback: local('graphic-1-thumb'), poster: showcaseImages.ad, clip: showcaseVideos['brand-ad'] },
  { slot: 'worlds', label: 'AAA Worlds', fallback: local('game-setting-cyberpunk') },
  { slot: 'games', label: 'Hit Games', fallback: local('game-style-voxel') },
  { slot: 'systems', label: 'UI Systems', fallback: local('animated-ui-kit-poster') },
  { slot: 'prototype', label: 'Prototypes', fallback: local('strip-image-thumb'), poster: showcaseImages.prototype, clip: showcaseVideos.prototype },
  { slot: 'image', label: 'Generate Images', fallback: local('graphic-2'), poster: showcaseImages.image },
  { slot: 'brand', fallback: local('gradients-haze-poster'), poster: showcaseImages.brand },
];

export const modelIcons = [
  'claude-color', 'openai', 'gemini-color', 'models/bytedance-color', 'models/happywan',
  'models/elevenlabs', 'deepseek-color', 'kimi-color', 'minimax-color', 'grok', 'models/hunyuan-color',
].map(name => ({ src: `/design-system/providers/${name}.svg`, tile: name === 'models/happywan' }));
