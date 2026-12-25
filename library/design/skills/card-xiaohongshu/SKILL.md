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

- 交付可横滑的 3:4 卡片，滚动后吸附到一张。首屏显示当前页与总数，桌面端可点按切换。逐张检查末页能到达。
- 用户指定的张数包含封面。按原文先确定每张的标题与一个核心信息。保留数字、步骤和顺序。没有作者、日期、功效或促销条件就不补写。末页优先放最后一个要点。
- 手机预览按容器实际宽度排版，正文与步骤用 `max(16px, 1rem)` 或更大字号，说明至少 14 像素。用手机实际显示字号验收，别让窄屏规则覆盖下限。1080×1440 是导出尺寸。固定画布整体缩小会让手机文字不可读。空间不足先删装饰、精简重复文字，只有张数未指定时才拆页。
- 用同一套配色、对齐和字号建立系列感。封面用一句具体结论，内页可用步骤、局部放大或并排对比。商品图片沿用用户给的原图，标注放在商品外侧。
- 验收时看 360 像素窄屏与桌面，检查正文实际显示大小、段落裁切和翻页操作。若用户要逐张图片，需核对独立文件的数量和尺寸再承诺导出。页面可翻看只代表预览成功。
