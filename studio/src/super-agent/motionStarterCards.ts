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
  catalog?: { title: string; duration: number; fps: 25 | 30 | 60; video: string; poster: string };
};

const projects = [
  ...motionStarterProjects,
  { id: 'decision-tree', title: 'Decision Tree', duration: 10 },
  { id: 'nyt-graph', title: 'NYT Graph', duration: 15 },
];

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
    coverUrl: catalog?.poster ?? media + '.jpg',
    preview: { video: catalog?.video ?? media + '.mp4', aspect: portrait ? 'portrait' : 'landscape' },
    motionOptions: {
      motionEngine: 'motion',
      motionAspect: portrait ? '9:16' : '16:9',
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
    id: 'motion-1e48dea5-903d-48f6-b10e-99a70f1c183d',
    zh: '多端协同',
    en: 'Device sync',
    prompt: '让同一份文档从电脑流转到平板和手机，保留图表与协作头像，最后收成纸飞机。',
    promptEn:
      'Follow one document across desktop, tablet and phone. Carry the chart and collaborators through to a paper plane finale.',
    catalog: {
      title: 'Magic Share',
      duration: 36.6,
      fps: 25,
      video: 'https://r.open-design.ai/files/f7a1c405c195dc7ceb846fe2db2bed553798dc23f7b040ad6453d091e719f5fe',
      poster: 'https://r.open-design.ai/files/7ecdaebf747c90570f72fbc6e1cb275097b6c80bbbcac922979e4f2276c28120',
    },
  }),
  example({
    scene: 'explain',
    id: 'motion-a28f0e5d-aa8b-45a7-87f9-9afcac65a09b',
    zh: '语音输入',
    en: 'Dictation',
    prompt: '让键帽依次落下再向两侧散开，露出发光声波，演示说话时文字如何实时出现。',
    promptEn: 'Scatter the keys to reveal a glowing waveform. Let the words appear in time with the voice.',
    catalog: {
      title: '免费语音输入',
      duration: 21.07,
      fps: 30,
      video: 'https://r.open-design.ai/files/7afb51d9324bfb62b6a85517671ea314d481894b53ad1bf89b6dadce87c4877c',
      poster: 'https://r.open-design.ai/files/92bc0164642c1fce13a9b7ae5898f06687144a5b7b86acc12512b3ff797dcfa8',
    },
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
    id: 'starter-salsa',
    zh: '音乐快闪',
    en: 'Music night',
    prompt: '用橙色背景和旋转唱片预告舞会，让粉色花瓣依次绽放，跟着节拍弹出活动名称和时间。',
    promptEn:
      'Spin a vinyl record on orange. Open pink petals on the beat and bring in the dance night title and time.',
  }),
  {
    id: 'motion-featured-reel',
    motionScene: 'social',
    projectTemplate: { kind: 'motion-template', id: 'starter-dive', title: 'Wave Dive Club' },
    coverUrl: '/motion-starters/starter-dive.jpg',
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
    id: 'starter-pieces',
    zh: '几何拼合',
    en: 'Assembly',
    prompt: '让四色几何模块从四角旋转飞入，带回弹拼合成标志，再淡入品牌名并旋转定格。',
    promptEn:
      'Fly four colored pieces in from the corners. Snap them together, reveal the wordmark and spin to a stop.',
  }),
  example({
    scene: 'logo',
    id: 'starter-halo',
    zh: '光效揭晓',
    en: 'Halo reveal',
    prompt: '用深紫色背景衬托两道发光圆环，让它们交错旋转，依次浮现品牌名和标语。',
    promptEn: 'Cross two glowing rings over deep violet. Rotate them as the brand name and tagline fade in.',
  }),
  example({
    scene: 'logo',
    id: 'starter-cube',
    zh: '立体旋转',
    en: '3D spin',
    prompt: '让紫色立方体从远处旋转靠近，展示各面的图形，再减速对齐正面，落下品牌名。',
    promptEn:
      'Spin a violet cube toward the camera, reveal the symbols on its faces and settle above the brand name.',
  }),
  example({
    scene: 'logo',
    id: 'starter-arrow',
    zh: '图标变形',
    en: 'Icon morph',
    prompt: '让荧光绿光点从下方升起，拉伸分成三条圆角线段，折出指向右上角的箭头。',
    promptEn: 'Raise a neon dot, stretch it into three rounded strokes and fold them into a forward arrow.',
  }),
  example({
    scene: 'type',
    id: 'starter-type',
    zh: '打字效果',
    en: 'Typewriter',
    prompt: '在深色背景上用闪烁光标逐字打出介绍语，再隐藏前缀，放大绿色产品名。',
    promptEn: 'Type an introduction with a blinking cursor, fade the prefix and enlarge the green product name.',
  }),
  example({
    scene: 'type',
    id: 'starter-highlight',
    zh: '关键词强调',
    en: 'Highlight',
    prompt: '让两行衬线标题从下方浮现，用荧光笔划过第二行关键词，变换强调色后轻轻推近。',
    promptEn:
      'Raise a two-line serif headline, swipe a highlighter across the key phrase and slowly zoom in as the color shifts.',
  }),
  example({
    scene: 'type',
    id: 'starter-bold',
    zh: '大字排版',
    en: 'Big type',
    prompt: '让三行粗体大字从两侧交替切入，拉宽中间的关键词，配合蓝红背景切换错位排版。',
    promptEn:
      'Cut three bold lines in from opposite sides. Stretch the central word and stagger the lines as blue turns red.',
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
