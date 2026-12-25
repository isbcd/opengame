---
name: card-xiaohongshu
zh_name: "小红书图文卡片"
en_name: "Xiaohongshu Card"
emoji: "📱"
description: "Xiaohongshu-style knowledge cards, arranged as a swipeable multi-card carousel."
zh_description: "小红书风格知识卡片, 多张联排可滑动浏览"
en_description: "Xiaohongshu-style knowledge cards, arranged as a swipeable multi-card carousel."
category: card
scenario: marketing
aspect_hint: "1080×1440 (3:4)"
featured: 24
tags: ["xhs", "小红书", "carousel", "图文"]
example_id: sample-xhs-ai-habits
example_name: "小红书图文卡 · AI 工具习惯"
example_format: markdown
example_tagline: "7 张连排, 莫兰迪渐变"
example_desc: "干货卡片合集, 适合截图发小红书 / 朋友圈"
od:
  mode: prototype
  surface: web
  platform: desktop
  scenario: marketing
  upstream: "https://github.com/nexu-io/html-anything"
  preview:
    type: html
    entry: index.html
    reload: debounce-100
  design_system:
    requires: false
  example_prompt: "Use the Xiaohongshu Card template to turn my content into a Xiaohongshu-style swipeable knowledge-card carousel. Preserve the template's visual signature, use real content and data, and avoid lorem ipsum or placeholder images."
  example_prompt_i18n:
    zh-CN: "用「小红书图文卡片」模板把我的内容做成一份「小红书风格知识卡片, 多张联排可滑动浏览」。保持模板的视觉签名，使用真实内容和数据，避免 lorem ipsum 和占位图片。"
---

## 小红书图文卡片

- 张数含封面。每张承接原文一个要点，保留数字、步骤和顺序，末页放最后一个要点。不要补写清单项目、作者、日期、功效或促销条件。
- 手机每屏居中展示一张 3:4 卡片，能滑到末页。桌面支持点击切换，首屏有页码与总数。卡内正文与步骤至少 16px，说明至少 14px。1080×1440 仅用于导出，预览禁止整体缩小固定画布。
- 让卡组自己横滑。用下列结构作起点，换视觉和内容。不要让外层网格按所有卡片的总宽度撑开，导致首张落在屏幕外。使用网格时单列用 `minmax(0,1fr)`，中间容器都设 `min-width:0`。

```css
* { box-sizing:border-box }
body { margin:0 }
.deck { width:min(100%,520px); min-width:0; margin:auto; display:flex;
  overflow-x:auto; scroll-snap-type:x mandatory; }
.card { flex:0 0 100%; min-width:0; aspect-ratio:3/4; scroll-snap-align:start }
```

- 在 360px 宽和桌面检查首张、翻页和末张。只有卡组可横滚，页面宽度不超过视口，正文无截断。放不下时先删装饰和重复文字。逐张图片须核对实际文件，不能把可滑动页面当成已导出图片。
