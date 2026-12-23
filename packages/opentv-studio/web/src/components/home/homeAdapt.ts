import type { AspectRatio } from '@shared/types';
import { classifyVideoLink, extractFirstUrl, storyLimits, validateVideo } from '../remake/adapt-input.ts';
import type { AnalyzeReferenceRequest } from '../../api/remake';

export const isScript = (file: File) => /\.(txt|md|markdown|fountain)$/i.test(file.name);

export function detectReference(prompt: string, files: File[]) {
  const url = extractFirstUrl(prompt);
  const link = classifyVideoLink(prompt, 'platform').link;
  const direction = url ? prompt.replace(/https?:\/\/[^\s"'<>，。；！）】]+/i, '').trim() : prompt.trim();
  const file = files.length === 1 ? files[0] : undefined;
  const single = file ? !url && (isScript(file) || !validateVideo(file)) : !files.length && !!link;
  // Keep the route stable while the creator types their instructions.
  return { url, link, direction, auto: single };
}

export async function adaptationInput(prompt: string, files: File[], ratio: AspectRatio) {
  const { url, direction } = detectReference(prompt, files);
  if (files.length > 1 || (files.length && url) || (prompt.match(/https?:\/\//gi)?.length ?? 0) > 1) return null;
  const input: AnalyzeReferenceRequest = {};
  if (url) input.videoUrl = url;
  else if (files.length && !isScript(files[0])) {
    if (validateVideo(files[0])) return null;
    input.videoFile = files[0];
  } else {
    const story = files.length ? (await files[0].text()).trim() : prompt.trim();
    if (story.length < storyLimits.min || story.length > storyLimits.max) return null;
    input.storyText = story;
    if (files.length) input.title = files[0].name.replace(/\.[^.]+$/, '');
    if (ratio === '9:16' || ratio === '16:9' || ratio === '1:1') input.aspectRatio = ratio;
  }
  return { input, direction: files.length || url ? direction : '' };
}
