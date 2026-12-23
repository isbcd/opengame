// Keep the native downloader's protocol restrictions on every alternative. Bilibili
// and other DASH sites may publish only a portrait stream or non-M4A audio.
const avc = 'bestvideo[ext=mp4][vcodec^=avc]';
const mp4 = 'bestvideo[ext=mp4][vcodec!^=av01]';
const portrait = '[width<=1080][height<=1920]';
const height = '[height<=1080]';
const audio = '+bestaudio[ext=m4a]';
export const platformFormats = '(' + [
  avc + height + audio, avc + portrait + audio, 'best[ext=mp4][vcodec^=avc]',
  mp4 + height + audio, mp4 + portrait + audio, 'best[ext=mp4]',
  avc + height + '+bestaudio', avc + portrait + '+bestaudio', 'best',
].join('/') + ')[protocol~="^(https?|m3u8_native|http_dash_segments)$"]';

// Extract only a controlled category. Upstream text can include signed media
// URLs and unrelated warnings about restricted high-resolution formats.
export function platformFailure(stderr: string) {
  const reason = stderr.trim().split(/^ERROR:\s*/im).at(-1) ?? '';
  if (/HTTP Error (?:401|403|412|418|429|451)\b|(?:code|error|bilibili said)\s*[:=]?\s*-(?:352|412)\b|访问过于频繁|风控|请求被拦截/i.test(reason) ||
      /login required|log in|sign in|cookies|private video|too many requests|rate[- ]?limit|guest token|nsfw|age[- ]?restricted|protected tweets|authentication|unable to extract.*(?:twitter|x\.com)/i.test(reason)) {
    return 'VIDEO_RESTRICTED';
  }
  if (/unsupported url/i.test(reason)) return 'VIDEO_UNSUPPORTED';
  if (/requested format is not available|no (?:video )?formats? (?:found|available)/i.test(reason)) return 'VIDEO_FORMAT_UNAVAILABLE';
  if (/timed out|timeout|HTTP Error (?:408|504|524)\b/i.test(reason)) return 'DOWNLOAD_TIMEOUT';
  if (/postprocessing:|ffmpeg (?:failed|not found)/i.test(reason)) return 'MEDIA_PROCESSING_FAILED';
  if (/no video could be found|video (?:is )?not found|deleted|suspended|does not exist|HTTP Error (?:404|410)\b|status.*unavailable/i.test(reason)) {
    return 'VIDEO_GONE';
  }
  if (/HTTP Error 5\d\d\b|unable to download (?:webpage|api page)|connection (?:refused|reset|aborted)|remote end closed|name resolution|network is unreachable|certificate verify failed|proxyerror|tunnel connection failed/i.test(reason)) {
    return 'VIDEO_NETWORK_ERROR';
  }
  return 'DOWNLOAD_FAILED';
}
