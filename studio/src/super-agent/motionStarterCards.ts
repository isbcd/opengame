import { motionStarterProjects } from '../../../shared/motion-starter-projects.ts';
import type { StudioPromptStarter } from './studioPromptStarters';

export type MotionScene = 'explain' | 'social' | 'launch' | 'logo' | 'type';
type Copy = { label: string; hint: string; prompt: string };
type MotionCard = Omit<StudioPromptStarter, 'label' | 'hint' | 'prompt'> & {
  motionScene: MotionScene;
  zh: Copy;
  en: Copy;
};
type Example = {
  scene: MotionScene;
  id: string;
  zh: string;
  en: string;
  prompt: string;
  promptEn: string;
  catalog?: { title: string; duration: number; fps: 24 | 25 | 30 | 60; aspect?: '4:5'; video: string; poster: string };
};

const projects = [
  ...motionStarterProjects,
  { id: 'decision-tree', title: 'Decision Tree', duration: 10 },
  { id: 'nyt-graph', title: 'NYT Graph', duration: 15 },
];

// Back to front, all three stills come from the same portrait preview.
function filmFrames(media: string): [string, string, string] {
  return [media + '-1.jpg', media + '-2.jpg', media + '.jpg'];
}

function example({ scene, id, zh, en, prompt, promptEn, catalog }: Example): MotionCard {
  const project = catalog ?? projects.find((item) => item.id === id);
  if (!project) throw new Error('Missing Motion starter: ' + id);
  const portrait = scene === 'social';
  const media = '/motion-starters/' + id;
  const duration = project.duration;
  return {
    id: 'motion-' + id,
    motionScene: scene,
    projectTemplate: { kind: 'motion-template', id, title: project.title },
    filmFrames: portrait ? filmFrames(media) : undefined,
    coverUrl: catalog?.poster ?? media + '.jpg',
    preview: { video: catalog?.video ?? media + '.mp4', aspect: portrait ? 'portrait' : catalog?.aspect ?? 'landscape' },
    motionOptions: {
      motionEngine: 'motion',
      motionAspect: portrait ? '9:16' : catalog?.aspect ?? '16:9',
      motionDuration: `${duration}s`,
      motionFps: `${catalog?.fps ?? 30}fps`,
      motionStyle: scene === 'type' ? 'kinetic' : scene === 'logo' ? 'minimal' : 'product',
    },
    zh: {
      label: zh,
      hint: prompt,
      prompt: `制作一支 ${duration} 秒${portrait ? ' 9:16 竖屏' : ''}的${zh}短片。${prompt}`,
    },
    en: {
      label: en,
      hint: promptEn,
      prompt: `Create a ${duration}-second${portrait ? ' vertical 9:16' : ''} video. ${promptEn}`,
    },
  };
}

