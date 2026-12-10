import { sceneExamples, type SceneExample } from './sceneShowcase';
import sofaCutout from './scene-art/sofa-cutout.webp';
import sofaEdit from './scene-art/sofa-edit.webp';
import sofaRelight from './scene-art/sofa-relight.webp';
import imageCuratedTrench from './scene-art/image-curated-trench.webp';
import imageCuratedPowder from './scene-art/image-curated-powder.webp';
import imageCuratedMonolith from './scene-art/image-curated-monolith.webp';
import imageCuratedFencers from './scene-art/image-curated-fencers.webp';
import imageCuratedCameras from './scene-art/image-curated-cameras.webp';

// Guidance for the image page's capabilities: the hover guide on each capability tab and the "Try:" examples under the
// composer. Titles, descriptions and example prompts reuse the scene guide copy, so they share its translations.

export interface CuratedImageIdea extends SceneExample {
  readonly tag: string;
  readonly spec: string;
}

export const atelierImageIdeas: readonly [CuratedImageIdea, ...CuratedImageIdea[]] = [
  {
    title: 'Fire escape emerald trench',
    tag: '35mm Cinema',
    spec: '16:9 · 2K',
    prompt: 'A dramatic low-angle 35mm film portrait of a young East Asian woman on a wet iron fire escape at night in an avant-garde geometric trench coat, deep emerald ambient lighting and warm amber key beam.',
    poster: imageCuratedTrench,
    posterAspect: 16 / 9,
    posterPosition: 'center 18%',
  },
  {
    title: 'Exploding gold powder stage',
    tag: 'Kinetic Motion',
    spec: '1:1 · 2K',
    prompt: 'A performer standing on a pitch-black stage with arms outstretched inside an exploding cloud of fine golden dust illuminated by one diagonal warm spotlight beam, high-contrast chiaroscuro frozen with fast shutter.',
    poster: imageCuratedPowder,
    posterAspect: 1,
    posterPosition: 'center center',
  },
  {
    title: 'Monolith over misty ocean',
    tag: 'Architecture',
    spec: '1:1 · 2K',
    prompt: 'A monolithic brutalist concrete block hovering above a calm misty dark ocean, warm glowing glass interior cutout and cantilevered deck with a tiny silhouetted figure, hyper-minimalist architectural composition.',
    poster: imageCuratedMonolith,
    posterAspect: 1,
    posterPosition: 'center center',
  },
  {
    title: 'Prismatic magenta fencers',
    tag: 'Prismatic Light',
    spec: '2:3 · 2K',
    prompt: 'Two white-clad fencers dueling in thick fog washed in deep magenta light, an intense white backlight piercing between them and casting iridescent rainbow lens flares across the foreground.',
    poster: imageCuratedFencers,
    posterAspect: 2 / 3,
    posterPosition: 'center center',
  },
  {
    title: 'Suspended silver cameras',
    tag: 'Industrial Design',
    spec: '2:3 · 2K',
    prompt: 'Two brushed silver compact digital cameras suspended by thin black cords against a dark seamless studio backdrop, front and side profile views showing extended black zoom lenses and soft metallic highlights.',
    poster: imageCuratedCameras,
    posterAspect: 2 / 3,
    posterPosition: 'center center',
  },
];

export type ImageGuideSceneId = 'text-to-image' | 'image-edit' | 'remove-background' | 'image-blend' | 'relight';
export type ImageGuideRequirement = 'No image needed' | 'Needs 1 image' | 'Needs 2–5 images';

export interface ImageCapabilityGuide {
  readonly poster: string;
  readonly posterPosition?: string;
  readonly title: string;
  readonly description: string;
  readonly requirement: ImageGuideRequirement;
  /** The example prompt the guide's action fills into the composer. */
  readonly example: string;
}

export const imageCapabilityGuides: Readonly<Record<ImageGuideSceneId, ImageCapabilityGuide>> = {
  'text-to-image': {
    poster: atelierImageIdeas[0].poster,
    posterPosition: atelierImageIdeas[0].posterPosition,
    title: 'Create image',
    description: 'Describe a scene, subject, mood, or style and bring it to life',
    requirement: 'No image needed',
    example: atelierImageIdeas[0].prompt,
  },
  'image-edit': {
    poster: sofaEdit,
    title: 'Edit images with ease',
    description: 'Upload an image and describe what to change, from small details to the whole scene.',
    requirement: 'Needs 1 image',
    example: sceneExamples['image-edit'][0].prompt,
  },
  'remove-background': {
    poster: sofaCutout,
    title: 'Remove the background in one click',
    description: 'For images with multiple subjects, describe what to keep, for example “Keep the sofa and coffee table.”',
    requirement: 'Needs 1 image',
    example: sceneExamples['remove-background'][0].prompt,
  },
  'image-blend': {
    poster: sceneExamples['image-blend'][0].poster,
    title: 'Image blend',
    description: 'Add 2 to 5 images, then describe how to combine them (for example, “Place the subject from Image 1 into the scene from Image 2”).',
    requirement: 'Needs 2–5 images',
    example: sceneExamples['image-blend'][0].prompt,
  },
  relight: {
    poster: sofaRelight,
    title: 'Relight with flexible lighting controls',
    description: 'Adjust light direction, color temperature, and mood to make any photo look its best.',
    requirement: 'Needs 1 image',
    example: sceneExamples.relight[0].prompt,
  },
};

export function imageCapabilityGuide(sceneId: string): ImageCapabilityGuide | undefined {
  return (imageCapabilityGuides as Record<string, ImageCapabilityGuide | undefined>)[sceneId];
}

/** Up to three example prompts shown as "Try:" chips under the image composer. */
export function imageTryExamples(sceneId: string): readonly SceneExample[] {
  if (sceneId === 'text-to-image') return atelierImageIdeas.slice(0, 3);
  if (!imageCapabilityGuide(sceneId)) return [];
  return ((sceneExamples as Record<string, readonly SceneExample[] | undefined>)[sceneId] ?? []).slice(0, 3);
}
