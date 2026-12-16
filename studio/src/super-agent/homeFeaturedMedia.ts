import type { ModelHubId } from '../motion/modelHubMeta';

declare const __MODEL_HUB_PREVIEW_URLS__: Record<string, string>;

export type HomeFeaturedImage = {
  id: string;
  hubId: ModelHubId;
  poster: string;
  posterPosition?: string;
  aspectRatio: number;
  prompt: string;
  title?: string;
  titleEn?: string;
  titleZh?: string;
};

export type HomeFeaturedVideo = {
  id: string;
  title: string;
  poster: string;
  video: string;
  aspectRatio: number;
  durationSec: number;
  prompt: string;
};

/**
 * Curated subset of community image templates shown in the Create home gallery.
 * Kept detached from the full ModelHub catalogs so cold `/` does not bundle
 * hundreds of kilobytes of off-route showcase data. Verified for parity in
 * `HomeTemplateGallery.test.tsx`.
 */
export const HOME_FEATURED_IMAGES: readonly HomeFeaturedImage[] = [
  {
    id: 'gi-11',
    hubId: 'gpt-image-2-6',
    title: 'Luminous Translucent Koi Macro Art',
    poster: __MODEL_HUB_PREVIEW_URLS__['hub-gi-11.webp'],
    aspectRatio: 1,
    prompt: 'Luminous Translucent Koi Macro Art, ultra-detailed cinematic lighting, 8k high-aesthetic editorial artwork.',
  },
  {
    id: 'nb3-059',
    hubId: 'nano-banana-3',
    titleEn: 'Swiss Red Cable-Car Visor Couture',
    titleZh: '高定 · 复古车',
    poster: 'https://banana3.live/showcase/aesthetic/nb3-059.webp',
    posterPosition: '50% 12%',
    aspectRatio: 1,
    prompt: "Square album cover, 1:1. Photorealistic high-end couture fashion editorial photograph, dark luxury, cinematic, surreal but real, shot in a studio on medium format. Not an illustration, not a drawing. Instantly readable at small size, no text, no logos, no flowers.\n\nFixed mood: one model, one strong silhouette, one dominant colour that floods the whole frame (backdrop, light and part of the styling); everything else black, white, silver or skin. Dramatic light: one hard key light, deep shadows, a crisp rim light. The eyes are closed or hidden.\n\nFixed signature: headphones are always present, but reinvented as part of the couture; somewhere a touch of black-and-white op-art pattern.\n\nSong idea: the steepest cable car in the world, pulling her up toward the summit.\nCouture concept: she is suspended from the cable: dozens of fine taut steel cables run from her shoulders and high collar up out of the top of the frame, as if the whole figure is being lifted to the summit; a sculptural black coat with sharp shoulders.\nFace: the upper half of her face hidden behind a sleek mirrored silver visor shaped like the panoramic window of a cable car cabin, reflecting snowy peaks; lips deep red.\nPose and gesture: frontal, chin lifted, both hands raised to chest height with long fingers spread gently, gloved in black leather, as if feeling the climb.\nHeadpiece: none besides the visor; her sleek black hair pulled back tightly.\nHeadphones: built into the visor as two glossy silver cable-car pulley wheels over the ears, one with a black-and-white op-art spiral face.\nFraming: half body, centred, filling about 70% of the frame.\nDominant colour: Swiss red #E30613, a deep seamless red backdrop darker toward the edges, red light spilling over the steel cables.",
  },
  {
    id: 'gi-16',
    hubId: 'gpt-image-2-6',
    title: 'Needle-Felt Space Cat Rocket Stop-Motion',
    poster: __MODEL_HUB_PREVIEW_URLS__['hub-gi-16.webp'],
    aspectRatio: 16 / 9,
    prompt: 'Handcrafted wool needle-felt stop-motion diorama: a space-helmeted cat piloting a colorful stitched rocket blasting fluffy orange-and-blue felt clouds across a deep navy starry sky.',
  },
  {
    id: 'nb3-044',
    hubId: 'nano-banana-3',
    titleEn: 'Yellow Vintage Coupe on Sun-Drenched Coastal Highway',
    titleZh: '阳光海岸公路黄色复古跑车',
    poster: 'https://banana3.live/showcase/aesthetic/nb3-044.webp',
    posterPosition: '50% 75%',
    aspectRatio: 1,
    prompt: 'bright yellow vintage sports coupe speeding alongside a silver semi-truck and chrome tanker trailer, sun-drenched coastal highway, 35mm cinematic tracking shot, heavy motion blur on asphalt, blurred ocean background, 1970s film aesthetic',
  },
  {
    id: 'gi-28',
    hubId: 'gpt-image-2-6',
    title: 'Torn-Paper Collage Avant-Garde Portrait',
    poster: __MODEL_HUB_PREVIEW_URLS__['hub-gi-28.webp'],
    aspectRatio: 4 / 3,
    prompt: 'Avant-garde mixed-media editorial art: crisp photographic portrait torn in horizontal strips and layered with bold ink spiral textures.',
  },
  {
    id: 'nb3-211',
    hubId: 'nano-banana-3',
    titleEn: 'Freediver Piercing Swirling Silver Bait-Ball Tunnel',
    titleZh: '深海蓝调潜水者视觉',
    poster: 'https://banana3.live/showcase/aesthetic/nb3-211.webp',
    aspectRatio: 1,
    prompt: 'massive swirling bait ball of silver fish forming a dark tunnel, silhouetted freediver with long fins swimming through a bright sunlit opening, deep ocean blue water',
  },
  {
    id: 'gi-12',
    hubId: 'gpt-image-2-6',
    title: 'High-Fashion Dreamy Dusk Portrait',
    poster: __MODEL_HUB_PREVIEW_URLS__['hub-gi-12.webp'],
    posterPosition: '50% 24%',
    aspectRatio: 9 / 16,
    prompt: 'Photorealistic high-fashion full-body editorial portrait in a dark-toned dreamy hazy twilight atmosphere, dramatic rim lighting and 35mm film grain.',
  },
  {
    id: 'nb3-018',
    hubId: 'nano-banana-3',
    titleEn: 'Volcanic Fissure Floating Basalt Reader',
    titleZh: '火山裂缝浮空玄武岩阅读者',
    poster: 'https://banana3.live/showcase/aesthetic/nb3-018.webp',
    aspectRatio: 1.78,
    prompt: 'A sweeping ultra-wide aerial drone shot captures a dramatic volcanic valley featuring a central, fiery stream of molten lava with four floating, dark basalt volcanic rocks suspended above the glowing fissure. At the center of the scene, a young woman, who is at least 20 years old, in a flowing white dress—its fabric opaque and soft, delicately billowing with motion—effortlessly steps between two central floating rocks while lowering her gaze to read an open book. The valley walls are jagged, weathered, and carbon-black, displaying flecks of glowing orange where the lava reflects off rough, obsidian-coated stone. Volcanic fumes and haze waft above the glowing stream, creating soft, diffuse atmospheric dispersion and subtle volumetric light rays as late-afternoon sunlight filters in from the opposite side of the valley. The dominant colors are intense lava orange, deep obsidian black, and muted grays, with the woman’s pure white dress and pale book pages creating a striking contrast. The composition features strong leading lines and dynamic placement of the floating rocks through the center of the frame, captured from a visually arresting high, top-down perspective with deep focus and classic Kodak Vision 350D film grain. The image exhibits wide dynamic range, subtle color grading, and the dreamy, textured artifacting typical of a cinematic film grab, imparting a sense of mystery, adventure, and delicate composure in an overwhelmingly powerful natural setting.',
  },
];