export const motionCards: MotionCard[] = [
  example({
    scene: 'explain',
    id: 'motion-664184d9-593e-4984-b473-701248b69cfe',
    zh: '功能演示',
    en: 'Feature demo',
    prompt: '把团队的设计要求保存为技能，再调用它更改网页配色，用前后对比展示效果。',
    promptEn:
      'Save team guidelines as a skill and apply it to change the page palette. Show the before and after.',
    catalog: {
      title: 'Bolt Skills｜团队能力展示',
      duration: 42.97,
      fps: 30,
      video: 'https://r.open-design.ai/files/7bb522dcf5f636429c0988573e15ebe8ff0c65b4d954e4b47abd9679913fc512',
      poster: 'https://r.open-design.ai/files/eda31e4605b582946e321d5324a108bc97c07ca60013baf0d85a80bfd5321e1e',
    },
  }),
  example({
    scene: 'explain',
    id: 'starter-audio',
    zh: '商品卖点',
    en: 'Product features',
    prompt: '让头戴式耳机缓缓旋转，用引导线依次标出主动降噪、长效续航和立体音质，最后定格在产品全貌。',
    promptEn: 'Rotate the headphones and draw callouts for active noise cancellation, battery life and stereo sound. Finish on a full product shot.',
  }),
  example({
    scene: 'explain',
    id: 'starter-serum',
    zh: '成分解析',
    en: 'Ingredients',
    prompt: '让精华瓶悬浮在柔和的晨光中，提起滴管，用三颗水珠依次介绍透明质酸、泛醇和甘油的保湿与舒缓作用。',
    promptEn: 'Float the serum bottle in soft morning light. Lift the dropper and introduce hyaluronic acid, panthenol and glycerin in three droplets.',
  }),
  example({
    scene: 'explain',
    id: 'decision-tree',
    zh: '流程讲解',
    en: 'Decision tree',
    prompt: '从一个问题开始，逐层展开分支和选项，沿着连线高亮一条路径，最后圈出推荐结果。',
    promptEn:
      'Branch out from one question. Highlight a path through the decisions and circle the recommended result.',
  }),
  example({
    scene: 'social',
    id: 'starter-cash-app',
    zh: '应用推广',
    en: 'App promo',
    prompt: '以手机为中心，用黑、灰和荧光绿切换场景。放大余额和储蓄进度，再逐行强调免月费。',
    promptEn: 'Frame a phone against black, gray and neon green. Zoom into savings progress and emphasize zero monthly fees line by line.',
    catalog: {
      title: 'Cash App｜竖版产品应用',
      duration: 12,
      fps: 30,
      video: 'https://r.open-design.ai/files/8ec233de3ccd5515b74e9e145b2d65a25c8cf49ce93d1c54a32e684b6a94fef2',
      poster: '/motion-starters/starter-cash-app.jpg',
    },
  }),
  {
    id: 'motion-featured-reel',
    motionScene: 'social',
    projectTemplate: { kind: 'motion-template', id: 'starter-dive', title: 'Wave Dive Club' },
    coverUrl: '/motion-starters/starter-dive.jpg',
    filmFrames: filmFrames('/motion-starters/starter-dive'),
    preview: { video: '/editor-assets/motion-social-reel.mp4', aspect: 'portrait' },
    motionOptions: { motionEngine: 'motion', motionAspect: '9:16', motionDuration: '12s', motionFps: '30fps', motionStyle: 'kinetic' },
    zh: {
      label: '社媒推广',
      hint: '用 12 秒竖屏短片展示活动亮点。跟着节拍切换场景，让活动卡片逐张弹出，结尾引导观众预约。',
      prompt: '做一支 12 秒 9:16 高转化竖屏社媒推广短片，动态字幕卡点、弹性活动卡片弹出与强引导结尾 CTA。',
    },
    en: {
      label: 'Social promo',
      hint: 'Show highlights in a 12-second vertical reel with pop-up cards and a booking prompt.',
      prompt: 'Make a 12-second high-energy 9:16 vertical promo reel with kinetic captions, elastic event card pop-ins, and a punchy call-to-action end frame.',
    },
  },
  example({
    scene: 'social',
    id: 'starter-wallet',
    zh: '产品推广',
    en: 'Wallet promo',
    prompt: '让手机从下方滑入，突出余额和支付卡片。用三次背景换色串联付款、储蓄和下载入口。',
    promptEn:
      'Slide a phone into view with a floating payment card. Cycle through payment, savings and download calls to action.',
  }),
  example({
    scene: 'social',
    id: 'starter-slides',
    zh: '功能演示',
    en: 'AI slides',
    prompt: '输入秋季系列主题，生成三段大纲，让卡片依次展开为彩色幻灯片，翻页后重新叠放。',
    promptEn:
      'Turn an autumn collection brief into a three-part outline. Fan out the slides, flip through them and restack the deck.',
  }),
  {
    id: 'motion-featured-launch',
    motionScene: 'launch',
    projectTemplate: {
      kind: 'motion-template',
      id: 'motion-d8eea6d9-b25b-4727-823d-d102070ea694',
      title: 'HyperOS 官网界面动效 1',
    },
    preview: {
      video: 'https://r.open-design.ai/files/e33f62926a154934565bb2e94201b3bd067476b17275900bfd450e6cfa349484',
      aspect: 'landscape',
    },
    motionOptions: {
      motionEngine: 'motion',
      motionAspect: '16:9',
      motionDuration: '47.2s',
      motionFps: '30fps',
      motionStyle: 'product',
    },
    coverUrl: 'https://r.open-design.ai/files/2c8b2b1fd8ed0e973701be386dd0df72d4ca41818b3b01ce9353c8f24d6fbc1e',
    en: {
      label: 'Launch film',
      hint: 'Explore Xiaomi HyperOS through close-ups of glass, then follow its icons and widgets across devices.',
      prompt:
        'Move from material close-ups into a phone interface, then extend the same rounded corners and transparent layers to icons, widgets and multiple devices.\n\nTall condensed sans-serif time numerals, consistent rounding on controls and icons, and bright transparent layers',
    },
    zh: {
      label: '新品发布',
      hint: '从玻璃材质特写切入小米 HyperOS，依次展示锁屏、控制中心和跨设备流转的小组件。',
      prompt:
        '从材质特写进入手机界面，再把相同圆角和透明层扩展到图标、小组件与多设备。\n\n无衬线窄长时间数字；控件和图标圆角一致，透明层保持明亮',
    },
  },
  example({
    scene: 'launch',
    id: 'motion-f6f244d1-c549-4081-8a5d-f0e1e3660044',
    zh: '软件发布',
    en: 'App launch',
    prompt: '从一个输入框展开跨部门工作流，连起任务卡、团队成员和数据源，最后回到结果页面。',
    promptEn:
      'Expand a single input into a workflow, connecting teammates, tasks and sources before revealing the result.',
    catalog: {
      title: 'Glean Agents 发布',
      duration: 61,
      fps: 30,
      video: 'https://r.open-design.ai/files/82cada1c091bda4b6e5d82284dc956df7857acaabaff600ccad14854a4b53361',
      poster: 'https://r.open-design.ai/files/854aa66fd5000057c47ce3be26090044e3bca870c81cc3b0534a77424937a135',
    },
  }),
  example({
    scene: 'launch',
    id: 'motion-b31d078a-4e5e-461e-8b43-3101ee0a2f93',
    zh: '3D 发布',
    en: '3D reveal',
    prompt: '跟随一颗小球穿过层叠的网页、表单和流程图，让界面从不同景深汇聚成无代码工作台。',
    promptEn:
      'Follow a sphere through layers of pages, forms and workflows that converge into a no-code workspace.',
    catalog: {
      title: 'A New Era of No-Code',
      duration: 103.53,
      fps: 30,
      video: 'https://r.open-design.ai/files/91203186458d57604f8cdab7d3d1c89a94286a6e5e7c487833a6436b3044ded5',
      poster: 'https://r.open-design.ai/files/8204962a0db13d83cdb66f20df40b4ee61a8cdd283de7dec57b0f2abee574b88',
    },
  }),
  example({
    scene: 'launch',
    id: 'motion-0ad92fd0-b2fb-4885-957c-b71152df15fd',
    zh: '品牌上新',
    en: 'Brand debut',
    prompt: '让发光图形从底部升起，缩小变成发送箭头，随后横向展开输入框，从品牌介绍过渡到操作演示。',
    promptEn:
      'Lift a glowing shape into a send arrow. Open a search field horizontally to move from the brand reveal into a demo.',
    catalog: {
      title: 'Dia 开放给 Arc 会员',
      duration: 24.02,
      fps: 60,
      video: 'https://r.open-design.ai/files/ee7a7dacc9ed4fdb4f14b4537a015b896a02d7d585cb2dc5a020c43654ee7218',
      poster: 'https://r.open-design.ai/files/cc56b969aef17d042e0ab427243aa496d843bd76b6f5e8082c0cf8f1f40fc7a8',
    },
  }),
  example({
    scene: 'logo',
    id: 'motion-d3b9d255-d01d-4f27-a62e-6b68189721a1',
    zh: '几何拼合',
    en: 'Assembly',
    prompt: '把原标志拆成彩色几何单元，让它们转动、对齐，拼成新标志，再展开品牌名。',
    promptEn: 'Break the mark into colored units. Rotate and align them into a new symbol, then reveal the wordmark.',
    catalog: {
      title: '标志聚合揭晓 · 8.0 秒',
      duration: 8,
      fps: 30,
      video: 'https://r.open-design.ai/files/8a3c76257e369383ab48a6c4a4b309c04f62dbcdcdb819539051ee7e7109a1d1',
      poster: 'https://r.open-design.ai/files/4566774864dc54d74fe6ffb920264f3bb00892d4807d22c070fb8027acac0963',
    },
  }),
  example({
    scene: 'logo',
    id: 'motion-dbb8ef9c-613d-4725-9328-a0c3700baa9e',
    zh: '光效揭晓',
    en: 'Halo reveal',
    prompt: '让品牌文字逐词浮现，玻璃棱镜从左向右展开，一束折射光掠过字面后定格。',
    promptEn: 'Reveal the wordmark one word at a time. Extend a glass prism from left to right and sweep light across the letters.',
    catalog: {
      title: '玻璃棱镜上的 Framer',
      duration: 3.87,
      fps: 30,
      video: 'https://r.open-design.ai/files/82812625f09a43e3aaaad487bba7d26f38f8c6500d0b66572a5f571c77ec709b',
      poster: 'https://r.open-design.ai/files/66b4b2a34b3a9ad425b123bfe98bb2eda5b6121bff0f090875cdf55be879efda',
    },
  }),
  example({
    scene: 'logo',
    id: 'motion-0dbe4710-8f5a-4cd2-9f05-530371fa899d',
    zh: '立体旋转',
    en: '3D spin',
    prompt: '让石膏立方体缓慢旋转，镜头拉远，沿白色细缝拆开各面，在中心留下立体字母 H。',
    promptEn: 'Rotate a plaster cube as the camera pulls back. Split its faces along thin seams to reveal a sculpted H.',
    catalog: {
      title: '石膏方块拆出 H',
      duration: 4.625,
      fps: 24,
      video: 'https://r.open-design.ai/files/b9be09b4c13d15b4a2138ebc5da606460ecb0d60139c0b26e85e596d40e58528',
      poster: 'https://r.open-design.ai/files/cdf94202663f0937c36f9e8ba9a0d82b05e6e5eb9c7541e39528bd7e970a95ad',
    },
  }),
  example({
    scene: 'logo',
    id: 'motion-68d80741-c336-41ca-848e-7e6103e021e6',
    zh: '图标变形',
    en: 'Icon morph',
    prompt: '让图标围绕同一中心连续变形，用凹口、镂空和分块的变化，让一个符号自然过渡到下一个。',
    promptEn: 'Morph icons around a shared center. Animate notches, cutouts and segments to transform one symbol into the next.',
    catalog: {
      title: '图标动效 · 10.3 秒',
      duration: 10.27,
      fps: 30,
      aspect: '4:5',
      video: 'https://r.open-design.ai/files/c760b04fcf65655c3c81dd85470708619e1873dfbc2353db84495b77a8a019e4',
      poster: 'https://r.open-design.ai/files/62db2b81fd6f8b68c07967c85aca82da3cb449d8cbb1ca0ea9e10119398422d3',
    },
  }),
  example({
    scene: 'type',
    id: 'motion-d4b9bf2f-fae1-4311-b063-ca942de2254a',
    zh: '打字效果',
    en: 'Typewriter',
    prompt: '在输入框里逐字打出字体和引号的排版规则，随后切到完整网页，展示规则应用后的效果。',
    promptEn: 'Type font and quotation rules into a prompt, then reveal the finished web page with those rules applied.',
    catalog: {
      title: 'Framer Skills',
      duration: 30,
      fps: 30,
      video: 'https://r.open-design.ai/files/67c9fa093076dcfa7073dbf29318a58b675321563c23feec0a12cca18894278a',
      poster: 'https://r.open-design.ai/files/d10a8bbd905cef2cea2d47cc58372051f079f3c6e2c95633fce92369851b9dc6',
    },
  }),
  example({
    scene: 'type',
    id: 'motion-cfd6f6b6-2f3f-4e53-957d-1e87cfebe777',
    zh: '关键词强调',
    en: 'Highlight',
    prompt: '让文案跟着节拍逐组出现，每次放大一个关键词，用菱形和色块衔接下一句。',
    promptEn: 'Bring in phrases on the beat. Enlarge one key word at a time and use diamonds and color shifts between phrases.',
    catalog: {
      title: 'TIDAL｜文字主视觉 15 秒版',
      duration: 15.18,
      fps: 24,
      video: 'https://r.open-design.ai/files/c9eedb6b83b863b2e7c9efd7dd4139831271a32fe98e15cd1ac5e186ec90f614',
      poster: 'https://r.open-design.ai/files/677ed3b3f81636deeb353cdacd4f5f3e0f751d6772833c3ac5678af53b8d3b7d',
    },
  }),
  example({
    scene: 'type',
    id: 'motion-9b6da843-20d6-40cc-994e-8e1d38561b5c',
    zh: '大字排版',
    en: 'Big type',
    prompt: '从超大字形的局部特写拉回完整短句，再把动作词拆成一列，沿同一条轴线滑动对齐。',
    promptEn: 'Pull back from oversized letterforms to a full phrase, then split the verbs into a moving column and align them.',
    catalog: {
      title: '排字动效 · 3.5 秒',
      duration: 3.52,
      fps: 60,
      aspect: '4:5',
      video: 'https://r.open-design.ai/files/4adfba61d495d4bb8381ee0e0b918c00102c9c2d07e2e2853705d889d61b500e',
      poster: 'https://r.open-design.ai/files/649c78f29a48ec5ec1d03d10c47194fcbec16c28c8376dbbd8a4ab51cd6a4494',
    },
  }),
  example({
    scene: 'type',
    id: 'nyt-graph',
    zh: '数据动效',
    en: 'Data story',
    prompt: '用报刊风格的标题引出月度营收和转化率，逐月升起柱形，绘制折线并标注关键数值。',
    promptEn:
      'Introduce monthly revenue and conversion in editorial type. Raise the bars, trace the trend and label each value.',
  }),
];
