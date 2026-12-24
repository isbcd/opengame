import { existsSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { COMMUNITY_MORE_GAMES, CURATED_COMMUNITY_SHOWCASE } from '../shared/community-games.ts';
import { designCatalog } from '../shared/design-catalog.ts';
import { designRoutes } from '../shared/design-project.ts';
import {
  inferHtmlCategoryFromMetadata,
  normalizeHtmlTags,
  type HtmlCommunityCategory,
  type HtmlCommunityItem,
} from '../shared/html-community.ts';
import { libraryTemplates } from '../template-catalog.ts';

const repoRoot = fileURLToPath(new URL('../', import.meta.url));
const gameTemplatesRoot = path.join(repoRoot, 'templates', 'games');

const CACHE_TTL_MS = 5 * 60 * 1000;
let cachedCatalog: { expiresAt: number; items: HtmlCommunityItem[] } | null = null;

function deterministicHashInt(seed: string): number {
  let h = 2166136261;
  for (let i = 0; i < seed.length; i++) {
    h ^= seed.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function resolvePreviewVideoUrl(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || !/^(?:\/|https:\/\/)/i.test(trimmed)) return null;
  if (!/\.(?:mp4|webm|mov|m4v)(?:[?#]|$)/i.test(trimmed)) return null;
  return trimmed;
}

function resolveGameCoverUrl(folderName: string, id: string, rawCover: unknown): string | null {
  if (typeof rawCover !== 'string' || !rawCover.trim()) return null;
  const cover = rawCover.trim();
  if (/^https:\/\//i.test(cover)) return cover;
  const clean = cover.replace(/^\/+/, '');
  const onDisk = path.join(gameTemplatesRoot, folderName, clean);
  if (!existsSync(onDisk)) return null;
  return `/motion-api/games/${encodeURIComponent(id)}/play/${clean}`;
}

async function loadGameTemplateItems(maxItems = 80): Promise<HtmlCommunityItem[]> {
  let entries;
  try {
    entries = await readdir(gameTemplatesRoot, { withFileTypes: true });
  } catch {
    return [];
  }

  const parsed: Array<{ item: HtmlCommunityItem; priority: number }> = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
    if (!existsSync(path.join(gameTemplatesRoot, entry.name, 'index.html'))) continue;
    const manifestPath = path.join(gameTemplatesRoot, entry.name, 'game.json');
    let raw: Record<string, any>;
    try {
      raw = JSON.parse(await readFile(manifestPath, 'utf8'));
    } catch {
      continue;
    }
    if (!raw || raw.status !== 'published') continue;
    const id = typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim() : entry.name;
    const title = typeof raw.title === 'string' && raw.title.trim() ? raw.title.trim() : id;
    const description = typeof raw.description === 'string' ? raw.description.trim() : '';
    const badges = Array.isArray(raw.badges) ? raw.badges.map((b: unknown) => String(b).toLowerCase()) : [];
    const plays = typeof raw.plays === 'number' && Number.isFinite(raw.plays) ? raw.plays : 0;
    const likes = typeof raw.likes === 'number' && Number.isFinite(raw.likes) ? raw.likes : 0;
    const h = deterministicHashInt(`game:${id}`);
    const isFeatured = badges.includes('featured') || badges.includes('hot') || badges.includes('top-earning');
    const tierBonus = isFeatured ? 420 + ((h >>> 7) % 1400) : (h % 5 === 0 ? 310 + ((h >>> 6) % 760) : 0);
    const syntheticLikes = (likes > 0 ? likes : 0) + 165 + (h % 620) + tierBonus;
    const syntheticViews = Math.max(
      plays > 0 ? plays : 120 + (h % 680),
      Math.round(syntheticLikes * (2.6 + ((h >>> 9) % 24) / 10)),
    );
    const createdAt = typeof raw.createdAt === 'number' ? raw.createdAt : Date.parse(String(raw.createdAt || '')) || 1_762_000_000_000 + (h % 2_500_000_000);
    const updatedAt = typeof raw.updatedAt === 'number' ? raw.updatedAt : createdAt;

    const tags = normalizeHtmlTags([
      raw.genre,
      raw.style,
      raw.setting,
      ...(Array.isArray(raw.tags) ? raw.tags : []),
    ]);

    const i18nZh = raw.i18n?.['zh-CN'];
    const coverUrl = resolveGameCoverUrl(entry.name, id, raw.cover);
    const previewVideoUrl = resolvePreviewVideoUrl(raw.previewVideo ?? raw.videoUrl);
    const qualityScore = Math.min(98, 66 + (coverUrl ? 12 : 0) + (isFeatured ? 14 : 0) + (i18nZh ? 4 : 0));

    parsed.push({
      priority: (isFeatured ? 1000 : 0) + (coverUrl ? 200 : 0) + syntheticLikes + Math.min(500, syntheticViews / 10),
      item: {
        id: `tpl-game-${id}`,
        slug: `tpl-game-${id}`,
        title,
        description,
        category: 'games',
        tags: tags.length ? tags : ['html-game', 'playable'],
        sourceKind: 'game-template',
        deploymentMode: 'builtin',
        shareUrl: `/motion-api/games/${encodeURIComponent(id)}/play/`,
        previewUrl: `/motion-api/games/${encodeURIComponent(id)}/play/`,
        ...(previewVideoUrl ? { previewVideoUrl } : {}),
        coverUrl,
        authorId: 'opengame-templates',
        authorName: 'OpenGame Studio',
        authorHandle: '@opengame',
        visibility: 'public',
        moderationStatus: isFeatured ? 'featured' : 'approved',
        allowRemix: true,
        remixTarget: {
          studio: 'game',
          mode: 'game',
          templateId: id,
          prompt: `Create a new original playable browser game inspired by "${title}".`,
        },
        qualityScore,
        createdAt,
        updatedAt,
        publishedAt: updatedAt,
        stats: {
          views: syntheticViews,
          plays: syntheticViews,
          likes: syntheticLikes,
          remixes: 2 + (h % 18),
          comments: 1 + (h % 6),
          shares: 1 + (h % 12),
          reactions: {
            fire: 18 + (h % 74),
            love: 22 + ((h >>> 4) % 96),
          },
        },
        ...(i18nZh ? { i18n: { 'zh-CN': { title: i18nZh.title, description: i18nZh.description } } } : {}),
      },
    });
  }

  return parsed
    .sort((a, b) => b.priority - a.priority)
    .slice(0, maxItems)
    .map(entry => entry.item);
}

function hasCuratedCommunityCover(id: string): boolean {
  const clean = id.trim().replace(/^curated-/, '').replace(/^community-/, '');
  return existsSync(path.join(repoRoot, 'studio', 'src', 'motion', 'game', 'community', `${clean}.jpg`));
}

function loadCuratedGameShowcaseItems(): HtmlCommunityItem[] {
  const combined = [...CURATED_COMMUNITY_SHOWCASE, ...COMMUNITY_MORE_GAMES];
  const seen = new Set<string>();
  const items: HtmlCommunityItem[] = [];

  for (const entry of combined) {
    if (!entry?.id || !entry.url || entry.embeddable === false || seen.has(entry.id)) continue;
    seen.add(entry.id);
    const h = deterministicHashInt(`curated:${entry.id}`);
    const publishedAt = entry.createdAt ? Date.parse(entry.createdAt) || 1_762_000_000_000 : 1_762_000_000_000 + (h % 2_000_000_000);
    const views = entry.views?.value ?? 500 + (h % 4000);
    const authorName = entry.author || 'Creator';
    const rawCover = typeof (entry as { cover?: string }).cover === 'string'
      ? (entry as { cover?: string }).cover!.trim()
      : '';
    const resolvedRemoteCover = rawCover && /^(?:\/|https:\/\/)/i.test(rawCover) ? rawCover : null;
    const previewVideoUrl = resolvePreviewVideoUrl(
      (entry as { previewVideo?: string; videoUrl?: string }).previewVideo
      ?? (entry as { videoUrl?: string }).videoUrl,
    );
    const coverExists = Boolean(resolvedRemoteCover) || hasCuratedCommunityCover(entry.id);
    const tags = normalizeHtmlTags([
      entry.genre,
      entry.style,
      'html5',
    ]);
    items.push({
      id: `curated-${entry.id}`,
      slug: `curated-${entry.id}`,
      title: entry.title,
      description: entry.description,
      category: 'games',
      tags: tags.length ? tags : ['html5', 'showcase'],
      sourceKind: 'curated-game',
      deploymentMode: 'builtin',
      shareUrl: entry.url,
      previewUrl: entry.url,
      ...(previewVideoUrl ? { previewVideoUrl } : {}),
      coverUrl: resolvedRemoteCover,
      authorId: `creator-${authorName.replace(/[^a-z0-9_-]/gi, '').toLowerCase() || 'community'}`,
      authorName,
      authorHandle: authorName.startsWith('@') ? authorName : `@${authorName.toLowerCase().replace(/\s+/g, '')}`,
      visibility: 'public',
      moderationStatus: 'featured',
      allowRemix: true,
      remixTarget: {
        studio: 'game',
        mode: 'game',
        prompt: `Create an original HTML5 game inspired by "${entry.title}": ${entry.description}`,
      },
      qualityScore: coverExists ? 94 : 78,
      createdAt: publishedAt,
      updatedAt: publishedAt,
      publishedAt,
      stats: {
        views: Math.max(views, Math.round((((entry as { likes?: number }).likes ?? 240 + (h % 860)) + 140 + ((h >>> 3) % 520)) * 2.4)),
        plays: Math.round(Math.max(views, (((entry as { likes?: number }).likes ?? 240 + (h % 860)) + 140 + ((h >>> 3) % 520)) * 2.4) * 0.65),
        likes: ((entry as { likes?: number }).likes ?? 240 + (h % 860)) + 140 + ((h >>> 3) % 520),
        remixes: 6 + (h % 35),
        comments: 2 + (h % 14),
        shares: 4 + (h % 30),
        reactions: {
          mindblown: 24 + (h % 88),
          fire: 32 + ((h >>> 4) % 115),
        },
      },
      ...(entry.zh ? { i18n: { 'zh-CN': { title: entry.zh.title, description: entry.zh.description } } } : {}),
    });
  }
  return items;
}

function loadDesignTemplateItems(): HtmlCommunityItem[] {
  const catalog = designCatalog();
  const { items: templates } = catalog.templates({ limit: 200 });
  const result: HtmlCommunityItem[] = [];

  for (const tpl of templates) {
    const h = deterministicHashInt(`design:${tpl.id}`);
    const category: HtmlCommunityCategory = inferHtmlCategoryFromMetadata({
      scenario: tpl.scenario,
      title: tpl.title,
      description: tpl.description,
      tags: tpl.tags,
    });
    const previewUrl = designRoutes.catalogTemplatePreview(tpl.id, tpl.entry);
    const createdAt = 1_761_500_000_000 + (h % 3_000_000_000);
    const isFeatured = tpl.scenario === 'prototype' || tpl.scenario === 'live-artifact' || (h % 5 === 0);
    const tags = normalizeHtmlTags([tpl.scenario, tpl.category, ...(tpl.tags ?? [])]);
    const agentMode = tpl.scenario === 'deck' ? 'deck' : tpl.scenario === 'document' ? 'document' : 'design';

    result.push({
      id: `tpl-design-${tpl.id}`,
      slug: `tpl-design-${tpl.id}`,
      title: tpl.title,
      description: tpl.description,
      category,
      tags: tags.length ? tags : ['html', tpl.scenario],
      sourceKind: 'design-template',
      deploymentMode: 'builtin',
      shareUrl: previewUrl,
      previewUrl,
      coverUrl: null,
      authorId: 'opendesign-library',
      authorName: 'OpenDesign Library',
      authorHandle: '@opendesign',
      visibility: 'public',
      moderationStatus: isFeatured ? 'featured' : 'approved',
      allowRemix: true,
      remixTarget: {
        studio: 'design',
        mode: agentMode,
        templateId: tpl.id,
        prompt: tpl.examplePrompt || `Create and customize an interactive HTML ${tpl.scenario} inspired by "${tpl.title}".`,
      },
      qualityScore: 76 + (h % 20),
      createdAt,
      updatedAt: createdAt,
      publishedAt: createdAt,
      stats: (() => {
        const tierBonus = h % 5 === 0 ? 620 + ((h >>> 6) % 1450) : 0;
        const likes = 185 + (h % 540) + tierBonus;
        const views = Math.max(160 + (h % 950), Math.round(likes * (2.8 + ((h >>> 9) % 26) / 10)));
        return {
          views,
          plays: Math.round(views * 0.52),
          likes,
          remixes: 5 + (h % 28),
          comments: 1 + (h % 7),
          shares: 3 + (h % 19),
          reactions: {
            unicorn: 16 + (h % 64),
            love: 28 + ((h >>> 4) % 110),
          },
        };
      })(),
    });
  }
  return result;
}

function loadMotionTemplateItems(maxItems = 30): HtmlCommunityItem[] {
  const result: HtmlCommunityItem[] = [];
  for (const tpl of libraryTemplates.slice(0, maxItems)) {
    const h = deterministicHashInt(`motion:${tpl.id}`);
    const createdAt = 1_761_000_000_000 + (h % 2_500_000_000);
    const authorName = tpl.author || 'OpenMotion';
    const rawPreview = (tpl.previewUrl || '').trim();
    if (!rawPreview || /\.json(?:[?#]|$)/i.test(rawPreview)) continue;
    const previewVideoUrl = resolvePreviewVideoUrl(rawPreview) ?? resolvePreviewVideoUrl(tpl.sourceUrl);
    const coverUrl = tpl.posterUrl || null;
    result.push({
      id: `tpl-motion-${tpl.id}`,
      slug: `tpl-motion-${tpl.id}`,
      title: tpl.title,
      description: tpl.description || tpl.subtitle || '',
      category: 'motion-3d',
      tags: normalizeHtmlTags(['motion', 'hyperframes', ...(tpl.tags ?? [])]),
      sourceKind: 'motion-template',
      deploymentMode: 'builtin',
      shareUrl: rawPreview,
      previewUrl: rawPreview,
      ...(previewVideoUrl ? { previewVideoUrl } : {}),
      coverUrl,
      authorId: `motion-${authorName.replace(/[^a-z0-9_-]/gi, '').toLowerCase() || 'studio'}`,
      authorName,
      authorHandle: `@${authorName.replace(/[^a-z0-9_-]/gi, '').toLowerCase() || 'openmotion'}`,
      visibility: 'public',
      moderationStatus: h % 4 === 0 ? 'featured' : 'approved',
      allowRemix: true,
      remixTarget: {
        studio: 'motion',
        mode: 'motion',
        templateId: tpl.id,
        prompt: `Create an editable HTML motion composition based on "${tpl.title}".`,
      },
      qualityScore: 74 + (h % 18),
      createdAt,
      updatedAt: createdAt,
      publishedAt: createdAt,
      stats: (() => {
        const tierBonus = h % 4 === 0 ? 480 + ((h >>> 6) % 1200) : 0;
        const likes = 150 + (h % 490) + tierBonus;
        const views = Math.max(110 + (h % 620), Math.round(likes * (2.7 + ((h >>> 9) % 25) / 10)));
        return {
          views,
          plays: Math.round(views * 0.55),
          likes,
          remixes: 3 + (h % 16),
          comments: h % 5,
          shares: 2 + (h % 14),
          reactions: {
            fire: 22 + (h % 84),
            love: 18 + ((h >>> 5) % 72),
          },
        };
      })(),
    });
  }
  return result;
}

type OpenSourceHtmlSeed = {
  id: string;
  title: string;
  zhTitle: string;
  description: string;
  zhDescription: string;
  category: HtmlCommunityCategory;
  tags: string[];
  url: string;
  repoUrl: string;
  license: string;
  authorName: string;
  authorHandle: string;
  stars: number;
};

const OPEN_SOURCE_HTML_SHOWCASE: readonly OpenSourceHtmlSeed[] = [
  {
    id: 'webgl-fluid-simulation',
    title: 'WebGL Fluid Simulation',
    zhTitle: 'WebGL 流体物理模拟',
    description: 'Real-time GPU fluid dynamics in pure HTML5 Canvas and WebGL shaders. Drag to swirl colorful smoke, tune curl, bloom, and sunrays live in your browser.',
    zhDescription: '基于纯 HTML5 Canvas 与 WebGL 着色器的实时流体模拟，支持手势搅动烟雾、调节涡流与辉光效果。',
    category: 'motion-3d',
    tags: ['webgl', 'fluid', 'shader', 'canvas', 'open-source'],
    url: 'https://paveldogreat.github.io/WebGL-Fluid-Simulation/',
    repoUrl: 'https://github.com/PavelDoGreat/WebGL-Fluid-Simulation',
    license: 'MIT',
    authorName: 'Pavel Dobryakov',
    authorHandle: '@PavelDoGreat',
    stars: 21500,
  },
  {
    id: 'excalidraw-whiteboard',
    title: 'Excalidraw Virtual Whiteboard',
    zhTitle: 'Excalidraw 手绘风格白板',
    description: 'Open-source browser whiteboard for sketching hand-drawn architecture diagrams, wireframes, and product flows with zero sign-up.',
    zhDescription: '开源浏览器手绘白板工具，支持免登录绘制架构图、线框原型和流程图。',
    category: 'tools-dashboards',
    tags: ['whiteboard', 'diagram', 'wireframe', 'canvas', 'open-source'],
    url: 'https://excalidraw.com/',
    repoUrl: 'https://github.com/excalidraw/excalidraw',
    license: 'MIT',
    authorName: 'Excalidraw Team',
    authorHandle: '@excalidraw',
    stars: 137900,
  },
  {
    id: 'mermaid-live-editor',
    title: 'Mermaid Live Diagram Editor',
    zhTitle: 'Mermaid 实时图表编辑器',
    description: 'Interactive HTML diagramming tool that turns Markdown-like text into flowcharts, sequence diagrams, Gantt charts, and ER diagrams in real time.',
    zhDescription: '实时将文本语法渲染为流程图、时序图、甘特图和架构图的开源网页工具。',
    category: 'tools-dashboards',
    tags: ['mermaid', 'diagram', 'flowchart', 'markdown', 'open-source'],
    url: 'https://mermaid.live/',
    repoUrl: 'https://github.com/mermaid-js/mermaid-live-editor',
    license: 'MIT',
    authorName: 'Mermaid JS',
    authorHandle: '@mermaid-js',
    stars: 5800,
  },
  {
    id: 'evolution-of-trust',
    title: 'The Evolution of Trust',
    zhTitle: '信任的进化：交互式博弈论指南',
    description: 'An interactive HTML essay on game theory by Nicky Case. Play through iterated prisoner dilemmas to discover how trust evolves and breaks down.',
    zhDescription: 'Nicky Case 创作的经典交互式博弈论科普网页，通过可玩实验解释信任如何建立与瓦解。',
    category: 'decks-reports',
    tags: ['interactive-essay', 'game-theory', 'storytelling', 'education', 'open-source'],
    url: 'https://ncase.me/trust/',
    repoUrl: 'https://github.com/ncase/trust',
    license: 'CC0-1.0',
    authorName: 'Nicky Case',
    authorHandle: '@ncase',
    stars: 6200,
  },
  {
    id: 'reveal-js-deck',
    title: 'Reveal.js Interactive HTML Presentation',
    zhTitle: 'Reveal.js 开源 HTML 幻灯片演示',
    description: 'The classic open-source HTML presentation deck with nested vertical slides, live code highlighting, math typesetting, and overview mode.',
    zhDescription: '经典的开源 HTML 演示文稿框架，支持二维分页、代码高亮、数学公式与全览模式。',
    category: 'decks-reports',
    tags: ['slides', 'presentation', 'deck', 'html-deck', 'open-source'],
    url: 'https://revealjs.com/demo/',
    repoUrl: 'https://github.com/hakimel/reveal.js',
    license: 'MIT',
    authorName: 'Hakim El Hattab',
    authorHandle: '@hakimel',
    stars: 68500,
  },
  {
    id: 'academic-project-page',
    title: 'Academic Research Paper HTML Template',
    zhTitle: '学术论文交互展示页模板',
    description: 'Clean responsive HTML project page template widely used for AI & vision research papers, featuring video carousels, BibTeX copy, and interactive figures.',
    zhDescription: 'AI 与计算机视觉论文常用的开源 HTML 展示页模板，内置视频轮播、交互图表与 BibTeX 复制。',
    category: 'decks-reports',
    tags: ['academic', 'paper', 'research', 'landing-page', 'open-source'],
    url: 'https://eliahuhorwitz.github.io/Academic-project-page-template/',
    repoUrl: 'https://github.com/eliahuhorwitz/Academic-project-page-template',
    license: 'CC-BY-SA-4.0',
    authorName: 'Eliahu Horwitz',
    authorHandle: '@eliahuhorwitz',
    stars: 5400,
  },
  {
    id: 'ubuntu-web-desktop',
    title: 'Ubuntu Web Desktop Simulation',
    zhTitle: '浏览器版 Ubuntu 桌面模拟',
    description: 'Interactive web recreation of the Ubuntu 20.04 desktop complete with draggable windows, terminal emulator, calculator, and settings apps.',
    zhDescription: '在浏览器中完整还原 Ubuntu 桌面环境，内置可拖拽窗口、终端模拟器和计算器等应用。',
    category: 'web-apps',
    tags: ['desktop', 'ubuntu', 'simulation', 'ui-prototype', 'open-source'],
    url: 'https://vivek9patel.github.io/',
    repoUrl: 'https://github.com/vivek9patel/vivek9patel.github.io',
    license: 'MIT',
    authorName: 'Vivek Patel',
    authorHandle: '@vivek9patel',
    stars: 4300,
  },
  {
    id: 'book-of-shaders',
    title: 'The Book of Shaders Live GLSL Lab',
    zhTitle: 'The Book of Shaders 实时着色器实验页',
    description: 'Interactive HTML guide to fragment shaders with embedded live-editable GLSL canvases that recompile on every keystroke.',
    zhDescription: '交互式片段着色器教程，页面内嵌实时可编辑的 GLSL 画布，修改代码即时生效。',
    category: 'motion-3d',
    tags: ['glsl', 'shaders', 'creative-coding', 'webgl', 'open-source'],
    url: 'https://thebookofshaders.com/',
    repoUrl: 'https://github.com/patriciogonzalezvivo/thebookofshaders',
    license: 'MIT',
    authorName: 'Patricio Gonzalez Vivo',
    authorHandle: '@patriciogonzalezvivo',
    stars: 6700,
  },
  {
    id: 'canvas-gauges-dashboard',
    title: 'HTML5 Canvas Gauges & Telemetry Widgets',
    zhTitle: 'HTML5 Canvas 仪表盘组件库',
    description: 'Zero-dependency HTML5 Canvas radial and linear gauges built for real-time IoT telemetry, speedometers, and engineering dashboards.',
    zhDescription: '零依赖纯 HTML5 Canvas 圆形与线性仪表盘组件，适用于 IoT 遥测与数据监控面板。',
    category: 'tools-dashboards',
    tags: ['dashboard', 'gauges', 'telemetry', 'canvas', 'open-source'],
    url: 'https://canvas-gauges.com/',
    repoUrl: 'https://github.com/Mikhus/canvas-gauges',
    license: 'MIT',
    authorName: 'Mykhailo Stadnyk',
    authorHandle: '@Mikhus',
    stars: 1600,
  },
  {
    id: 'canvas-nest-particles',
    title: 'Canvas-Nest Interactive Particle Mesh',
    zhTitle: 'Canvas-Nest 交互式粒子连线网',
    description: 'Lightweight zero-dependency HTML5 Canvas particle constellation that reacts smoothly to cursor movement.',
    zhDescription: '轻量零依赖的 HTML5 Canvas 粒子连线特效，随鼠标移动产生实时引力交互。',
    category: 'motion-3d',
    tags: ['particles', 'canvas', 'animation', 'background', 'open-source'],
    url: 'https://git.hust.cc/canvas-nest.js/',
    repoUrl: 'https://github.com/hustcc/canvas-nest.js',
    license: 'MIT',
    authorName: 'hustcc',
    authorHandle: '@hustcc',
    stars: 4300,
  },
  {
    id: 'lemo-opuscar-code-films',
    title: 'Lemo Opuscar — 99 Film Styles in Code',
    zhTitle: 'Lemo Opuscar：99 种代码生成的电影风格',
    description: 'Open-source showcase of 99 programmatic film styles and demo scenes authored purely in HTML/CSS/JS code without a video model.',
    zhDescription: '完全由代码编写的 99 种电影视觉风格与演示短片工具箱，不依赖视频模型即可在浏览器实时播放。',
    category: 'motion-3d',
    tags: ['generative-film', 'motion', 'code-art', 'claude-code', 'open-source'],
    url: 'https://lemomo-ai.github.io/lemo-opuscar/',
    repoUrl: 'https://github.com/lemomo-ai/lemo-opuscar',
    license: 'Open Source',
    authorName: 'Lemomo',
    authorHandle: '@lemomo-ai',
    stars: 32600,
  },
  {
    id: 'original-2048-html',
    title: '2048 — Original HTML5 Puzzle',
    zhTitle: '2048 原版开源 HTML5 益智游戏',
    description: 'Gabriele Cirulli’s iconic open-source 2048 sliding-tile puzzle built with clean vanilla HTML, CSS, and JavaScript.',
    zhDescription: 'Gabriele Cirulli 使用原生 HTML/CSS/JS 开发的经典 2048 开源数字益智游戏。',
    category: 'games',
    tags: ['2048', 'puzzle', 'vanilla-js', 'classic', 'open-source'],
    url: 'https://gabrielecirulli.github.io/2048/',
    repoUrl: 'https://github.com/gabrielecirulli/2048',
    license: 'MIT',
    authorName: 'Gabriele Cirulli',
    authorHandle: '@gabrielecirulli',
    stars: 12900,
  },
];

function loadOpenSourceHtmlShowcaseItems(): HtmlCommunityItem[] {
  return OPEN_SOURCE_HTML_SHOWCASE.map((entry, idx) => {
    const publishedAt = 1_765_000_000_000 - idx * 86_400_000;
    const studioMode = entry.category === 'games' ? 'game' : entry.category === 'motion-3d' ? 'motion' : 'design';
    const repoSlugMatch = /^https:\/\/github\.com\/([^/]+\/[^/]+)/i.exec(entry.repoUrl);
    const coverUrl = repoSlugMatch
      ? `https://opengraph.githubassets.com/1/${repoSlugMatch[1]}`
      : null;
    return {
      id: `oss-${entry.id}`,
      slug: `oss-${entry.id}`,
      title: entry.title,
      description: entry.description,
      category: entry.category,
      tags: normalizeHtmlTags(entry.tags),
      sourceKind: 'open-source',
      deploymentMode: 'builtin',
      shareUrl: entry.url,
      previewUrl: entry.url,
      coverUrl,
      sourceRepoUrl: entry.repoUrl,
      sourceLicense: entry.license,
      authorId: `github-${entry.authorHandle.replace(/^@/, '').toLowerCase()}`,
      authorName: entry.authorName,
      authorHandle: entry.authorHandle,
      visibility: 'public',
      moderationStatus: 'featured',
      allowRemix: true,
      remixTarget: {
        studio: studioMode,
        mode: studioMode,
        prompt: `Create an original interactive HTML ${entry.category} inspired by "${entry.title}" (${entry.repoUrl}): ${entry.description}`,
      },
      qualityScore: 95,
      createdAt: publishedAt,
      updatedAt: publishedAt,
      publishedAt,
      stats: {
        views: entry.stars,
        plays: Math.round(entry.stars * 0.45),
        likes: Math.round(entry.stars * 0.12),
        remixes: Math.max(8, Math.round(entry.stars * 0.005)),
        comments: 0,
        shares: Math.max(5, Math.round(entry.stars * 0.008)),
        reactions: {},
      },
      i18n: {
        'zh-CN': {
          title: entry.zhTitle,
          description: entry.zhDescription,
        },
      },
    };
  });
}

/**
 * Loads the seeded initial HTML community corpus directly from existing built-in
 * game templates, curated showcase games, design HTML templates, and motion templates.
 */
export async function loadSeededHtmlCommunityCatalog(): Promise<HtmlCommunityItem[]> {
  const now = Date.now();
  if (cachedCatalog && cachedCatalog.expiresAt > now) {
    return cachedCatalog.items;
  }
  const [games, curated, design, motion, openSource] = await Promise.all([
    loadGameTemplateItems(80),
    Promise.resolve(loadCuratedGameShowcaseItems()),
    Promise.resolve(loadDesignTemplateItems()),
    Promise.resolve(loadMotionTemplateItems(24)),
    Promise.resolve(loadOpenSourceHtmlShowcaseItems()),
  ]);
  const items = [...openSource, ...curated, ...design, ...games, ...motion];
  cachedCatalog = { expiresAt: now + CACHE_TTL_MS, items };
  return items;
}

export function clearSeededHtmlCommunityCatalogCache(): void {
  cachedCatalog = null;
}