export const HOME_FEATURED_HAPPYWAN_VIDEOS: readonly HomeFeaturedVideo[] = [
  {
    id: 'hw-v107',
    title: 'Frostfire Titan Dragon Ice-Dive Epic',
    poster: 'https://cdn.higgsfield.ai/user_3ENj5kKJXGJr7RgmINfo4zdhKbh/hf_20261027_185220_b5b97701-15d3-4c15-abb9-00f538b43068_thumbnail.webp',
    video: 'https://d8j0ntlcm91z4.cloudfront.net/user_3ENj5kKJXGJr7RgmINfo4zdhKbh/hf_20261027_185220_b5b97701-15d3-4c15-abb9-00f538b43068.mp4',
    aspectRatio: 0.5625,
    durationSec: 30.0,
    prompt: "Ultra-photorealistic cinematic fantasy, one continuous vertical shot sequence, IMAX-scale, Unreal Engine 5 quality, natural motion blur.\n\nTHE DRAGON: one colossal ancient Frostfire Titan dragon. Massive muscular chest, broad shoulders, thick arched neck, two powerful forelegs, two heavy hindlegs, two enormous wings, one long thick tail ending in a broad horizontal crystalline ice fluke like a whale's tail. About 80% of the body is covered in jagged white-blue glacial ice armor with translucent crystalline spikes along the head, neck, shoulders, wing edges and tail. Beneath the ice is black volcanic basalt skin with thin glowing amber-orange magma cracks, strongest on the chest, neck and wing membranes. Wings have dark volcanic membranes with glowing orange veins and frosted icicle edges. Head has a crown of swept-back ice horns, a long predatory muzzle with icy fangs, and glowing amber-orange eyes. Exactly one head, four legs, two wings, one tail. Same design in every moment.\n\n0-5s: Low angle. The dragon stands proudly on the snowy black-rock summit of a jagged mountain above a vast frozen ocean, chest raised, head high, wings half open, claws gripping the rock, ice tail fluke curled behind him. Dark storm clouds drift, distant peaks in mist, a low sun on the horizon.\n\n5-10s: He crouches, compresses his hindlegs and launches straight up in an explosive vertical leap. Rocks break away from the summit. Camera tilts up from below, showing the strain of his chest and hindquarters as he rockets skyward.\n\n10-14s: He spreads both wings to full span and performs exactly ONE colossal downstroke. The membranes flex under pressure, the blast pushes clouds and mist away, and he surges much higher. Wings then stay extended as he glides upward on momentum. No repeated flapping.\n\n14-19s: At the peak of the climb he slows, pitches his head down, and rotates into a perfectly vertical headfirst dive. Wings fold tight against his body, legs tuck in, tail straight behind. Camera follows from above as he plunges like a spear toward the frozen ocean far below, accelerating, the ice surface rushing closer. He does not pull up.\n\n19-23s: He strikes the ice HEADFIRST at tremendous speed. The ice explodes in a circular fracture, massive slabs launch upward, a huge column of water and shattered ice crystals erupts into the air with sparkling spray in the sunset light. His whole body drives through the hole. He is completely unharmed.\n\n23-30s: Seamless underwater tracking shot in dark blue water with falling ice chunks and a cloud of bubbles. Wings stay folded tight against his body, legs tucked, fully streamlined. His spine undulates and the broad ice fluke beats up and down like a dolphin, propelling him fast and deep. Streams of heated vapor bubbles trail from the glowing orange magma cracks, the orange glow vivid against the cold blue. No flames underwater.\n\nSound: wind and storm, rock cracking, a single thunderous wingbeat, rushing air, a massive ice-shattering impact, then muffled deep underwater rumble and bubbles. No music, no dialogue.\n\nNo extra limbs, no extra heads or wings, no morphing, no fire breath, no cartoon look, no plastic textures, no text, no logos.",
  },
  {
    id: 'hw-v097',
    title: 'Arctic Frozen Lake Black-Hole Eclipse',
    poster: 'https://cdn.higgsfield.ai/user_3GejNZNPpP2mYc4GO2C4Fbnxcxq/hf_20260827_114741_302d77ac-b3cc-46fb-8c29-bb19c57108d5_thumbnail.webp',
    video: 'https://d8j0ntlcm91z4.cloudfront.net/user_3GejNZNPpP2mYc4GO2C4Fbnxcxq/hf_20260827_114741_302d77ac-b3cc-46fb-8c29-bb19c57108d5.mp4',
    aspectRatio: 1.7778,
    durationSec: 15.0,
    prompt: "epic sci-fi — Nolan/Villeneuve hybrid\nSCENE SETUP: Frozen Arctic lake, golden hour dying into blue dusk. Practical location. Alien formations added in post — but all lighting on set designed to match the alien light source from above.\nSHOT 1 — DRONE EPIC RISE: Drone starts 1 meter above the ice, facing the scientist's back. Rises to 400m revealing the full frozen landscape — then the alien rings become visible in the sky, massive, silent, spinning.\nSHOT 2 — GROUND LEVEL TRACK: Camera on a sled rig sliding across the black ice toward the scientist. 35mm wide angle. Ice cracks and reflections fill the foreground. Her wool coat in sharp focus, alien light reflected in the ice beneath her feet.\nSHOT 3 — SLOW PUSH PROFILE: Camera on the scientist's left side, 50mm, slow push in. Her breath fogs the air in pulses. Wind moves single strands of frozen hair. Eyes fixed upward.\nSHOT 4 — REVERSE DRONE: Drone rises from behind the alien formation looking DOWN at the lake — the scientist a tiny figure, the ice below showing the alien rings reflected perfectly.\nLIGHTING: 6 x 40K SkyPanel arrays on cranes surrounding the lake, all aimed upward into fog machines to simulate alien light scatter from above. The ice naturally bounces this light. One 10K warm fresnel at 5° horizon angle creating a dying sunset rim on the scientist. All alien-source lights: 5600K pure white with violet gel.\nCAMERA: IMAX certified. 15-perf 70mm film look. Slow motion 120fps for snowflake sequences. LUT: deep navy sky, electric white, cold violet. Zero warmth except on the scientist's face.",
  },
];
