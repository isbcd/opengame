import { socialTestLane } from '../utils/storyboardPreviewEnabled';
import type { SuperAgentHandoffPayload } from '../../../shared/capability-hub';

type DevPreview = {
  id: string;
  title: string;
  poster: string;
  previewVideo: string;
  brief: string;
};

export function prepareSocialPreview(preview: DevPreview) {
  const { id, title, poster, previewVideo, brief } = preview;
  const card = {
    id, poster, previewVideo, aspect: '9:16', category: 'social',
    titleZh: title, titleEn: 'Surprise Unboxing',
    sceneZh: '暮色星星派对', sceneEn: 'Twilight Star Party',
  };
  function draft(idea: string, zh: boolean): SuperAgentHandoffPayload {
    const label = zh ? card.titleZh : card.titleEn;
    const prompt = zh
      ? '请用我上传的宠物照，复刻「意外开箱」竖屏短片。'
      : 'Recreate Surprise Unboxing with my pet photo as a vertical video.';
    const direction = zh
      ? '「暮色星星派对」默认分镜。缺图时只提醒我上传一张清晰的宠物照。有图时以我的创意为准，保留从货台滑落到开盖的连续动作。照片只作为角色参考，不做首帧或尾帧。先核验通道是否支持独立主体参考，支持时只绑定一张原图。仅在明确不支持独立参考、可文生视频且能看懂原图时，按照片的主体特征转写并说明相似度有限。否则在提交前换到已验证支持独立参考的通道，遵守用户指定的模型和预算。一次生成 13 秒 9:16 原声短片，保留原片，不做后期。若只要求预览则仅返回文字。'
      : 'Twilight Star Party storyboard. If the pet photo is missing, ask for it first. Follow my creative changes while keeping the continuous fall and reveal. Use the photo for character identity only, never as frame one. Never use an end frame. Verify independent subject reference support before binding the single photo. Only if unavailable and you can see the photo and use text-to-video, describe the pet and disclose approximate likeness. Otherwise select a verified reference channel before submission, respecting locked models and budget. Generate one 13-second 9:16 video with original audio in one take. Keep the raw output. For a preview request, return text only.';
    return {
      prompt: [prompt, idea.trim()].filter(Boolean).join('\n'),
      title: label, newChat: false, autoSend: false, interactionTrack: 'direct',
      storyboard: {
        title: label + ' · ' + (zh ? card.sceneZh : card.sceneEn),
        text: direction + '\n' + brief,
      },
    };
  }
  return { card, draft };
}

export async function loadSocialPreview(signal: AbortSignal) {
  const endpoint = socialTestLane ? '/motion-api/social-template-preview' : '/__dev-social-preview';
  const res = await fetch(endpoint, { signal, cache: 'no-store', redirect: 'error' });
  if (!res.ok) throw new Error('Social preview unavailable');
  return prepareSocialPreview(await res.json());
}
