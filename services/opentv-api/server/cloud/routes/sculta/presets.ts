import type { ScultaPreset } from '../../../../../../packages/opentv-shared/types.ts';

/**
 * Pure Sculta 3D white-box blocking presets shared between desktop server and cloud API.
 */
export const SCULTA_PRESETS: ScultaPreset[] = [
  {
    id: 'cyber-street-lamp',
    name: '赛博霓虹路灯',
    nameEn: 'Cyber Neon Street Lamp',
    category: 'prop',
    description:
      '带有青色灯带与洋红霓虹灯牌的赛博朋克街头路灯，适合雨夜短剧与科幻漫剧空镜打底。',
    unit: 'm',
    code: `# Cyber Neon Street Lamp (赛博霓虹路灯)
base = box(0.55, 0.55, 0.22, at=(0, 0, 0.11)) | bevel(top_rim, 0.04) | mat("secondary", color=(0.16, 0.18, 0.23), metallic=0.75, roughness=0.4)
plinth = cyl(0.18, 0.35, segs=8, at=(0, 0, 0.39)) | mat("trim", color=(0.24, 0.27, 0.33), metallic=0.8, roughness=0.35)
pole = cyl(0.065, 3.8, segs=16, at=(0, 0, 2.25)) | mat("primary", color=(0.20, 0.23, 0.29), metallic=0.85, roughness=0.3)
arm = box(1.15, 0.12, 0.12, at=(0.52, 0, 3.92)) | bevel(all, 0.015) | mat("primary", color=(0.20, 0.23, 0.29), metallic=0.85, roughness=0.3)
brace = box(0.55, 0.06, 0.06, at=(0.24, 0, 3.68), rot=(0, -35, 0)) | mat("trim", color=(0.30, 0.34, 0.40), metallic=0.8, roughness=0.35)
hood = box(0.52, 0.28, 0.10, at=(0.95, 0, 3.84)) | bevel(top_rim, 0.025) | mat("secondary", color=(0.14, 0.16, 0.22), metallic=0.7, roughness=0.35)
lamp_glow = box(0.42, 0.20, 0.04, at=(0.95, 0, 3.77)) | mat("emissive", color=(0.15, 0.92, 1.0), emissive=(0.15, 0.92, 1.0), roughness=0.1)
sign_frame = box(0.06, 0.42, 0.95, at=(-0.18, 0, 2.75)) | mat("trim", color=(0.18, 0.20, 0.26), metallic=0.8, roughness=0.35)
neon_panel = box(0.08, 0.34, 0.85, at=(-0.18, 0, 2.75)) | mat("accent", color=(0.98, 0.18, 0.58), emissive=(0.98, 0.18, 0.58), roughness=0.15)`,
  },
  {
    id: 'tang-pavilion-base',
    name: '古风亭台基座',
    nameEn: 'Tang Pavilion Base',
    category: 'architecture',
    description:
      '重檐六角古风凉亭与双层石阶基座，用于古装短剧/仙侠漫剧多机位空间一致性锁定。',
    unit: 'm',
    code: `# Tang Pavilion Base & Pillars (古风亭台基座)
tier1 = cyl(2.6, 0.24, segs=8, at=(0, 0, 0.12)) | mat("secondary", color=(0.76, 0.73, 0.68), roughness=0.78)
tier2 = cyl(2.25, 0.26, segs=8, at=(0, 0, 0.37)) | mat("primary", color=(0.82, 0.79, 0.74), roughness=0.72)
steps = box(1.2, 0.75, 0.18, at=(0, -2.45, 0.09)) | add(box(1.1, 0.45, 0.18, at=(0, -2.30, 0.27))) | mat("secondary", color=(0.74, 0.71, 0.66), roughness=0.78)
pillars = [cyl(0.11, 2.55, segs=16, at=(1.65*cos(i*pi/3), 1.65*sin(i*pi/3), 1.77)) for i in range(6)] | mat("accent", color=(0.56, 0.14, 0.12), roughness=0.45)
eaves_beam = pipe(1.88, 1.48, 0.22, at=(0, 0, 3.12)) | mat("trim", color=(0.34, 0.21, 0.13), roughness=0.55)
roof_lower = cone(2.55, 1.35, 0.78, segs=6, at=(0, 0, 3.60)) | mat("primary", color=(0.24, 0.28, 0.33), roughness=0.55)
roof_upper = cone(1.55, 0.16, 0.72, segs=6, at=(0, 0, 4.30)) | mat("primary", color=(0.21, 0.25, 0.30), roughness=0.52)
finial = sphere(0.16, segs=16, at=(0, 0, 4.74)) | mat("emissive", color=(0.90, 0.72, 0.26), metallic=0.85, roughness=0.25)`,
  },
  {
    id: 'scifi-airlock-door',
    name: '科幻飞船舱门',
    nameEn: 'Sci-Fi Airlock Door',
    category: 'architecture',
    description:
      '带双观察窗、气密锁轮和状态指示灯条的星舰气密舱门，适合硬科幻开场或转场镜头。',
    unit: 'm',
    code: `# Sci-Fi Spaceship Airlock Door (科幻飞船舱门)
frame = box(3.4, 0.48, 3.2, at=(0, 0, 1.6)) | cut(box(2.3, 0.7, 2.45, at=(0, 0, 1.35))) | bevel(outer_rim, 0.05) | mat("primary", color=(0.28, 0.31, 0.36), metallic=0.75, roughness=0.38)
door_left = box(1.12, 0.18, 2.42, at=(-0.57, 0, 1.34)) | cut(box(0.55, 0.24, 0.65, at=(-0.57, 0, 1.65))) | mat("secondary", color=(0.42, 0.46, 0.52), metallic=0.7, roughness=0.35)
door_right = box(1.12, 0.18, 2.42, at=(0.57, 0, 1.34)) | cut(box(0.55, 0.24, 0.65, at=(0.57, 0, 1.65))) | mat("secondary", color=(0.42, 0.46, 0.52), metallic=0.7, roughness=0.35)
viewport_l = box(0.53, 0.05, 0.63, at=(-0.57, 0, 1.65)) | mat("glass", color=(0.55, 0.85, 0.98), roughness=0.08, transmission=0.7)
viewport_r = box(0.53, 0.05, 0.63, at=(0.57, 0, 1.65)) | mat("glass", color=(0.55, 0.85, 0.98), roughness=0.08, transmission=0.7)
lock_wheel = torus(0.24, 0.035, segs=24, at=(0, -0.14, 1.20), rot=(90, 0, 0)) | mat("accent", color=(0.94, 0.62, 0.12), metallic=0.6, roughness=0.32)
status_bar = box(1.6, 0.08, 0.10, at=(0, -0.25, 2.86)) | mat("emissive", color=(0.12, 0.95, 0.72), emissive=(0.12, 0.95, 0.72), roughness=0.1)
threshold = box(3.4, 0.72, 0.12, at=(0, 0, 0.06)) | mat("trim", color=(0.18, 0.20, 0.24), metallic=0.8, roughness=0.45)`,
  },
  {
    id: 'interior-stage-room',
    name: '室内分镜房间白模',
    nameEn: 'Interior Storyboard Room',
    category: 'scene',
    description:
      '含开窗双面墙、书桌、沙发、茶几与落地灯的 L 型摄影棚白模，方便正反打机位预演。',
    unit: 'm',
    code: `# Interior Storyboard Blocking Room (室内分镜房间白模)
floor = box(6.0, 4.6, 0.16, at=(0, 0, 0.08)) | mat("secondary", color=(0.72, 0.69, 0.64), roughness=0.8)
back_wall = box(6.0, 0.20, 3.0, at=(0, 2.20, 1.66)) | cut(box(2.0, 0.4, 1.45, at=(0.4, 2.20, 1.85))) | mat("primary", color=(0.86, 0.85, 0.82), roughness=0.85)
window_glass = box(1.96, 0.04, 1.41, at=(0.4, 2.20, 1.85)) | mat("glass", color=(0.72, 0.88, 0.98), roughness=0.08, transmission=0.75)
left_wall = box(0.20, 4.4, 3.0, at=(-2.90, 0, 1.66)) | mat("primary", color=(0.82, 0.81, 0.78), roughness=0.85)
desk_top = box(1.8, 0.82, 0.07, at=(0.35, 1.45, 0.91)) | bevel(top_rim, 0.015) | mat("trim", color=(0.48, 0.34, 0.23), roughness=0.55)
desk_legs = [box(0.07, 0.07, 0.72, at=(0.35 + dx, 1.45 + dy, 0.52)) for (dx, dy) in [(-0.82, -0.34), (0.82, -0.34), (-0.82, 0.34), (0.82, 0.34)]] | mat("trim", color=(0.24, 0.26, 0.30), metallic=0.7, roughness=0.4)
sofa_base = box(2.1, 0.88, 0.42, at=(-1.45, -0.35, 0.37)) | bevel(top_rim, 0.04) | mat("accent", color=(0.30, 0.38, 0.48), roughness=0.78)
sofa_back = box(2.1, 0.24, 0.62, at=(-1.45, -0.68, 0.76)) | bevel(top_rim, 0.04) | mat("accent", color=(0.27, 0.35, 0.45), roughness=0.78)
coffee_table = box(1.15, 0.62, 0.36, at=(-1.35, 0.75, 0.34)) | bevel(top_rim, 0.02) | mat("secondary", color=(0.56, 0.42, 0.30), roughness=0.5)
lamp_stand = cyl(0.03, 1.55, segs=12, at=(2.15, 1.55, 0.93)) | mat("trim", color=(0.20, 0.22, 0.26), metallic=0.8, roughness=0.35)
lamp_shade = cone(0.28, 0.16, 0.30, segs=20, at=(2.15, 1.55, 1.76)) | mat("emissive", color=(1.0, 0.88, 0.65), emissive=(0.95, 0.78, 0.45), roughness=0.3)`,
  },
  {
    id: 'hero-prop-pedestal',
    name: '悬疑道具展示台',
    nameEn: 'Hero Prop Pedestal',
    category: 'prop',
    description:
      '博物馆/密室核心信物展示台，包含发光能量环、悬浮几何体与玻璃罩，适合特写推镜。',
    unit: 'm',
    code: `# Suspense Hero Prop Pedestal (悬疑道具展示台)
plinth_low = cyl(0.75, 0.14, segs=32, at=(0, 0, 0.07)) | bevel(top_rim, 0.02) | mat("secondary", color=(0.14, 0.15, 0.19), metallic=0.5, roughness=0.45)
column = cyl(0.42, 0.96, segs=24, at=(0, 0, 0.62)) | mat("primary", color=(0.19, 0.21, 0.26), metallic=0.4, roughness=0.38)
glow_ring = torus(0.44, 0.025, segs=32, at=(0, 0, 1.09)) | mat("emissive", color=(0.48, 0.36, 1.0), emissive=(0.48, 0.36, 1.0), roughness=0.1)
top_plate = cyl(0.52, 0.08, segs=32, at=(0, 0, 1.14)) | bevel(top_rim, 0.015) | mat("trim", color=(0.24, 0.27, 0.34), metallic=0.75, roughness=0.28)
artifact_core = icosphere(0.20, subdiv=1, at=(0, 0, 1.56)) | mat("accent", color=(0.96, 0.76, 0.26), metallic=0.9, roughness=0.18)
orbit_ring = torus(0.32, 0.02, segs=32, at=(0, 0, 1.56), rot=(58, 22, 0)) | mat("emissive", color=(0.16, 0.86, 0.96), emissive=(0.16, 0.86, 0.96), roughness=0.12)
glass_dome = cyl(0.46, 0.78, segs=32, at=(0, 0, 1.57)) | mat("glass", color=(0.82, 0.92, 1.0), roughness=0.05, transmission=0.82)`,
  },
];
