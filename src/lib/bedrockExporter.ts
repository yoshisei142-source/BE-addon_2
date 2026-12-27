import JSZip from 'jszip';
import { ABILITIES } from '../data/abilities';
import type {
  AbilityDefinition,
  AbilityParamsMap,
  BedrockBone,
  BonePose,
  ElementId,
  WeaponExportMode,
} from '../types/addon';
import {
  canvasToPngBytes,
  createEntityTextureCanvas,
  createFloatingLabelTextureCanvas,
  createGachaIconCanvas,
  createItemIconCanvas,
  createPackIconCanvas,
  createRankingTextTextureCanvas,
  createTrainingDummyTextureCanvas,
  createWeaponIconCanvas,
  getRegionUvBounds,
} from './textureGenerator';
import {
  BEDROCK_LANG_CODES,
  SUPPORTED_LANGS,
  buildItemLoreMapByLang,
  buildLocalizedLangFile,
  type SupportedLang,
} from './i18nBedrock';
import {
  ULT_MODEL_SCALE,
  buildUltHitboxTrack,
  getWeaponDisplayScale,
} from './ultHitboxSync';

/** Generates a fresh RFC-4122 v4 UUID on every call */
function generateRandomUuid(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    const v = c === 'x' ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
}

interface PackUuids {
  bpHeader: string;
  bpDataModule: string;
  bpScriptModule: string;
  rpHeader: string;
  rpModule: string;
}

/** Creates a brand-new linked UUID set for BP & RP on each export */
function createFreshPackUuids(): PackUuids {
  return {
    bpHeader: generateRandomUuid(),
    bpDataModule: generateRandomUuid(),
    bpScriptModule: generateRandomUuid(),
    rpHeader: generateRandomUuid(),
    rpModule: generateRandomUuid(),
  };
}

const round2 = (n: number): number => Math.round(n * 100) / 100;
const round3 = (n: number): number => Math.round(n * 1000) / 1000;

interface HitboxTrackPoint {
  t: number;
  x: number;
  y: number;
  z: number;
  scale: number;
  active: boolean;
}

/**
 * Samples the exact 3D preview hitbox curve so Bedrock server hit detection
 * matches Viewport3D.tsx 1:1 across every mechanic, sway, boomerang, and scale change.
 */
function buildHitboxTrack(
  evaluator: AbilityDefinition['evaluateSkillHitboxOffset'],
  moveConfig: AbilityDefinition['skill'],
  sampleCount = 20
): HitboxTrackPoint[] {
  const pts: HitboxTrackPoint[] = [];
  for (let i = 0; i <= sampleCount; i++) {
    const t = i / sampleCount;
    const o = evaluator(t, moveConfig);
    pts.push({
      t: round3(t),
      x: round2(o.x),
      y: round2(o.y),
      z: round2(o.z),
      scale: round2(Math.max(0, o.scale)),
      active: Boolean(o.active),
    });
  }
  return pts;
}

/**
 * Converts studio preview coords (+Z = forward) into Minecraft Bedrock entity model space (-Z = forward).
 * Without this flip, Bedrock entities fire every attack backward behind the player's head!
 */
const toBedrockOrigin = (
  origin: [number, number, number],
  size: [number, number, number]
): [number, number, number] => [
  round2(origin[0]),
  round2(origin[1]),
  round2(-(origin[2] + size[2])),
];

const toBedrockVec3 = (v: [number, number, number]): [number, number, number] => [
  round2(v[0]),
  round2(v[1]),
  round2(-v[2]),
];

/**
 * Converts studio preview Euler rotation (+Z forward) to Bedrock animation Euler rotation (-Z forward).
 * Mojang's vanilla animations prove X-pitch keeps the SAME sign (e.g. rightArm -90° = forward -Z,
 * upright sword +90° = forward -Z), while Y-yaw flips under Z-reflection.
 */
const toBedrockRot = (r: [number, number, number]): [number, number, number] => [
  round2(r[0]),
  round2(-r[1]),
  round2(r[2]),
];

/**
 * Converts our shared BedrockBone array into valid Minecraft Bedrock 1.12.0 .geo.json
 * Front / Forward is strictly -Z (North in Blockbench) so spawned entities fire straight ahead.
 */
export function buildGeometryJson(
  geometryId: string,
  bones: BedrockBone[]
): string {
  const geoBones = bones.map((bone) => ({
    name: bone.name,
    ...(bone.parent ? { parent: bone.parent } : {}),
    pivot: toBedrockVec3(bone.pivot),
    cubes: bone.cubes.map((cube) => {
      const [u0, v0, u1, v1] = getRegionUvBounds(cube.region);
      const faceUv = { uv: [u0, v0], uv_size: [u1 - u0, v1 - v0] };
      return {
        origin: toBedrockOrigin(cube.origin, cube.size),
        size: cube.size.map(round2),
        ...(cube.pivot ? { pivot: toBedrockVec3(cube.pivot) } : {}),
        ...(cube.rotation ? { rotation: toBedrockRot(cube.rotation) } : {}),
        uv: {
          north: faceUv,
          east: faceUv,
          south: faceUv,
          west: faceUv,
          up: faceUv,
          down: faceUv,
        },
      };
    }),
  }));

  const geo = {
    format_version: '1.12.0',
    'minecraft:geometry': [
      {
        description: {
          identifier: geometryId,
          texture_width: 64,
          texture_height: 64,
          visible_bounds_width: 24,
          visible_bounds_height: 14,
          visible_bounds_offset: [0, 3, 0],
        },
        bones: geoBones,
      },
    ],
  };

  return JSON.stringify(geo, null, 2);
}

/**
 * Samples our exact TypeScript animation evaluator into smooth Bedrock 1.8.0 keyframe JSON
 * using catmullrom interpolation (NO particle spam — pure smooth 3D bone motion!).
 * When hideAtEnd is true, the final keyframes clamp scale strictly to [0, 0, 0] with linear
 * interpolation so the model never flashes back to frame 0 before entity removal.
 */
function samplePoseMap(
  bones: BedrockBone[],
  durationSec: number,
  sampleCount: number,
  evaluator: (boneName: string, t: number) => BonePose,
  hideAtEnd = false
) {
  const boneTracks: Record<
    string,
    {
      position: Record<string, { post: number[]; lerp_mode: string }>;
      rotation: Record<string, { post: number[]; lerp_mode: string }>;
      scale: Record<string, { post: number[]; lerp_mode: string }>;
    }
  > = {};

  for (const b of bones) {
    boneTracks[b.name] = { position: {}, rotation: {}, scale: {} };
  }

  for (let i = 0; i <= sampleCount; i++) {
    const t = i / sampleCount;
    const isFinal = hideAtEnd && i === sampleCount;
    const secKey = (t * durationSec).toFixed(3);
    for (const b of bones) {
      const pose = evaluator(b.name, t);
      const pos = pose.position ?? [0, 0, 0];
      const rot = pose.rotation ?? [0, 0, 0];
      const scl = isFinal ? [0, 0, 0] : pose.scale ?? [1, 1, 1];
      const lerpMode = isFinal ? 'linear' : 'catmullrom';
      boneTracks[b.name].position[secKey] = {
        post: toBedrockVec3(pos),
        lerp_mode: lerpMode,
      };
      boneTracks[b.name].rotation[secKey] = {
        post: toBedrockRot(rot),
        lerp_mode: lerpMode,
      };
      boneTracks[b.name].scale[secKey] = {
        post: scl.map(round2),
        lerp_mode: lerpMode,
      };
    }
  }

  // Extra zero-scale hold frame slightly past end to prevent any client extrapolation pop
  if (hideAtEnd) {
    const tailKey = (durationSec + 0.08).toFixed(3);
    for (const b of bones) {
      boneTracks[b.name].scale[tailKey] = {
        post: [0, 0, 0],
        lerp_mode: 'linear',
      };
    }
  }

  return boneTracks;
}

export function buildAnimationJson(
  ability: AbilityDefinition,
  params: AbilityParamsMap[ElementId]
): string {
  const skillDur = Math.max(0.3, params.skill.activeDurationSec);
  const chargeDur = Math.max(0.6, params.ult.castTimeSec);
  const releaseDur = Math.max(0.4, params.ult.activeDurationSec);

  const anim = {
    format_version: '1.8.0',
    animations: {
      [`animation.${ability.id}.skill_active`]: {
        // hold_on_last_frame + final [0,0,0] scale prevents flashing back to t=0 bind pose!
        loop: 'hold_on_last_frame',
        animation_length: round2(skillDur + 0.08),
        bones: samplePoseMap(
          ability.skillBones,
          skillDur,
          10,
          (name, t) => ability.evaluateSkillPose(name, t, 'skill'),
          true
        ),
      },
      [`animation.${ability.id}.ult_charge`]: {
        loop: 'hold_on_last_frame',
        animation_length: round2(chargeDur),
        bones: samplePoseMap(ability.ultBones, chargeDur, 12, (name, t) =>
          ability.evaluateUltPose(name, t, 'ult_charge')
        ),
      },
      [`animation.${ability.id}.ult_release`]: {
        // hold_on_last_frame + final [0,0,0] scale prevents ghost model after cast ends!
        loop: 'hold_on_last_frame',
        animation_length: round2(releaseDur + 0.08),
        bones: samplePoseMap(
          ability.ultBones,
          releaseDur,
          12,
          (name, t) => ability.evaluateUltPose(name, t, 'ult_release'),
          true
        ),
      },
    },
  };

  return JSON.stringify(anim, null, 2);
}

export function buildBehaviorEntityJson(
  entityId: string,
  width: number,
  height: number,
  isUlt: boolean,
  maxLifetimeSec = 12
): string {
  // Note: collision_box matches the preview hitbox width/height cleanly!
  const entity = {
    format_version: '1.20.80',
    'minecraft:entity': {
      description: {
        identifier: entityId,
        is_spawnable: false,
        is_summonable: true,
        is_experimental: false,
        properties: {
          'elemental:phase': {
            type: 'int',
            range: [0, 2],
            default: isUlt ? 1 : 0,
            client_sync: true,
          },
        },
      },
      components: {
        'minecraft:collision_box': {
          width: round2(width),
          height: round2(height),
        },
        'minecraft:physics': {
          has_collision: false,
          has_gravity: false,
        },
        'minecraft:pushable': {
          is_pushable: false,
          is_pushable_by_piston: false,
        },
        'minecraft:damage_sensor': {
          triggers: {
            cause: 'all',
            deals_damage: false,
          },
        },
        'minecraft:type_family': {
          family: ['elemental_vfx', 'inanimate'],
        },
        // ワールド終了やクラッシュでスクリプトタイマーが消えても必ず自壊する安全装置
        'minecraft:timer': {
          time: round2(Math.max(10, maxLifetimeSec)),
          looping: false,
          time_down_event: {
            event: 'elemental:despawn',
            target: 'self',
          },
        },
      },
      component_groups: {
        'elemental:despawning': {
          'minecraft:instant_despawn': {},
        },
      },
      events: {
        'elemental:start_charge': {
          set_property: { 'elemental:phase': 1 },
        },
        'elemental:start_release': {
          set_property: { 'elemental:phase': 2 },
        },
        // Instant clean despawn so the VFX entity disappears without flashing its initial pose
        'elemental:despawn': {
          add: {
            component_groups: ['elemental:despawning'],
          },
        },
      },
    },
  };
  return JSON.stringify(entity, null, 2);
}

export function buildClientEntityJson(
  ability: AbilityDefinition,
  isUlt: boolean
): string {
  const id = isUlt ? ability.entityUltId : ability.entitySkillId;
  const geoName = `geometry.elemental_${ability.id}_${isUlt ? 'ult' : 'skill'}`;
  const animShort = isUlt ? 'ult' : 'skill';

  const entity = {
    format_version: '1.10.0',
    'minecraft:client_entity': {
      description: {
        identifier: id,
        materials: {
          default: 'entity_emissive_alpha',
        },
        textures: {
          default: `textures/entity/elemental_${ability.id}`,
        },
        geometry: {
          default: geoName,
        },
        animations: isUlt
          ? {
              charge: `animation.${ability.id}.ult_charge`,
              release: `animation.${ability.id}.ult_release`,
              ctrl: `controller.animation.elemental_${ability.id}_ult`,
            }
          : {
              active: `animation.${ability.id}.skill_active`,
              ctrl: `controller.animation.elemental_${ability.id}_skill`,
            },
        scripts: isUlt
          ? {
              // Scale all ults uniformly to match Studio preview & exact hitboxTrack bounds
              scale: String(ULT_MODEL_SCALE),
              animate: ['ctrl'],
            }
          : {
              // Hide frame 0 while spawning so entity finishes aligning forward before appearing
              scale: "q.property('elemental:phase') == 2 ? 1.0 : 0.0",
              animate: ['ctrl'],
            },
        render_controllers: [`controller.render.elemental_${ability.id}_${animShort}`],
      },
    },
  };
  return JSON.stringify(entity, null, 2);
}

export function buildAnimationControllerJson(
  ability: AbilityDefinition,
  isUlt: boolean
): string {
  if (isUlt) {
    return JSON.stringify(
      {
        format_version: '1.10.0',
        animation_controllers: {
          [`controller.animation.elemental_${ability.id}_ult`]: {
            initial_state: 'charge',
            states: {
              charge: {
                animations: ['charge'],
                transitions: [
                  { release: "q.property('elemental:phase') == 2" },
                ],
              },
              release: {
                animations: ['release'],
              },
            },
          },
        },
      },
      null,
      2
    );
  }

  return JSON.stringify(
    {
      format_version: '1.10.0',
      animation_controllers: {
        [`controller.animation.elemental_${ability.id}_skill`]: {
          initial_state: 'wait',
          states: {
            wait: {
              transitions: [
                { active: "q.property('elemental:phase') == 2" },
              ],
            },
            active: {
              animations: ['active'],
            },
          },
        },
      },
    },
    null,
    2
  );
}

export function buildRenderControllerJson(
  ability: AbilityDefinition,
  isUlt: boolean
): string {
  const short = isUlt ? 'ult' : 'skill';
  return JSON.stringify(
    {
      format_version: '1.8.0',
      render_controllers: {
        [`controller.render.elemental_${ability.id}_${short}`]: {
          geometry: 'Geometry.default',
          materials: [{ '*': 'Material.default' }],
          textures: ['Texture.default'],
        },
      },
    },
    null,
    2
  );
}

/** Player-sized wooden training dummy geometry (0.6 x 1.9 blocks) */
const TRAINING_DUMMY_BONES: BedrockBone[] = [
  {
    name: 'root',
    pivot: [0, 0, 0],
    cubes: [
      // Dark cross-shaped wooden/iron base
      { origin: [-6, 0, -2], size: [12, 1.8, 4], region: 'dark' },
      { origin: [-2, 0, -6], size: [4, 1.8, 12], region: 'dark' },
      // Vertical center oak post
      { origin: [-1.5, 1.8, -1.5], size: [3, 23.2, 3], region: 'primary' },
      // Burlap torso
      { origin: [-4, 11.5, -2.5], size: [8, 11.5, 5], region: 'secondary' },
      // Front & back bullseye target plates
      { origin: [-3, 14, 2.5], size: [6, 6, 0.9], region: 'core' },
      { origin: [-3, 14, -3.4], size: [6, 6, 0.9], region: 'core' },
      // Outstretched crossbar arms + end iron cuffs
      { origin: [-9.5, 19.8, -1.2], size: [19, 2.4, 2.4], region: 'primary' },
      { origin: [-10.5, 19.4, -1.6], size: [2, 3.2, 3.2], region: 'dark' },
      { origin: [8.5, 19.4, -1.6], size: [2, 3.2, 3.2], region: 'dark' },
      // Burlap head & dark collar/cap
      { origin: [-3.5, 24.5, -3.5], size: [7, 7, 7], region: 'secondary' },
      { origin: [-3.8, 23.4, -3.8], size: [7.6, 1.4, 7.6], region: 'dark' },
    ],
  },
];

export function buildTrainingDummyGeometryJson(): string {
  return buildGeometryJson('geometry.elemental_training_dummy', TRAINING_DUMMY_BONES);
}

export function buildTrainingDummyBehaviorEntityJson(): string {
  return JSON.stringify(
    {
      format_version: '1.20.80',
      'minecraft:entity': {
        description: {
          identifier: 'elemental:training_dummy',
          is_spawnable: false,
          is_summonable: true,
          is_experimental: false,
        },
        components: {
          'minecraft:type_family': {
            family: ['training_dummy', 'mob'],
          },
          'minecraft:collision_box': {
            width: 0.6,
            height: 1.9,
          },
          'minecraft:health': {
            value: 1024,
            max: 1024,
          },
          'minecraft:movement': {
            value: 0.0,
          },
          'minecraft:knockback_resistance': {
            value: 0.65,
          },
          'minecraft:physics': {
            has_collision: true,
            has_gravity: true,
          },
          'minecraft:pushable': {
            is_pushable: true,
            is_pushable_by_piston: true,
          },
          'minecraft:nameable': {
            always_show: true,
            allow_name_tag_renaming: false,
          },
          'minecraft:persistent': {},
          'minecraft:fire_immune': {},
        },
        component_groups: {
          'elemental:despawning': {
            'minecraft:instant_despawn': {},
          },
        },
        events: {
          'elemental:despawn': {
            add: {
              component_groups: ['elemental:despawning'],
            },
          },
        },
      },
    },
    null,
    2
  );
}

export function buildTrainingDummyClientEntityJson(): string {
  return JSON.stringify(
    {
      format_version: '1.10.0',
      'minecraft:client_entity': {
        description: {
          identifier: 'elemental:training_dummy',
          materials: {
            default: 'entity_alphatest',
          },
          textures: {
            default: 'textures/entity/elemental_training_dummy',
          },
          geometry: {
            default: 'geometry.elemental_training_dummy',
          },
          render_controllers: ['controller.render.elemental_training_dummy'],
        },
      },
    },
    null,
    2
  );
}

export function buildTrainingDummyRenderControllerJson(): string {
  return JSON.stringify(
    {
      format_version: '1.8.0',
      render_controllers: {
        'controller.render.elemental_training_dummy': {
          geometry: 'Geometry.default',
          materials: [{ '*': 'Material.default' }],
          textures: ['Texture.default'],
        },
      },
    },
    null,
    2
  );
}

/**
 * Invisible zero-cube geometry for the floating kill ranking hologram entity
 * (elemental:ranking_text). Only its always-shown nameTag renders in-world.
 */
export function buildRankingTextGeometryJson(): string {
  return JSON.stringify(
    {
      format_version: '1.12.0',
      'minecraft:geometry': [
        {
          description: {
            identifier: 'geometry.elemental_ranking_text',
            texture_width: 16,
            texture_height: 16,
            visible_bounds_width: 4,
            visible_bounds_height: 6,
            visible_bounds_offset: [0, 1.5, 0],
          },
          bones: [
            {
              name: 'root',
              pivot: [0, 0, 0],
              cubes: [],
            },
          ],
        },
      ],
    },
    null,
    2
  );
}

export function buildRankingTextBehaviorEntityJson(): string {
  return JSON.stringify(
    {
      format_version: '1.20.80',
      'minecraft:entity': {
        description: {
          identifier: 'elemental:ranking_text',
          is_spawnable: false,
          is_summonable: true,
          is_experimental: false,
        },
        components: {
          'minecraft:type_family': {
            family: ['ranking_text', 'inanimate'],
          },
          'minecraft:collision_box': {
            width: 0.1,
            height: 0.1,
          },
          'minecraft:damage_sensor': {
            triggers: [
              {
                cause: 'all',
                deals_damage: false,
              },
            ],
          },
          'minecraft:physics': {
            has_collision: false,
            has_gravity: false,
          },
          'minecraft:pushable': {
            is_pushable: false,
            is_pushable_by_piston: false,
          },
          'minecraft:nameable': {
            always_show: true,
            allow_name_tag_renaming: false,
          },
          'minecraft:persistent': {},
          'minecraft:fire_immune': {},
        },
        component_groups: {
          'elemental:despawning': {
            'minecraft:instant_despawn': {},
          },
        },
        events: {
          'elemental:despawn': {
            add: {
              component_groups: ['elemental:despawning'],
            },
          },
        },
      },
    },
    null,
    2
  );
}

export function buildRankingTextClientEntityJson(): string {
  return JSON.stringify(
    {
      format_version: '1.10.0',
      'minecraft:client_entity': {
        description: {
          identifier: 'elemental:ranking_text',
          materials: {
            default: 'entity_alphatest',
          },
          textures: {
            default: 'textures/entity/elemental_ranking_text',
          },
          geometry: {
            default: 'geometry.elemental_ranking_text',
          },
          render_controllers: ['controller.render.elemental_ranking_text'],
        },
      },
    },
    null,
    2
  );
}

export function buildRankingTextRenderControllerJson(): string {
  return JSON.stringify(
    {
      format_version: '1.8.0',
      render_controllers: {
        'controller.render.elemental_ranking_text': {
          geometry: 'Geometry.default',
          materials: [{ '*': 'Material.default' }],
          textures: ['Texture.default'],
        },
      },
    },
    null,
    2
  );
}

const VOXEL_LABEL_GLYPHS: Record<string, string[]> = {
  P: ['####', '#..#', '####', '#...', '#...'],
  V: ['#...#', '#...#', '#...#', '.#.#.', '..#..'],
  '1': ['.#.', '##.', '.#.', '.#.', '###'],
  v: ['.....', '#...#', '#...#', '.#.#.', '..#..'],
};

function makeBedrockUvCube(
  origin: [number, number, number],
  size: [number, number, number],
  region: 'primary' | 'secondary' | 'core' | 'dark',
  pivot?: [number, number, number],
  rotation?: [number, number, number]
) {
  const [u0, v0, u1, v1] = getRegionUvBounds(region);
  const faceUv = { uv: [u0, v0], uv_size: [u1 - u0, v1 - v0] };
  return {
    origin: [round2(origin[0]), round2(origin[1]), round2(origin[2])],
    size: [round2(size[0]), round2(size[1]), round2(size[2])],
    ...(pivot ? { pivot: [round2(pivot[0]), round2(pivot[1]), round2(pivot[2])] } : {}),
    ...(rotation ? { rotation: [round2(rotation[0]), round2(rotation[1]), round2(rotation[2])] } : {}),
    uv: {
      north: faceUv,
      east: faceUv,
      south: faceUv,
      west: faceUv,
      up: faceUv,
      down: faceUv,
    },
  };
}

/**
 * Builds a double-sided, emissive, ult-style 3D voxel floating text geometry
 * directly in Bedrock space (-Z north, +Z south) so both faces read strictly
 * left-to-right during continuous 360-degree rotation.
 */
export function buildFloatingLabelGeometryJson(kind: 'pvp' | '1v1'): string {
  const labelText = kind === 'pvp' ? 'PVP' : '1v1';
  const geometryId =
    kind === 'pvp' ? 'geometry.elemental_label_pvp' : 'geometry.elemental_label_1v1';

  const px = 1.8;
  const rows = 5;
  const gapCols = 1;
  const glyphList = labelText.split('').map((ch) => VOXEL_LABEL_GLYPHS[ch]);
  const totalCols =
    glyphList.reduce((sum, g) => sum + g[0].length, 0) + gapCols * (glyphList.length - 1);

  const centerY = 8;
  const totalW = totalCols * px;
  const totalH = rows * px;
  const leftEdge = -totalW / 2;
  const bottomEdge = centerY - totalH / 2;

  const textCubes: ReturnType<typeof makeBedrockUvCube>[] = [];

  // Central dark forged backing slab + glowing top/bottom trim bars & flanking diamonds
  const platePadX = 1.8;
  const platePadY = 1.5;
  textCubes.push(
    makeBedrockUvCube(
      [leftEdge - platePadX, bottomEdge - platePadY, -0.7],
      [totalW + platePadX * 2, totalH + platePadY * 2, 1.4],
      'dark'
    )
  );
  // Top and bottom glowing accent rails
  textCubes.push(
    makeBedrockUvCube(
      [leftEdge - platePadX - 0.6, bottomEdge + totalH + platePadY, -0.95],
      [totalW + (platePadX + 0.6) * 2, 0.9, 1.9],
      'secondary'
    )
  );
  textCubes.push(
    makeBedrockUvCube(
      [leftEdge - platePadX - 0.6, bottomEdge - platePadY - 0.9, -0.95],
      [totalW + (platePadX + 0.6) * 2, 0.9, 1.9],
      'secondary'
    )
  );
  // Left & right glowing emblem end-caps
  textCubes.push(
    makeBedrockUvCube(
      [leftEdge - platePadX - 1.1, bottomEdge - 0.2, -0.9],
      [1.1, totalH + 0.4, 1.8],
      'primary'
    )
  );
  textCubes.push(
    makeBedrockUvCube(
      [leftEdge + totalW + platePadX, bottomEdge - 0.2, -0.9],
      [1.1, totalH + 0.4, 1.8],
      'primary'
    )
  );
  // Floating side crystal diamonds (rotated 45 deg around Z)
  const flankOffset = totalW / 2 + platePadX + 3.4;
  textCubes.push(
    makeBedrockUvCube(
      [-flankOffset - 1.3, centerY - 1.3, -1.3],
      [2.6, 2.6, 2.6],
      'core',
      [-flankOffset, centerY, 0],
      [0, 0, 45]
    )
  );
  textCubes.push(
    makeBedrockUvCube(
      [flankOffset - 1.3, centerY - 1.3, -1.3],
      [2.6, 2.6, 2.6],
      'core',
      [flankOffset, centerY, 0],
      [0, 0, 45]
    )
  );
  // Top crown gem above text
  textCubes.push(
    makeBedrockUvCube(
      [-1.4, bottomEdge + totalH + platePadY + 2.1, -1.4],
      [2.8, 2.8, 2.8],
      'core',
      [0, bottomEdge + totalH + platePadY + 3.5, 0],
      [0, 45, 45]
    )
  );

  // Double-sided extruded voxel letters:
  // South face (+Z, viewed from +Z looking -Z): screen-right is +X -> col increases with +X
  // North face (-Z, viewed from -Z looking +Z): screen-right is -X -> col increases with -X
  let cursorCol = 0;
  for (const glyph of glyphList) {
    const gw = glyph[0].length;
    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < gw; c++) {
        if (glyph[r][c] !== '#') continue;
        const colIdx = cursorCol + c;
        const y = bottomEdge + (rows - 1 - r) * px;

        // South face (+Z)
        const sx = leftEdge + colIdx * px;
        textCubes.push(makeBedrockUvCube([sx, y, 0.7], [px, px, 0.7], 'primary'));
        textCubes.push(
          makeBedrockUvCube(
            [sx + 0.14, y + 0.14, 1.4],
            [px - 0.28, px - 0.28, 0.45],
            'core'
          )
        );

        // North face (-Z) — mirrored X so reading from North stays strictly left-to-right
        const nx = leftEdge + (totalCols - 1 - colIdx) * px;
        textCubes.push(makeBedrockUvCube([nx, y, -1.4], [px, px, 0.7], 'primary'));
        textCubes.push(
          makeBedrockUvCube(
            [nx + 0.14, y + 0.14, -1.85],
            [px - 0.28, px - 0.28, 0.45],
            'core'
          )
        );
      }
    }
    cursorCol += gw + gapCols;
  }

  // Ult-style glowing octagonal halo ring orbiting around the emblem
  const haloRadius = totalW / 2 + 5.8;
  const haloCubes: ReturnType<typeof makeBedrockUvCube>[] = [];
  const segCount = 8;
  for (let i = 0; i < segCount; i++) {
    const deg = (i * 360) / segCount;
    const rad = (deg * Math.PI) / 180;
    const hx = Math.cos(rad) * haloRadius;
    const hz = Math.sin(rad) * haloRadius;
    haloCubes.push(
      makeBedrockUvCube(
        [hx - 3.6, centerY - 0.55, hz - 0.55],
        [7.2, 1.1, 1.1],
        i % 2 === 0 ? 'secondary' : 'primary',
        [hx, centerY, hz],
        [0, 90 - deg, 0]
      )
    );
  }

  // 4 orbiting crystal energy sparks around the label
  const sparkRadius = haloRadius + 2.4;
  const sparkCubes: ReturnType<typeof makeBedrockUvCube>[] = [];
  for (let i = 0; i < 4; i++) {
    const deg = i * 90 + 45;
    const rad = (deg * Math.PI) / 180;
    const sx = Math.cos(rad) * sparkRadius;
    const sz = Math.sin(rad) * sparkRadius;
    const sy = centerY + (i % 2 === 0 ? 4.2 : -4.2);
    sparkCubes.push(
      makeBedrockUvCube(
        [sx - 1.15, sy - 1.15, sz - 1.15],
        [2.3, 2.3, 2.3],
        'core',
        [sx, sy, sz],
        [45, deg, 45]
      )
    );
  }

  return JSON.stringify(
    {
      format_version: '1.12.0',
      'minecraft:geometry': [
        {
          description: {
            identifier: geometryId,
            texture_width: 64,
            texture_height: 64,
            visible_bounds_width: 8,
            visible_bounds_height: 6,
            visible_bounds_offset: [0, 1.2, 0],
          },
          bones: [
            { name: 'root', pivot: [0, 0, 0], cubes: [] },
            { name: 'text_body', parent: 'root', pivot: [0, centerY, 0], cubes: textCubes },
            { name: 'halo_ring', parent: 'root', pivot: [0, centerY, 0], cubes: haloCubes },
            { name: 'orbit_sparks', parent: 'root', pivot: [0, centerY, 0], cubes: sparkCubes },
          ],
        },
      ],
    },
    null,
    2
  );
}

export function buildFloatingLabelAnimationJson(): string {
  return JSON.stringify(
    {
      format_version: '1.8.0',
      animations: {
        'animation.elemental_label.idle': {
          loop: true,
          animation_length: 8.0,
          bones: {
            text_body: {
              position: {
                '0.0': { post: [0, 0, 0], lerp_mode: 'catmullrom' },
                '2.0': { post: [0, 2.2, 0], lerp_mode: 'catmullrom' },
                '4.0': { post: [0, 0, 0], lerp_mode: 'catmullrom' },
                '6.0': { post: [0, -2.2, 0], lerp_mode: 'catmullrom' },
                '8.0': { post: [0, 0, 0], lerp_mode: 'catmullrom' },
              },
              rotation: {
                '0.0': [0, 0, 0],
                '8.0': [0, 360, 0],
              },
            },
            halo_ring: {
              position: {
                '0.0': { post: [0, 0, 0], lerp_mode: 'catmullrom' },
                '2.0': { post: [0, 1.6, 0], lerp_mode: 'catmullrom' },
                '4.0': { post: [0, 0, 0], lerp_mode: 'catmullrom' },
                '6.0': { post: [0, -1.6, 0], lerp_mode: 'catmullrom' },
                '8.0': { post: [0, 0, 0], lerp_mode: 'catmullrom' },
              },
              rotation: {
                '0.0': [16, 0, 6],
                '4.0': [16, -180, -6],
                '8.0': [16, -360, 6],
              },
            },
            orbit_sparks: {
              position: {
                '0.0': { post: [0, 0, 0], lerp_mode: 'catmullrom' },
                '2.0': { post: [0, -1.5, 0], lerp_mode: 'catmullrom' },
                '4.0': { post: [0, 0, 0], lerp_mode: 'catmullrom' },
                '6.0': { post: [0, 1.5, 0], lerp_mode: 'catmullrom' },
                '8.0': { post: [0, 0, 0], lerp_mode: 'catmullrom' },
              },
              rotation: {
                '0.0': [0, 0, 0],
                '8.0': [0, 720, 0],
              },
            },
          },
        },
      },
    },
    null,
    2
  );
}

export function buildFloatingLabelBehaviorEntityJson(kind: 'pvp' | '1v1'): string {
  const id = kind === 'pvp' ? 'elemental:label_pvp' : 'elemental:label_1v1';
  return JSON.stringify(
    {
      format_version: '1.20.80',
      'minecraft:entity': {
        description: {
          identifier: id,
          is_spawnable: false,
          is_summonable: true,
          is_experimental: false,
        },
        components: {
          'minecraft:type_family': {
            family: ['floating_label', 'inanimate'],
          },
          'minecraft:collision_box': {
            width: 0.05,
            height: 0.05,
          },
          'minecraft:damage_sensor': {
            triggers: [
              {
                cause: 'all',
                deals_damage: false,
              },
            ],
          },
          'minecraft:physics': {
            has_collision: false,
            has_gravity: false,
          },
          'minecraft:pushable': {
            is_pushable: false,
            is_pushable_by_piston: false,
          },
          'minecraft:persistent': {},
          'minecraft:fire_immune': {},
        },
        component_groups: {
          'elemental:despawning': {
            'minecraft:instant_despawn': {},
          },
        },
        events: {
          'elemental:despawn': {
            add: {
              component_groups: ['elemental:despawning'],
            },
          },
        },
      },
    },
    null,
    2
  );
}

export function buildFloatingLabelClientEntityJson(kind: 'pvp' | '1v1'): string {
  const suffix = kind === 'pvp' ? 'pvp' : '1v1';
  return JSON.stringify(
    {
      format_version: '1.10.0',
      'minecraft:client_entity': {
        description: {
          identifier: `elemental:label_${suffix}`,
          materials: {
            default: 'entity_emissive_alpha',
          },
          textures: {
            default: `textures/entity/elemental_label_${suffix}`,
          },
          geometry: {
            default: `geometry.elemental_label_${suffix}`,
          },
          animations: {
            idle: 'animation.elemental_label.idle',
          },
          scripts: {
            animate: ['idle'],
          },
          render_controllers: [`controller.render.elemental_label_${suffix}`],
        },
      },
    },
    null,
    2
  );
}

export function buildFloatingLabelRenderControllerJson(kind: 'pvp' | '1v1'): string {
  const suffix = kind === 'pvp' ? 'pvp' : '1v1';
  return JSON.stringify(
    {
      format_version: '1.8.0',
      render_controllers: {
        [`controller.render.elemental_label_${suffix}`]: {
          geometry: 'Geometry.default',
          materials: [{ '*': 'Material.default' }],
          textures: ['Texture.default'],
        },
      },
    },
    null,
    2
  );
}

export function buildBehaviorItemJson(
  itemId: string,
  iconName: string,
  displayName: string
): string {
  return JSON.stringify(
    {
      format_version: '1.20.80',
      'minecraft:item': {
        description: {
          identifier: itemId,
          menu_category: {
            category: 'equipment',
          },
        },
        components: {
          'minecraft:max_stack_size': 1,
          'minecraft:icon': iconName,
          'minecraft:display_name': {
            value: displayName,
          },
          'minecraft:hand_equipped': false,
          'minecraft:cooldown': {
            category: iconName,
            duration: 0.5,
          },
        },
      },
    },
    null,
    2
  );
}

/** Generates a Bedrock custom melee sword JSON (signature Avatar 3D role weapon) */
export function buildWeaponItemJson(
  itemId: string,
  iconName: string,
  displayName: string,
  damage: number,
  _swingCooldownSec: number
): string {
  return JSON.stringify(
    {
      format_version: '1.20.80',
      'minecraft:item': {
        description: {
          identifier: itemId,
          menu_category: {
            category: 'equipment',
            group: 'itemGroup.name.sword',
          },
        },
        components: {
          'minecraft:max_stack_size': 1,
          'minecraft:icon': iconName,
          'minecraft:display_name': {
            value: displayName,
          },
          'minecraft:hand_equipped': true,
          'minecraft:damage': Math.max(1, Math.min(7, Math.round(damage))),
          'minecraft:enchantable': {
            value: 14,
            slot: 'sword',
          },
          'minecraft:tags': {
            tags: ['minecraft:is_sword'],
          },
          // Same as vanilla swords: attack cleanly in creative without smashing blocks behind targets
          'minecraft:can_destroy_in_creative': false,
        },
      },
    },
    null,
    2
  );
}

/**
 * Generates a Bedrock 1.16.0 attachable 3D weapon geometry (.geo.json) bound to the player's
 * right hand bone (`q.item_slot_to_bone_name(c.item_slot)`). Forward is strictly -Z.
 */
export function buildWeaponGeometryJson(ability: AbilityDefinition): string {
  // Minecraft Bedrock applies an internal -24 Y-position offset to bones bound via
  // `q.item_slot_to_bone_name(c.item_slot)`. Shift every weapon's grip pivot (studio Y=14)
  // UP to Y=24 so the handle cancels the -24 offset (24 - 24 = 0) and sits squarely in the fist!
  const rootBone = ability.weaponBones.find((b) => b.name === 'weapon_root');
  const rootPivotY = rootBone ? rootBone.pivot[1] : 14;
  const boundOffsetY = 24 - rootPivotY;
  const shiftY = (v: [number, number, number]): [number, number, number] => [
    v[0],
    v[1] + boundOffsetY,
    v[2],
  ];

  const geoBones = [
    {
      name: 'rightItem',
      binding: 'q.item_slot_to_bone_name(c.item_slot)',
      pivot: [0, 0, 0],
    },
    ...ability.weaponBones.map((bone) => ({
      name: bone.name,
      parent: bone.parent ?? 'rightItem',
      pivot: toBedrockVec3(shiftY(bone.pivot)),
      cubes: bone.cubes.map((cube) => {
        const [u0, v0, u1, v1] = getRegionUvBounds(cube.region);
        const faceUv = { uv: [u0, v0], uv_size: [u1 - u0, v1 - v0] };
        return {
          origin: toBedrockOrigin(shiftY(cube.origin), cube.size),
          size: cube.size.map(round2),
          ...(cube.pivot ? { pivot: toBedrockVec3(shiftY(cube.pivot)) } : {}),
          ...(cube.rotation ? { rotation: toBedrockRot(cube.rotation) } : {}),
          uv: {
            north: faceUv,
            east: faceUv,
            south: faceUv,
            west: faceUv,
            up: faceUv,
            down: faceUv,
          },
        };
      }),
    })),
  ];

  return JSON.stringify(
    {
      format_version: '1.16.0',
      'minecraft:geometry': [
        {
          description: {
            identifier: `geometry.elemental_${ability.id}_weapon`,
            texture_width: 64,
            texture_height: 64,
            visible_bounds_width: 6,
            visible_bounds_height: 6,
            visible_bounds_offset: [0, 1.5, 0],
          },
          bones: geoBones,
        },
      ],
    },
    null,
    2
  );
}

/**
 * Generates smooth 3D weapon grip + swing animation (.animation.json) matching the preview
 * wind-up delay (`swingDelaySec`) and unique strike motion for each of the 5 role weapons.
 */
export function buildWeaponAnimationJson(
  ability: AbilityDefinition,
  params: AbilityParamsMap[ElementId]
): string {
  const swingDur = round2(Math.max(0.3, params.weaponSwingDelaySec + 0.3));

  // Sample this character's UNIQUE first-person weapon swing (whip / crescent / slam / spin / thrust!)
  const fpPos: Record<string, { post: number[]; lerp_mode: string }> = {};
  const fpRot: Record<string, { post: number[]; lerp_mode: string }> = {};
  const sampleCount = 12;
  for (let i = 0; i <= sampleCount; i++) {
    const t = i / sampleCount;
    const key = (t * swingDur).toFixed(3);
    const pose = ability.evaluateWeaponFirstPersonPose(t);
    fpPos[key] = { post: toBedrockVec3(pose.position), lerp_mode: 'catmullrom' };
    fpRot[key] = { post: toBedrockRot(pose.rotation), lerp_mode: 'catmullrom' };
  }

  const { thirdPerson: tpScale, firstPerson: fpScale } = getWeaponDisplayScale(ability);

  return JSON.stringify(
    {
      format_version: '1.8.0',
      animations: {
        // Third-person grip (opponents & F5 view):
        // `weapon_root` pivot is placed at Y=24 to cancel Bedrock's -24 bound-bone Y offset,
        // so position [0, 0, 0] anchors the handle directly at the player's palm socket.
        [`animation.${ability.id}_weapon.third_person`]: {
          loop: true,
          bones: {
            weapon_root: {
              position: [0, 0, 0],
              rotation: [72, 0, 0],
              scale: [tpScale, tpScale, tpScale],
            },
          },
        },
        // First-person grip (your own screen!):
        // Anchored directly at the bound hand pivot with a bold, heroic presence.
        [`animation.${ability.id}_weapon.first_person`]: {
          loop: true,
          bones: {
            weapon_root: {
              position: [0, 0, 0],
              rotation: [52, -16, -10],
              scale: [fpScale, fpScale, fpScale],
            },
          },
        },
        // Third-person articulated swing (unique per element, handle stays locked to palm!)
        [`animation.${ability.id}_weapon.swing_tp`]: {
          loop: false,
          animation_length: swingDur,
          bones: samplePoseMap(
            ability.weaponBones,
            swingDur,
            12,
            (name, t) => {
              const pose = ability.evaluateWeaponPose(name, t);
              if (name === 'weapon_root') {
                return {
                  ...pose,
                  position: [0, 0, 0],
                  scale: [tpScale, tpScale, tpScale],
                };
              }
              return pose;
            }
          ),
        },
        // First-person unique slash choreography across your own camera view!
        [`animation.${ability.id}_weapon.swing_fp`]: {
          loop: false,
          animation_length: swingDur,
          bones: {
            weapon_root: {
              position: fpPos,
              rotation: fpRot,
            },
          },
        },
      },
    },
    null,
    2
  );
}

export function buildWeaponAnimationControllerJson(ability: AbilityDefinition): string {
  return JSON.stringify(
    {
      format_version: '1.10.0',
      animation_controllers: {
        [`controller.animation.elemental_${ability.id}_weapon`]: {
          initial_state: 'default',
          states: {
            default: {
              // Keep grip transforms active while vanilla Bedrock handles 1P/3P left-click sword swings cleanly
              animations: [
                { third_person: '!c.is_first_person' },
                { first_person: 'c.is_first_person' },
              ],
            },
          },
        },
      },
    },
    null,
    2
  );
}

/**
 * Generates vanilla-compatible player body animations (`animations/elemental_player.animation.json`)
 * played via `player.playAnimation(...)` on every weapon swing, skill, ult charge, and ult release!
 */
export function buildPlayerAnimationsJson(paramsMap: AbilityParamsMap): string {
  const animations: Record<string, unknown> = {};

  const sampleCasterTrack = (
    ability: AbilityDefinition,
    phase: 'skill' | 'ult_charge' | 'ult_release',
    durationSec: number,
    sampleCount = 8
  ) => {
    const bodyRot: Record<string, { post: number[]; lerp_mode: string }> = {};
    const leftArmRot: Record<string, { post: number[]; lerp_mode: string }> = {};
    const rightArmRot: Record<string, { post: number[]; lerp_mode: string }> = {};

    for (let i = 0; i <= sampleCount; i++) {
      const t = i / sampleCount;
      const key = (t * durationSec).toFixed(3);
      const pose = ability.evaluateCasterPose(phase, t);
      bodyRot[key] = {
        post: toBedrockRot([pose.torsoLean, 0, 0]),
        lerp_mode: 'catmullrom',
      };
      leftArmRot[key] = {
        post: toBedrockRot(pose.leftArm),
        lerp_mode: 'catmullrom',
      };
      rightArmRot[key] = {
        post: toBedrockRot(pose.rightArm),
        lerp_mode: 'catmullrom',
      };
    }

    return {
      loop: false,
      animation_length: round2(durationSec),
      bones: {
        body: { rotation: bodyRot },
        leftArm: { rotation: leftArmRot },
        rightArm: { rotation: rightArmRot },
      },
    };
  };

  for (const ab of ABILITIES) {
    const p = paramsMap[ab.id];
    const skillDur = Math.max(0.3, p.skill.activeDurationSec);
    const chargeDur = Math.max(0.6, p.ult.castTimeSec);
    const releaseDur = Math.max(0.4, p.ult.activeDurationSec);
    const swingDur = Math.max(0.3, p.weaponSwingDelaySec + 0.3);

    animations[`animation.elemental_player.${ab.id}_skill`] = sampleCasterTrack(
      ab,
      'skill',
      skillDur
    );
    animations[`animation.elemental_player.${ab.id}_ult_charge`] = sampleCasterTrack(
      ab,
      'ult_charge',
      chargeDur
    );
    animations[`animation.elemental_player.${ab.id}_ult_release`] = sampleCasterTrack(
      ab,
      'ult_release',
      releaseDur
    );

    // Unique player body & arm choreography matching this element's martial weapon style!
    const bodySwing: Record<string, { post: number[]; lerp_mode: string }> = {};
    const rightArmSwing: Record<string, { post: number[]; lerp_mode: string }> = {};
    const leftArmSwing: Record<string, { post: number[]; lerp_mode: string }> = {};

    const swingSamples = 12;
    for (let i = 0; i <= swingSamples; i++) {
      const t = i / swingSamples;
      const key = (t * swingDur).toFixed(3);
      const pose = ab.evaluateWeaponCasterPose(t);
      bodySwing[key] = { post: toBedrockRot(pose.body), lerp_mode: 'catmullrom' };
      rightArmSwing[key] = { post: toBedrockRot(pose.rightArm), lerp_mode: 'catmullrom' };
      leftArmSwing[key] = { post: toBedrockRot(pose.leftArm), lerp_mode: 'catmullrom' };
    }

    animations[`animation.elemental_player.${ab.id}_weapon_swing`] = {
      loop: false,
      animation_length: round2(swingDur),
      bones: {
        body: { rotation: bodySwing },
        leftArm: { rotation: leftArmSwing },
        rightArm: { rotation: rightArmSwing },
      },
    };
  }

  return JSON.stringify(
    {
      format_version: '1.8.0',
      animations,
    },
    null,
    2
  );
}

export function buildWeaponRenderControllerJson(ability: AbilityDefinition): string {
  return JSON.stringify(
    {
      format_version: '1.8.0',
      render_controllers: {
        [`controller.render.elemental_${ability.id}_weapon`]: {
          geometry: 'Geometry.default',
          materials: [{ '*': 'Material.default' }],
          textures: ['Texture.default'],
        },
      },
    },
    null,
    2
  );
}

/** Links the custom Bedrock weapon item to its 3D attachable model & vanilla-compatible grip pose */
export function buildWeaponAttachableJson(ability: AbilityDefinition): string {
  return JSON.stringify(
    {
      format_version: '1.10.0',
      'minecraft:attachable': {
        description: {
          identifier: ability.weapon.itemId,
          materials: {
            default: 'entity_emissive_alpha',
          },
          textures: {
            default: `textures/entity/elemental_${ability.id}`,
          },
          geometry: {
            default: `geometry.elemental_${ability.id}_weapon`,
          },
          animations: {
            third_person: `animation.${ability.id}_weapon.third_person`,
            first_person: `animation.${ability.id}_weapon.first_person`,
          },
          scripts: {
            // Directly apply grip pose without blocking or overriding Bedrock's native left-click swing
            animate: [
              { third_person: '!c.is_first_person' },
              { first_person: 'c.is_first_person' },
            ],
          },
          render_controllers: [`controller.render.elemental_${ability.id}_weapon`],
        },
      },
    },
    null,
    2
  );
}

/**
 * Generates the heavily Japanese-commented Script API file (`scripts/main.js`)
 * where EVERY hitbox, cooldown, cast time, damage, and knockback directly reflects
 * the user's live configuration AND matches the 3D models 1-to-1!
 */
const EFFECT_LABEL_JA: Record<string, string> = {
  speed: '移動速度上昇',
  slowness: '鈍化',
  resistance: '耐性',
  jump_boost: '跳躍力上昇',
  weakness: '弱体化',
  poison: '毒',
  wither: '衰弱',
  blindness: '盲目',
  nausea: '吐き気',
  regeneration: '再生',
  mining_fatigue: '採掘速度低下',
  levitation: '浮遊',
  absorption: '衝撃吸収',
  fire_resistance: '火炎耐性',
};

function wrapLoreJa(text: string, maxChars = 22): string[] {
  const clean = text.trim();
  if (!clean) return [];
  const lines: string[] = [];
  let remaining = clean;
  while (remaining.length > maxChars) {
    // Prefer breaking on Japanese punctuation when available
    let cut = maxChars;
    for (let i = maxChars; i >= Math.floor(maxChars * 0.6); i--) {
      const ch = remaining[i];
      if (ch === '、' || ch === '。' || ch === '！' || ch === '・' || ch === ' ') {
        cut = i + 1;
        break;
      }
    }
    lines.push(remaining.slice(0, cut).trim());
    remaining = remaining.slice(cut).trim();
  }
  if (remaining) lines.push(remaining);
  return lines;
}

function buildItemLoreMap(paramsMap: AbilityParamsMap): Record<string, string[]> {
  const map: Record<string, string[]> = {};
  for (const ab of ABILITIES) {
    const p = paramsMap[ab.id];
    const effectName = ab.weapon.onHitEffectId
      ? EFFECT_LABEL_JA[ab.weapon.onHitEffectId] ?? ab.weapon.onHitEffectId
      : '';
    const effectTargetNote =
      ab.weapon.onHitEffectId === 'speed' ||
      ab.weapon.onHitEffectId === 'resistance' ||
      ab.weapon.onHitEffectId === 'jump_boost'
        ? '自分に'
        : '相手に';
    const effectLine =
      effectName && (ab.weapon.onHitDurationSec ?? 0) > 0
        ? `§e追加効果: §f${effectTargetNote}${effectName} (${ab.weapon.onHitDurationSec}秒)`
        : '';

    const weaponLines = [
      `§6【${ab.styleJa}・専用武器】 §f${ab.weapon.nameJa}`,
      `§f左クリック: §7通常攻撃 ＋ 追加効果`,
      `§f右クリック: §7固有モーションの振り攻撃`,
      `§c攻撃力: §f${Math.min(7, p.weaponDamage)}  §7|  §a間隔: §f${p.weaponSwingCooldownSec}秒`,
      ...(effectLine ? [effectLine] : []),
      ...wrapLoreJa(ab.weapon.summaryJa).map((l) => `§7${l}`),
      '§8※ドロップ不可（インベントリ固定）',
    ];
    map[ab.weapon.itemId] = weaponLines.slice(0, 18);

    const skillLines = [
      `§b【${ab.styleJa}・スキル】 §f${ab.skill.nameJa}`,
      `§e効果: §f${ab.skill.mechanicLabelJa}`,
      `§c威力: §f${p.skill.damage}  §7|  §aCT: §f${p.skill.cooldownSec}秒`,
      ...wrapLoreJa(ab.skill.mechanicDetailJa).map((l) => `§7${l}`),
      '§8※右クリックで発動 / ドロップ不可',
    ];
    map[ab.itemSkillId] = skillLines.slice(0, 18);

    const effectiveUltCastSec = (
      Math.max(12, Math.min(Math.round(p.ult.castTimeSec * 20 * 0.72), 26)) / 20
    )
      .toFixed(1)
      .replace(/\.0$/, '');
    const ultLines = [
      `§d【${ab.styleJa}・奥義】 §f${ab.ult.nameJa}`,
      `§e効果: §f${ab.ult.mechanicLabelJa}`,
      `§c威力: §f${p.ult.damage}  §7|  §aCT: §f${p.ult.cooldownSec}秒  §7|  §6待機: §f${effectiveUltCastSec}秒`,
      ...wrapLoreJa(ab.ult.mechanicDetailJa).map((l) => `§7${l}`),
      '§8※右クリックで発動 / ドロップ不可',
    ];
    map[ab.itemUltId] = ultLines.slice(0, 18);
  }
  map['elemental:gacha_scroll'] = [
    '§6§l【元素ガチャの巻物】',
    '§f右クリック: §eガチャ＆管理メニューを開く',
    '§a機能: §f1回/10連ガチャ・パッシブ装備/解除',
    '§b機能: §f解放属性の確認 ／ キル演出切替 ／ 言語切替',
    '§d天井: §f25回連続でSSR確定！ 被りはLv強化＆還元',
    '§7※コマンド: /function gacha_menu / profile',
  ];
  return map;
}

export function buildMainScriptJs(paramsMap: AbilityParamsMap): string {
  const itemLoreI18nJson = JSON.stringify(buildItemLoreMapByLang(paramsMap), null, 2);
  const roleEntries = ABILITIES.map((ab) => {
    const p = paramsMap[ab.id];
    const hpBoostAmp = Math.max(0, Math.round(p.bonusHpHearts / 2) - 1);
    return `  // 【${ab.styleJa}】コマンド: /tag @s add ${ab.roleTag}
  "${ab.roleTag}": {
    element: "${ab.id}",
    label: "${ab.styleJa}",
    nameJa: "${ab.nameJa}",
    bonusHpHearts: ${p.bonusHpHearts},          // 増加する最大ハート数（${p.bonusHpHearts * 2} HP分）
    healthBoostAmplifier: ${p.bonusHpHearts > 0 ? hpBoostAmp : -1}, // health_boostの強さ（-1なら無効）
    weaponId: "${ab.weapon.itemId}",            // 自動配布される専用3D武器ID
    weaponName: "${ab.weapon.nameJa}",
    weaponDamage: ${Math.min(7, p.weaponDamage)},            // 専用武器のダメージ（最大7）
    weaponSwingDelaySec: ${p.weaponSwingDelaySec},       // 振りかぶり待機時間（秒）
    weaponSwingCooldownSec: ${p.weaponSwingCooldownSec}, // 次の攻撃までの間隔（秒）
    weaponOnHitEffect: "${ab.weapon.onHitEffectId ?? ''}",
    weaponOnHitSec: ${ab.weapon.onHitDurationSec ?? 0},
    weaponOnHitAmp: ${ab.weapon.onHitAmplifier ?? 0},
    weaponOnHitKnockback: ${ab.weapon.onHitKnockback ?? 0},
    skillId: "${ab.itemSkillId}",               // 自動配布される通常スキル巻物ID
    skillName: "${ab.skill.nameJa}",
    skillIcon: "textures/items/elemental_${ab.id}_skill",
    ultId: "${ab.itemUltId}",                   // 自動配布されるウルト奥義巻物ID
    ultName: "${ab.ult.nameJa}"
  }`;
  }).join(',\n\n');

  const configEntries = ABILITIES.map((ab) => {
    const p = paramsMap[ab.id];
    const skillEvalCfg = {
      ...ab.skill,
      travelDistance: p.skill.travelDistance,
      hitbox: {
        ...ab.skill.hitbox,
        width: p.skill.hitboxWidth,
        height: p.skill.hitboxHeight,
        depth: p.skill.hitboxDepth,
      },
    };
    const ultEvalCfg = {
      ...ab.ult,
      travelDistance: p.ult.travelDistance,
      hitbox: {
        ...ab.ult.hitbox,
        width: p.ult.hitboxWidth,
        height: p.ult.hitboxHeight,
        depth: p.ult.hitboxDepth,
      },
    };
    const skillHitboxTrackJson = JSON.stringify(
      buildHitboxTrack(ab.evaluateSkillHitboxOffset, skillEvalCfg, 20)
    );
    const ultHitboxTrackJson = JSON.stringify(
      buildUltHitboxTrack(ab, p.ult, 20)
    );
    return `  // ------------------------------------------------------------------------
  // 【${ab.styleJa}】${ab.nameJa}（${ab.avatarMotifJa}）
  // ------------------------------------------------------------------------
  "${ab.itemSkillId}": {
    element: "${ab.id}",
    displayName: "${ab.skill.nameJa}",       // 画面に表示される技名
    isUlt: false,                            // 通常スキル
    entityId: "${ab.entitySkillId}",         // 召喚する3DモデルエンティティID
    mechanic: "${ab.skill.mechanicId}",      // この技固有のアクション種別
    mechanicLabel: "${ab.skill.mechanicLabelJa}",
    damage: ${p.skill.damage},               // 与えるダメージ（2 = ハート1個）
    cooldownSec: ${p.skill.cooldownSec},     // 再使用までの待ち時間（秒）
    castTimeSec: ${p.skill.castTimeSec},     // 発動前の待機・構え時間（秒）
    activeDurationSec: ${p.skill.activeDurationSec}, // 攻撃モデルの再生時間（秒）
    travelDistance: ${p.skill.travelDistance},       // 前方へ進む距離（ブロック）
    knockbackH: ${p.skill.knockbackHorizontal},      // 横方向の吹っ飛び強さ
    knockbackV: ${p.skill.knockbackVertical},        // 上方向の打ち上げ強さ
    effectId: "${ab.skill.effectId ?? ''}",          // 付与する状態異常（空なら無し）
    effectDurationSec: ${ab.skill.effectDurationSec ?? 0},
    effectAmplifier: ${ab.skill.effectAmplifier ?? 0},
    particleId: "${ab.skill.particleId}",            // 補助パーティクル（最小限のみ）
    particleCount: ${ab.skill.particleCount},        // 1回の発生個数
    // ▼ 発動した自分自身への反動（画面揺れ＆鈍足）
    selfShakeIntensity: ${p.skill.selfShakeIntensity},     // 画面揺れの強さ（0で無効）
    selfShakeDurationSec: ${p.skill.selfShakeDurationSec}, // 画面揺れの長さ（秒）
    selfSlowDurationSec: ${p.skill.selfSlowDurationSec},   // 自分に掛かる鈍足の秒数（0で無効）
    selfSlowAmplifier: ${p.skill.selfSlowAmplifier},       // 鈍足レベル（0=I, 1=II, 2=III...）
    followCasterDuringCharge: false,                       // 通常スキルはその場から発射
    chargeOffsetForward: 0,
    // ▼ 3Dモデルと1:1で一致する当たり判定サイズ（単位：ブロック）
    hitbox: {
      width: ${p.skill.hitboxWidth},
      height: ${p.skill.hitboxHeight},
      depth: ${p.skill.hitboxDepth},
      offsetForward: ${ab.skill.hitbox.offsetForward},
      centerY: ${ab.skill.hitbox.centerY}
    },
    hitboxTrack: ${skillHitboxTrackJson}
  },
  "${ab.itemUltId}": {
    element: "${ab.id}",
    displayName: "${ab.ult.nameJa}",         // ウルト名
    isUlt: true,                             // ウルト（待機モーションあり）
    entityId: "${ab.entityUltId}",           // 召喚するウルト3DモデルID
    mechanic: "${ab.ult.mechanicId}",        // この奥義固有のアクション種別
    mechanicLabel: "${ab.ult.mechanicLabelJa}",
    damage: ${p.ult.damage},                 // 与えるダメージ（大技）
    cooldownSec: ${p.ult.cooldownSec},       // クールタイム（秒）
    castTimeSec: ${p.ult.castTimeSec},       // 発動前の待機モーション時間（秒）★相手が見て避けられる時間
    activeDurationSec: ${p.ult.activeDurationSec}, // 攻撃の持続・アニメ時間（秒）
    travelDistance: ${p.ult.travelDistance},       // 前進距離（ブロック）
    knockbackH: ${p.ult.knockbackHorizontal},      // 横吹っ飛び
    knockbackV: ${p.ult.knockbackVertical},        // 打ち上げ
    effectId: "${ab.ult.effectId ?? ''}",
    effectDurationSec: ${ab.ult.effectDurationSec ?? 0},
    effectAmplifier: ${ab.ult.effectAmplifier ?? 0},
    particleId: "${ab.ult.particleId}",
    particleCount: ${ab.ult.particleCount},
    // ▼ ウルト発動時の自分自身への反動（画面揺れ＆重い鈍足）
    selfShakeIntensity: ${p.ult.selfShakeIntensity},
    selfShakeDurationSec: ${p.ult.selfShakeDurationSec},
    selfSlowDurationSec: ${p.ult.selfSlowDurationSec},
    selfSlowAmplifier: ${p.ult.selfSlowAmplifier},
    // ▼ 待機モーション中に術者へ追従するか（falseなら最初から前方に離れて出現！）
    followCasterDuringCharge: ${p.ultFollowCaster},
    chargeOffsetForward: ${p.ultFollowCaster ? 0 : p.ultChargeOffsetForward},
    // ▼ ウルトの3Dモデルと完全一致する当たり判定（ブロック）
    hitbox: {
      width: ${p.ult.hitboxWidth},
      height: ${p.ult.hitboxHeight},
      depth: ${p.ult.hitboxDepth},
      offsetForward: ${ab.ult.hitbox.offsetForward},
      centerY: ${ab.ult.hitbox.centerY}
    },
    hitboxTrack: ${ultHitboxTrackJson}
  }`;
  }).join(',\n\n');

  return `// ============================================================================
// Elemental Craft PvP - メインスクリプト (Minecraft Bedrock Script API)
// ============================================================================
// 【役職(tag)の使い方】
// チャット欄で以下のようにタグを付けると、専用武器・スキル・ウルトが自動配布され、
// 最大HPが増加し、画面下（アクションバー）にクールタイムが常時表示されます！
${ABILITIES.map((ab) => `//   /tag @s add ${ab.roleTag.padEnd(10)} → ${ab.styleJa}・${ab.nameJa}`).join('\n')}
//
// 【改造のヒント】
// 下の ROLE_CONFIG と ABILITY_CONFIG の数字を書き換えるだけで、
// 威力・画面揺れ・自分への鈍足・増加HP・クールタイムを自由に変更できます！
// ============================================================================

import { world, system, ItemStack, ItemLockMode } from "@minecraft/server";
import { ActionFormData, ModalFormData } from "@minecraft/server-ui";

// ▼ 役職(tag)ごとの自動配布・HP増加設定
const ROLE_CONFIG = {
${roleEntries}
};

// ▼ 全${ABILITIES.length}属性・合計${ABILITIES.length * 2}技の設定テーブル（ここを書き換えて改造してください）
const ABILITY_CONFIG = {
${configEntries}
};

// 全役職アイテムID集合（役職切り替え時の古いアイテム回収用）＆専用武器→役職マップ
const ROLE_TAG_LIST = Object.keys(ROLE_CONFIG);
const ROLE_TAG_SET = new Set(ROLE_TAG_LIST);
const ALL_ROLE_ITEM_IDS = new Set();
const WEAPON_ROLE_MAP = {};
for (const role of Object.values(ROLE_CONFIG)) {
  ALL_ROLE_ITEM_IDS.add(role.weaponId);
  ALL_ROLE_ITEM_IDS.add(role.skillId);
  ALL_ROLE_ITEM_IDS.add(role.ultId);
  WEAPON_ROLE_MAP[role.weaponId] = role;
}

// 全3D技モデル（VFXエンティティ）のtypeId集合（絶対に攻撃・浮遊・ノックバック対象にしないため！）
const ALL_VFX_ENTITY_IDS = new Set();
for (const cfg of Object.values(ABILITY_CONFIG)) {
  if (cfg.entityId) ALL_VFX_ENTITY_IDS.add(cfg.entityId);
}

// 現在再生中の3D技エンティティID集合（ワールド再開・チャンク再読込時の取り残し消去用）
const activeVfxIds = new Set();

// 練習用ダミー（全属性のgetEntitiesから自動ヒットするよう type_family: ["training_dummy", "mob"]）
const DUMMY_ENTITY_ID = "elemental:training_dummy";
const DUMMY_DPS_WINDOW_MS = 5000;
const DUMMY_RESET_IDLE_MS = 6000;
const dummyStatsMap = new Map();

// 浮き文字キルランキング（非表示・無敵・当たり判定なし）
const RANKING_ENTITY_ID = "elemental:ranking_text";

// pvp / 1v1 タグ付き防具立て頭上の3D発光浮き文字（ウルト同等の3D発光モデル）
const LABEL_PVP_ENTITY_ID = "elemental:label_pvp";
const LABEL_1V1_ENTITY_ID = "elemental:label_1v1";
const LABEL_OFFSET_Y = 2.45;
const LABEL_SECOND_OFFSET_Y = 3.55;

// ロビー・PvP・1v1・ワープ座標と状態管理
const LOBBY_SPAWN_LOC = { x: 0, y: 70, z: 0 };
const PVP_ARENA_SPAWN_LOC = { x: 1210, y: 73, z: 210 };
const PVP_DROP_REMOVE_LOBBY_Y = 56;
const WARP_BOX_MIN_X = -134;
const WARP_BOX_MAX_X = 127;
const WARP_BOX_MIN_Y = 0;
const WARP_BOX_MAX_Y = 16;
const WARP_BOX_MIN_Z = -87;
const WARP_BOX_MAX_Z = 195;

// ロビーに戻るカウントダウン状態 ＆ 各種状態保護マップ
const lobbyReturnMap = new Map();
const lobbyReturnKillIds = new Set();
let lobbyReturnSeq = 0;
const noFallUntilMap = new Map();
const noFallImpactShieldUntilMap = new Map();
const wasPvpLobbySet = new Set();
const warpBoxCooldownMap = new Map();
const pressurePlateLaunchCooldownMap = new Map();
const LAUNCH_PLATE_BLOCK_IDS = new Set([
  "minecraft:light_weighted_pressure_plate", // 金（軽量用）感圧版
  "minecraft:heavy_weighted_pressure_plate", // 銀・鉄（重量用）感圧版
]);
const armorStandWarpCooldownMap = new Map();
const pendingResetOnSpawn = new Set();

// 各役職アイテム（武器・スキル・奥義）に自動付与する多言語Lore
const ITEM_LORE_MAP_I18N = ${itemLoreI18nJson};
const ITEM_LORE_MAP = ITEM_LORE_MAP_I18N.ja;

// プレイヤーごとのクールタイム記録 { "playerId:itemId": 解禁時刻(ms) }
const cooldownMap = new Map();

// 専用武器の命中追加効果間隔記録 { playerId: 次に効果が入る時刻(ms) }
const weaponOnHitCooldownMap = new Map();

// 専用武器の右クリック攻撃クールタイム記録 { playerId: 次に振れる時刻(ms) }
const weaponSwingCooldownMap = new Map();

// 現在チャージ中（ウルト待機モーション中）のプレイヤーID集合
const castingPlayers = new Set();

// 現在武器を振り抜いている最中のプレイヤーID集合
const swingingPlayers = new Set();

// 前回確認した役職タグ記録 { playerId: roleTag }（役職変更時のみHP全回復＆装備入れ替え）
const activeRoleMap = new Map();

// 現在ウルト演出で3人称カメラへ切り替え中のプレイヤーID集合（必ず元へ戻すため管理）
const cameraOverridePlayers = new Set();

// スニーク長押し回復の継続ステップ数 { playerId: steps(0.25秒単位) }
const sneakHoldStepsMap = new Map();

// スニーク回復の開始待ち（0.25秒 × 10 = 2.5秒）
const SNEAK_HEAL_DELAY_STEPS = 10;

// 直近のPvP攻撃者記録（燃焼・毒・落下死などのキル判定用）{ victimId: { attackerId, at } }
const lastAttackerMap = new Map();

// キルされた時にリスポーン直後も相手の残り体力（回復前）を見せるための保留通知 { victimId: { text, at } }
const pendingKillerHpNoticeMap = new Map();

// アクションバーの重要通知を一定時間上書きしないための期限マップ { playerId: { text, until } }
const actionBarHoldMap = new Map();

// 死亡後リスポーン時にも確実に全役職タグ＆装備を解除するためのプレイヤーID集合
const pendingClearRoleOnSpawn = new Set();

// コンボ記録 { playerId: { count, lastAt } }（3.5秒以内の連続命中でカウント＆音程上昇）
const comboMap = new Map();
const COMBO_WINDOW_MS = 3500;

// 連続キル記録 { playerId: streak }（死亡でリセット）
const killStreakMap = new Map();

// 現在クールタイム進行中のキー集合（解禁された瞬間を検知して通知音を鳴らす）
const cooldownActiveKeys = new Set();
const activeEmberMines = [];
const mirrorTransferMap = new Map();
const MIST_REWIND_MS = 3000;
const MIST_HISTORY_MAX_MS = 4500;
const mistHistoryMap = new Map();

// オーラ演出用の軽量カウンタ
let globalAuraStep = 0;

// ホスト負荷軽減キャッシュ（スコアボードオブジェクト・カスタム称号・毎ティックのタグ一覧）
const objectiveCache = new Map();
let scoreboardsInitialized = false;
const customPrefixCache = new Map();
const playerLangCache = new Map();

function getPlayerTagSet(player) {
  try {
    if (typeof player.getTags === "function") {
      return new Set(player.getTags());
    }
  } catch {
    // 非対応環境ではnullを返しhasTagへフォールバック
  }
  return null;
}

function playerHasTagFast(player, tag, tagSet = null) {
  if (tagSet) return tagSet.has(tag);
  try {
    return player.hasTag(tag);
  } catch {
    return false;
  }
}

// 直近で誰かにダメージを与えた時刻（負けても参加ボーナスを渡すため）
const lastDealtDamageAtMap = new Map();

// ============================================================================
// ★ コイン経済・ガチャ（属性解放＆軽量パッシブ）・キル数ランク演出
// ============================================================================
const GACHA_SCROLL_ID = "elemental:gacha_scroll";
const GACHA_COST_SINGLE = 300;
const GACHA_COST_TEN = 2900;
const GACHA_PITY_MAX = 25;

const BASE_ELEMENT_SET = new Set(["fire", "water", "earth", "air", "lightning"]);
const SR_UNLOCKABLE_ELEMENTS = ["magma", "metal", "blood", "sand", "plant"];
const SSR_UNLOCKABLE_ELEMENTS = ["mist", "mirror", "sonic", "comet", "smoke"];
const KILL_UNLOCK_REQUIREMENTS = {
  combustion: 50,
  avatar: 100,
  spirit: 500,
  cosmic: 1000,
};
const KILL_UNLOCKABLE_ELEMENTS = Object.keys(KILL_UNLOCK_REQUIREMENTS);
const UNLOCKABLE_ELEMENTS = [...SR_UNLOCKABLE_ELEMENTS, ...SSR_UNLOCKABLE_ELEMENTS, ...KILL_UNLOCKABLE_ELEMENTS];

const SCORE_OBJECTIVES = [
  ["ec_coins", "ECコイン"],
  ["ec_kills", "EC累計キル"],
  ["ec_pity", "ECガチャ天井"],
  ["ec_pulls", "ECガチャ回数"],
];

const MAX_PASSIVE_LEVEL = 4;

// ガチャ排出パッシブ一覧（最大Lv4 / 1つ装備可能）
const PASSIVE_LIST = [
  { id: "swift_start",   name: "疾風の初手",   rarity: "R",   desc: "スキル発動時に短時間スピードI" },
  { id: "iron_heart",    name: "鉄壁の構え",   rarity: "R",   desc: "スニーク回復の開始が少し早い" },
  { id: "combo_edge",    name: "連撃の勘",     rarity: "R",   desc: "5コンボ時のRUSH加速を延長" },
  { id: "vampiric_edge", name: "勝者の余韻",   rarity: "SR",  desc: "キル時に吸収ハート＆再生付与" },
  { id: "bounty_hunter", name: "賞金稼ぎ",     rarity: "SR",  desc: "獲得コイン量アップ(+15〜60%)" },
  { id: "ult_charger",   name: "奥義の閃き",   rarity: "SSR", desc: "5コンボごとに奥義CTを短縮" },
  { id: "crit_master",   name: "会心の極意",   rarity: "SSR", desc: "会心ヒット(CRIT)の威力アップ" },
  { id: "quick_step",    name: "瞬足の呼吸",   rarity: "SSR", desc: "キル直後にスピードIIを付与" },
];
const PASSIVE_BY_ID = {};
for (const pv of PASSIVE_LIST) {
  PASSIVE_BY_ID[pv.id] = pv;
}

// 累計キル数で解放されるランク＆初期見た目・演出
const RANK_TIERS = [
  { id: "apprentice",        minKills: 0,   label: "見習い",     tag: "§7[見習い]",     killFx: "heart",      killName: "ハート",           killParticle: "minecraft:heart_particle",       auraFx: "none",  auraParticle: null },
  { id: "challenger",        minKills: 3,   label: "挑戦者",     tag: "§a[挑戦者]",     killFx: "flame",      killName: "炎花",             killParticle: "minecraft:basic_flame_particle", auraFx: "none",  auraParticle: null },
  { id: "adept",             minKills: 8,   label: "熟練者",     tag: "§b[熟練者]",     killFx: "spark",      killName: "蒼雷スパーク",     killParticle: "minecraft:critical_hit_emitter", auraFx: "water", auraParticle: "minecraft:water_splash_particle" },
  { id: "elite",             minKills: 15,  label: "精鋭",       tag: "§d[精鋭]",       killFx: "happy",      killName: "翠閃",             killParticle: "minecraft:villager_happy",       auraFx: "flame", auraParticle: "minecraft:basic_flame_particle" },
  { id: "master",            minKills: 25,  label: "達人",       tag: "§6[達人]",       killFx: "totem",      killName: "黄金トーテム",     killParticle: "minecraft:totem_particle",       auraFx: "endrod",auraParticle: "minecraft:endrod" },
  { id: "overlord",          minKills: 40,  label: "覇王",       tag: "§c§l[覇王]",     killFx: "overlord",   killName: "覇王の光嵐",       killParticle: "minecraft:totem_particle",       auraFx: "flame", auraParticle: "minecraft:basic_flame_particle" },
  { id: "combustion_master", minKills: 50,  label: "爆炎の覇者", tag: "§4§l[爆炎の覇者]", killFx: "combustion", killName: "第三の眼・爆閃", killParticle: "minecraft:basic_flame_particle", auraFx: "flame", auraParticle: "minecraft:basic_flame_particle" },
  { id: "avatar_master",     minKills: 100,  label: "輪廻の極み", tag: "§b§l[輪廻の極み]", killFx: "endrod",     killName: "四元素・神光",     killParticle: "minecraft:endrod",               auraFx: "endrod",auraParticle: "minecraft:endrod" },
  { id: "spirit_master",     minKills: 500,  label: "霊界の導手", tag: "§d§l[霊界の導手]", killFx: "spirit",     killName: "調和の霊光",       killParticle: "minecraft:endrod",               auraFx: "endrod",auraParticle: "minecraft:endrod" },
  { id: "cosmic_master",     minKills: 1000, label: "星神の化身", tag: "§6§l[星神の化身]", killFx: "cosmic",     killName: "七輪の超新星",     killParticle: "minecraft:totem_particle",       auraFx: "endrod",auraParticle: "minecraft:endrod" },
];

// 自由に選べるキル演出一覧（OFF・ランク自動含む）
const KILL_EFFECT_PRESETS = [
  { id: "none",       name: "なし（OFF）",         particle: null,                                  ringParticle: null, count: 0 },
  { id: "auto",       name: "ランク自動連動",      particle: null,                                  ringParticle: null, count: 0 },
  { id: "heart",      name: "ハート",              particle: "minecraft:heart_particle",            ringParticle: null, count: 10 },
  { id: "flame",      name: "炎花",                particle: "minecraft:basic_flame_particle",      ringParticle: null, count: 12 },
  { id: "spark",      name: "蒼雷スパーク",        particle: "minecraft:critical_hit_emitter",      ringParticle: null, count: 12 },
  { id: "happy",      name: "翠閃",                particle: "minecraft:villager_happy",            ringParticle: null, count: 12 },
  { id: "totem",      name: "黄金トーテム",        particle: "minecraft:totem_particle",            ringParticle: null, count: 14 },
  { id: "overlord",   name: "覇王の光嵐",          particle: "minecraft:totem_particle",            ringParticle: "minecraft:basic_flame_particle", count: 16 },
  { id: "combustion", name: "第三の眼・爆閃",      particle: "minecraft:basic_flame_particle",      ringParticle: "minecraft:lava_particle", count: 14 },
  { id: "endrod",     name: "四元素・神光",        particle: "minecraft:endrod",                    ringParticle: "minecraft:endrod", count: 14 },
  { id: "spirit",     name: "調和の霊光",          particle: "minecraft:endrod",                    ringParticle: "minecraft:portal_reverse_particle", count: 16 },
  { id: "cosmic",     name: "七輪の超新星",        particle: "minecraft:totem_particle",            ringParticle: "minecraft:endrod", count: 18 },
  { id: "water",      name: "水飛沫バースト",      particle: "minecraft:water_splash_particle",     ringParticle: null, count: 14 },
  { id: "lava",       name: "マグマ飛沫",          particle: "minecraft:lava_particle",             ringParticle: null, count: 12 },
  { id: "note",       name: "音符シンフォニー",    particle: "minecraft:note_particle",             ringParticle: null, count: 12 },
  { id: "portal",     name: "星霜ポータル",        particle: "minecraft:portal_reverse_particle",   ringParticle: null, count: 10 },
];

// 自由に選べる常時オーラ（自身につくパーティクル）一覧（OFF・ランク自動含む）
const AURA_EFFECT_PRESETS = [
  { id: "none",        name: "なし（OFF）",      particle: null },
  { id: "auto",        name: "ランク自動連動",   particle: null },
  { id: "water",       name: "水しぶき",         particle: "minecraft:water_splash_particle" },
  { id: "flame",       name: "炎のオーラ",       particle: "minecraft:basic_flame_particle" },
  { id: "endrod",      name: "白光・星屑",       particle: "minecraft:endrod" },
  { id: "heart",       name: "ハート",           particle: "minecraft:heart_particle" },
  { id: "happy",       name: "翠の煌めき",       particle: "minecraft:villager_happy" },
  { id: "spark",       name: "火花スパーク",     particle: "minecraft:critical_hit_emitter" },
  { id: "lava",        name: "マグマ粒",         particle: "minecraft:lava_particle" },
  { id: "note",        name: "音符オーラ",       particle: "minecraft:note_particle" },
  { id: "smoke",       name: "霧煙オーラ",       particle: "minecraft:basic_smoke_particle" },
  { id: "white_smoke", name: "白霧オーラ",       particle: "minecraft:white_smoke_particle" },
  { id: "redstone",    name: "紅塵オーラ",       particle: "minecraft:redstone_wire_dust_particle" },
];

function ensureScoreboards() {
  if (scoreboardsInitialized && objectiveCache.size >= SCORE_OBJECTIVES.length) return;
  for (const [id, title] of SCORE_OBJECTIVES) {
    if (objectiveCache.has(id)) continue;
    try {
      let obj = world.scoreboard.getObjective(id);
      if (!obj) {
        obj = world.scoreboard.addObjective(id, title);
      }
      if (obj) objectiveCache.set(id, obj);
    } catch {
      // 既に作成済み / 非対応環境では無視
    }
  }
  if (objectiveCache.size >= SCORE_OBJECTIVES.length) {
    scoreboardsInitialized = true;
  }
}

function getOrCreateObjective(objectiveId) {
  const cached = objectiveCache.get(objectiveId);
  if (cached) return cached;
  ensureScoreboards();
  const obj = objectiveCache.get(objectiveId) || world.scoreboard.getObjective(objectiveId);
  if (obj) {
    objectiveCache.set(objectiveId, obj);
    return obj;
  }
  return null;
}

function getScore(player, objectiveId) {
  try {
    const obj = getOrCreateObjective(objectiveId);
    if (!obj || !player.scoreboardIdentity) return 0;
    const val = obj.getScore(player.scoreboardIdentity);
    return typeof val === "number" ? val : 0;
  } catch {
    objectiveCache.delete(objectiveId);
    scoreboardsInitialized = false;
    return 0;
  }
}

function setScore(player, objectiveId, value) {
  try {
    const obj = getOrCreateObjective(objectiveId);
    if (!obj) return;
    obj.setScore(player, Math.max(0, Math.round(value)));
  } catch {
    objectiveCache.delete(objectiveId);
    scoreboardsInitialized = false;
    // フォールバック：無名環境などでスコア書き込み失敗時は無視
  }
}

function addScore(player, objectiveId, delta) {
  const next = Math.max(0, getScore(player, objectiveId) + Math.round(delta));
  setScore(player, objectiveId, next);
  return next;
}

function isElementUnlocked(player, roleTag) {
  if (BASE_ELEMENT_SET.has(roleTag)) return true;
  if (KILL_UNLOCK_REQUIREMENTS[roleTag] !== undefined) {
    try {
      if (player.hasTag(roleTag + "_a") || player.hasTag("ec_u_" + roleTag)) return true;
      return getScore(player, "ec_kills") >= KILL_UNLOCK_REQUIREMENTS[roleTag];
    } catch {
      return false;
    }
  }
  try {
    return player.hasTag(roleTag + "_a") || player.hasTag("ec_u_" + roleTag);
  } catch {
    return false;
  }
}

function unlockElement(player, roleTag) {
  try {
    player.addTag(roleTag + "_a");
  } catch {
    // 無視
  }
}

/**
 * 累計キル数が解放条件に到達していれば、自動で役職解放タグ（*_a）を付与して祝福します
 */
function syncKillUnlocks(player, announce = true, tagSet = null, preloadedKills = null) {
  if (!player || !player.isValid()) return;
  const locked = KILL_UNLOCKABLE_ELEMENTS.filter(
    (roleTag) =>
      !playerHasTagFast(player, roleTag + "_a", tagSet) &&
      !playerHasTagFast(player, "ec_u_" + roleTag, tagSet)
  );
  if (locked.length === 0) return;
  const kills = preloadedKills !== null ? preloadedKills : getScore(player, "ec_kills");
  for (const roleTag of locked) {
    const req = KILL_UNLOCK_REQUIREMENTS[roleTag];
    if (kills < req || !ROLE_CONFIG[roleTag]) continue;
    unlockElement(player, roleTag);
    if (!announce) continue;
    try {
      world.sendMessage(
        "§6§l[伝説役職解放] §f" +
          player.name +
          " §eが累計 " +
          req +
          " キル達成！ 新役職【§c" +
          ROLE_CONFIG[roleTag].label +
          "・" +
          ROLE_CONFIG[roleTag].nameJa +
          "§e】が自動解放されました！"
      );
      player.playSound("random.levelup", { volume: 1.0, pitch: 1.15 });
      player.playSound("block.beacon.activate", { volume: 0.9, pitch: 1.25 });
      player.onScreenDisplay.setTitle("§6§l★ 役職解放 ★", {
        subtitle: "§e【" + ROLE_CONFIG[roleTag].label + "・" + ROLE_CONFIG[roleTag].nameJa + "】(" + req + "キル達成)",
        fadeInDuration: 3,
        stayDuration: 45,
        fadeOutDuration: 12,
      });
    } catch {
      // 無視
    }
  }
}

function getPassiveLevel(player, passiveId) {
  try {
    for (let lv = MAX_PASSIVE_LEVEL; lv >= 1; lv--) {
      if (player.hasTag("ec_p_" + passiveId + "_" + lv)) return lv;
    }
  } catch {
    // 無視
  }
  return 0;
}

function setPassiveLevel(player, passiveId, level) {
  for (let lv = 1; lv <= MAX_PASSIVE_LEVEL; lv++) {
    try {
      if (player.hasTag("ec_p_" + passiveId + "_" + lv)) {
        player.removeTag("ec_p_" + passiveId + "_" + lv);
      }
    } catch {
      // 無視
    }
  }
  if (level >= 1) {
    try {
      player.addTag("ec_p_" + passiveId + "_" + Math.min(MAX_PASSIVE_LEVEL, level));
    } catch {
      // 無視
    }
  }
}

function getEquippedPassiveId(player) {
  for (const pv of PASSIVE_LIST) {
    try {
      if (player.hasTag("ec_eq_" + pv.id) && getPassiveLevel(player, pv.id) > 0) {
        return pv.id;
      }
    } catch {
      // 無視
    }
  }
  return null;
}

function setEquippedPassiveId(player, passiveId) {
  for (const pv of PASSIVE_LIST) {
    try {
      if (player.hasTag("ec_eq_" + pv.id)) {
        player.removeTag("ec_eq_" + pv.id);
      }
    } catch {
      // 無視
    }
  }
  if (passiveId && PASSIVE_BY_ID[passiveId]) {
    try {
      player.addTag("ec_eq_" + passiveId);
    } catch {
      // 無視
    }
  }
}

function getEquippedPassiveLevel(player, passiveId) {
  return getEquippedPassiveId(player) === passiveId ? getPassiveLevel(player, passiveId) : 0;
}

function getRankTierForKills(kills) {
  let chosen = RANK_TIERS[0];
  for (const tier of RANK_TIERS) {
    if (kills >= tier.minKills) chosen = tier;
  }
  return chosen;
}

function getNextRankTierForKills(kills) {
  for (const tier of RANK_TIERS) {
    if (kills < tier.minKills) return tier;
  }
  return null;
}

function getSelectedCosmeticTier(player, kills, tagSet = null) {
  const maxTier = getRankTierForKills(kills);
  for (const tier of RANK_TIERS) {
    if (playerHasTagFast(player, "ec_cos_" + tier.id, tagSet)) return tier;
  }
  return maxTier;
}

function getCustomPrefixText(player) {
  if (customPrefixCache.has(player.id)) {
    return customPrefixCache.get(player.id);
  }
  try {
    const val = player.getDynamicProperty("ec_custom_prefix");
    const cleaned = typeof val === "string" ? val.trim().slice(0, 24) : "";
    customPrefixCache.set(player.id, cleaned);
    return cleaned;
  } catch {
    // 無視
  }
  return "";
}

function setCustomPrefixText(player, text) {
  try {
    const cleaned = String(text ?? "").replace(/[\\r\\n]+/g, "").trim().slice(0, 24);
    player.setDynamicProperty("ec_custom_prefix", cleaned);
    customPrefixCache.set(player.id, cleaned);
    return cleaned;
  } catch {
    return "";
  }
}

// ============================================================================
// ★ 多言語切替（日本語 / English / 中文 / 한국어 / Español）
// ============================================================================
const LANG_OPTIONS = [
  { id: "ja", label: "日本語 (Japanese)", short: "日本語" },
  { id: "en", label: "English", short: "English" },
  { id: "zh", label: "中文 (简体)", short: "中文" },
  { id: "ko", label: "한국어 (Korean)", short: "한국어" },
  { id: "es", label: "Español (Spanish)", short: "Español" },
];
const LANG_SET = new Set(LANG_OPTIONS.map((o) => o.id));

const I18N_UI = {
  ja: {
    mainTitle: "§6§l元素ガチャ＆管理メニュー",
    coins: "§f所持コイン: §e{v}",
    pityShort: "§fSSR天井まで: §dあと {v} 回",
    prefixRow: "§f名前の左側: §b{label} §7(累計 {kills} キル)",
    equippedPassive: "§f装備パッシブ: {v}",
    unequipped: "§7未装備",
    unlockedCount: "§f解放済み追加属性: §b{a} / {b}",
    killFxRow: "§fキル演出: §d{v}",
    auraRow: "§f粒子: §a{v}",
    langRow: "§f言語 / Language: §e{v}",
    btnPull1: "§e1回ガチャを引く §7(300コイン)",
    btnPull10: "§6§l10連ガチャを引く §7(2900コイン)",
    btnReturnLobby: "§cロビーに戻る §7(ロビー即ワープ / PvP3秒静止)",
    lobbyBlockedMsg: "§c[ロビー帰還] §f1v1対戦中は使用できません！",
    lobbyBlockedBar: "§c1v1中はロビー帰還不可！",
    lobbyAlreadyMsg: "§e[ロビー帰還] §fすでにカウントダウン中です。",
    lobbyStartMsg: "§e[ロビー帰還] §f3秒間攻撃を受けず立ち止まるとロビーへ戻ります…",
    lobbyCountdownBar: "§e§lロビー帰還まで §c{s}秒 §7(移動・被弾でキャンセル)",
    lobbyCancelHurtMsg: "§c[ロビー帰還] §f攻撃を受けたためキャンセルしました。",
    lobbyCancelHurtBar: "§c被弾によりロビー帰還キャンセル",
    lobbyCancelMoveMsg: "§c[ロビー帰還] §f動いたためキャンセルしました。",
    lobbyCancelMoveBar: "§c移動によりロビー帰還キャンセル",
    lobbyWarpInstantMsg: "§a[ロビー] §fロビーへワープしました！",
    lobbyDoneMsg: "§a[ロビー帰還] §fロビーへ戻りました。（コイン増減なし）",
    btnPassive: "§aパッシブ管理（装備・解除）",
    btnElements: "§b解放済み属性の確認",
    btnElementsLobby: "§b役職・スキルの選択 ＆ 詳細確認",
    btnSkillSelect: "§a§lスキルの選択・変更",
    btnSkillInfo: "§b§lスキル内容の確認",
    skillSelectTitle: "§a§lスキルの選択・変更",
    skillSelectHintLobby: "§a▶ 解放済みスキルを押すとその場で切り替わります",
    skillSelectHintNoLobby: "§7※スキルの変更はロビーでのみ可能です",
    elemInfoHint: "§7▶ 属性を押すと武器・スキル・奥義の詳細を確認できます",
    btnSelectRole: "§a§lこの役職・スキルに変更する",
    roleChangedMsg: "§a[役職変更] §f【{role}】を選択しました！",
    roleChangedBar: "§a役職選択: §f{role}",
    roleChangeLobbyOnlyMsg: "§c[役職変更] §fロビー滞在中のみ変更できます。",
    pvpNoRoleMsg: "§c[PvP] §f先に書物の「スキルの選択・変更」から役職を選んでください。",
    pvpNoRoleBar: "§c⚠ 先に役職を選択してください",
    lobbyHudCoins: "§6コイン §f{c}",
    lobbyHudSkill: "§eスキル §f{s}",
    lobbyHudKills: "§cキル §f{k}",
    lobbyHudNone: "§7未選択",
    lobbyHudPvpReady: "§bPvP待機",
    btnCosmetic: "§d見た目・称号・ランク管理",
    btnLanguage: "§e言語設定 / Language",
    btnClose: "§7閉じる",
    btnBack: "§7戻る",
    btnBackMain: "§7メインメニューへ戻る",
    selectedTag: "[選択中] ",
    autoSuffix: " §7(自動)",
    manualSuffix: " §7(手動)",
    noneLabel: "なし（OFF）",
    customPrefixLabel: "カスタム: ",
    langTitle: "§e§l言語設定 / Language",
    langBody: "§f現在の言語: §e{v}\\n\\n§7元素の巻物メニュー・通知・クールタイム表示の言語を切り替えます。\\n§7設定はプレイヤーごとに保存されます。",
    langSavedMsg: "§e[言語設定] §f言語を {v} に変更しました。",
    langSavedBar: "§e言語: §f{v}",
    gachaResultTitle: "§6§lガチャ結果",
    pullResultHead: "§6§l{n}連の結果:",
    afterCoins: "§f残りコイン: §e{v}",
    refund: " §7(被り還元 +{v})",
    noCoins: "§cコインが足りません！\\n§f必要: §e{cost} §f/ 所持: §e{coins}\\n§7PvPで戦ってコインを集めよう！",
    btnAgain1: "§eもう一度1回引く §7(300コイン)",
    passiveTitle: "§a§lパッシブ管理（装備・解除）",
    currentEquip: "§f現在の装備: ",
    ownedPassives: "§f所持パッシブ: §e{a} / {b}種",
    passiveHint: "§7※タップで装備 / 装備中のものをタップすると解除",
    btnUnequip: "§c✖ 装備を外す（解除）",
    equippedTag: "§a§l[装備中] §r",
    btnGoGacha: "§eガチャを引いて入手する",
    passiveUnequipMsg: "§7[パッシブ解除] 装備を外しました。",
    passiveUnequipBar: "§7パッシブ装備を解除しました",
    passiveEquipMsg: "§a[パッシブ装備] §f{name} Lv{lv}/{max} §7({desc})",
    passiveEquipBar: "§aパッシブ装備: §f{name} Lv{lv}",
    elemTitle: "§b§l解放済み属性一覧",
    curRole: "§f現在の役職: ",
    unselected: "§7未選択",
    extraUnlocked: "§f追加属性解放: §b{a} / {b}",
    secBase: "§f【基本5属性（最初から解放）】",
    secSr: "§f【SR追加5属性（ガチャSR枠60%で解放）】",
    secSsr: "§6【SSR特殊5属性（ガチャSSR枠60%で解放）】",
    secKill: "§c【キル数解放4属性（50 / 100 / 500 / 1000）】",
    inUseTag: "[使用中] ",
    unlockedTag: " §a解放済",
    lockedTag: " [未解放]",
    killLocked: " [あと{rem}キル ({cur}/{req})]",
    killDone: "{req}キル達成",
    elemFooter: "§7※下のボタンを押すと能力の詳細を確認できます（役職切替不可）",
    elemFilterUnlocked: "§a✔ 解放済のみ ({n})",
    elemFilterAll: "§b◆ 全属性を見る ({n})",
    elemFilterLocked: "§8🔒 未解放 ({n})",
    elemLobbyCanSelect: "§a▶ 属性を選んでスキルを変更できます",
    elemLobbyViewOnly: "§7※ロビーでスキルを変更できます（現在は閲覧のみ）",
    elemKillsShort: "§cキル数: §f{n}",
    elemUnlockedSummary: "§a解放済み: §f{a} / {b}",
    elemNoneInTab: "§7この区分に該当する属性はありません",
    detailHp: "§f最大HP増加: §c+{h} ♥ §7(+{hp} HP)",
    detailStatus: "§f状態: ",
    detailTierBase: "§a基本属性",
    detailTierSr: "§bSR追加属性",
    detailTierSsr: "§6SSR特殊属性",
    detailTierKill: "§cキル解放属性",
    detailUnlockCmd: "§7切替コマンド: §f/function role_{id}  §7(tag: {tag})",
    detailLockedSr: "§8未解放（ガチャSR枠 60%で解放）",
    detailLockedSsr: "§8未解放（ガチャSSR枠 60%で解放）",
    detailLockedKill: "§8未解放（累計{req}キルで解放 / 現在 {cur}/{req}）",
    detailWeaponHead: "§6§l▼ 専用武器",
    detailSkillHead: "§b§l▼ スキル",
    detailUltHead: "§d§l▼ 奥義",
    cosTitle: "§d§l見た目・称号・ランク管理",
    totalKills: "§f累計キル: §e{v} キル",
    nextRank: " §7(次ランクまであと {v} キル)",
    maxRank: " §6(最高ランク達成！)",
    prefixLine: "§f名前の左側: §b{v}",
    killFxLine: "§fキル演出: §d{v}",
    auraLine: "§f自身パーティクル: §a{v}",
    cosHint: "§7※すべてOFFや自由な組み合わせに変更できます",
    btnPref: "§b名前の左側の名前（称号）を変更",
    btnKillFx: "§dキル演出を変更",
    btnAura: "§a自身につくパーティクルを変更",
    btnAllOff: "§cすべてOFFにする（表示なし）",
    btnAllAuto: "§eすべてランク自動に戻す",
    prefTitle: "§b§l名前の左側（称号・ランク表示）",
    curSetting: "§f現在の設定: ",
    sampleDisp: "§f表示例: ",
    prefHint: "§7解放条件に関わらず自由に変更・OFFにできます。",
    btnPrefNone: "なし（OFF・表示しない）",
    btnPrefAuto: "ランク自動連動（現在のキル数に応じる）",
    btnPrefCustom: "自由入力でカスタム名を設定",
    customPrefTitle: "§b§lカスタム称号の設定",
    customPrefLabel: "§f名前の左側に付ける名前を入力\\n§7（空欄にするとOFFになります / 色コード § 例: §b[神]）",
    customPrefPlaceholder: "例: §b[元素使い]",
    killTitle: "§d§lキル演出の選択",
    killHint: "§7選ぶとすぐ試し演出が出ます。OFFや自由変更もOK！",
    auraTitle: "§a§l自身につくパーティクルの選択",
    auraHint: "§7常時まとうパーティクルを自由に選べます（OFF可）。",
    hudSkill: "スキル",
    hudUlt: "奥義",
    hudCasting: "§e技を詠唱中です…",
    hudCooldown: "§7[{name}] クールタイム中: {s}秒",
    btnDummy: "§c練習用ダミー（設置 / 撤去）",
    dummyTitle: "§c§l練習用ダミー管理",
    dummyBody: "§f目の前3mにダメージ＆DPS計測用の木製ダミーを設置できます。\\n§7・スキル / 奥義 / 武器の左・右クリックすべて対応\\n§7・HPは自動全回復（倒れません）\\n§7・6秒間攻撃しないと自動で計測リセット",
    btnDummySpawn: "§aダミーを目の前に設置",
    btnDummyClear: "§cダミーをすべて撤去",
    dummyIdleTag: "§e§l練習用ダミー\\n§7攻撃してDPS計測",
    dummyStatsTag: "§e§l練習用ダミー\\n§c直撃: {hit} §7| §6DPS: {dps} §7| §f合計: {total}",
    dummyHitBar: "§c[ダミー] §f直撃 §c{hit} §7| §6DPS {dps} §7| §f合計 {total}",
    dummySpawnMsg: "§a[練習用ダミー] §f目の前に設置しました！ §7(撤去: /function dummy_clear)",
    dummyClearMsg: "§e[練習用ダミー] §f{n} 体のダミーを撤去しました。",
    dummyNoneMsg: "§7[練習用ダミー] 撤去対象のダミーは見つかりませんでした。",
    rankingSpawnMsg: "§a[ランキング] §fキル数ランキングの浮き文字を設置しました！ §7(撤去: /function ranking_clear)",
    rankingClearMsg: "§e[ランキング] §f{n} 個のランキング表示を撤去しました。",
    rankingNoneMsg: "§7[ランキング] 撤去対象のランキング表示はありません。",
    gachaHeader: "§6§l=== 元素ガチャ結果（{n}連） ===",
    gachaSummary: "§7残りコイン: §e{coins}{refund}  §7|  SSR天井まで: §d{pity}回",
    gachaRefundInline: " §7(被り還元 +{v})",
    noCoinsChat: "§c[ガチャ] コインが足りません！（必要: {cost} / 所持: {coins}）§7PvPで戦って稼ごう！",
    noCoinsBar: "§cコイン不足！ ({coins}/{cost})",
    ssrTitle: "§6§l★ SSR GET! ★",
    newSsrElem: "§6§l[SSR NEW特殊属性解放] §e【{label}・{name}】§r§7 (tag付与: {id}_a / /function role_{id})",
    newSrElem: "§d§l[NEW属性解放] §b【{label}・{name}】§r§7 (tag付与: {id}_a / /function role_{id})",
    passiveNew: "{r} §aNEW §f{name} Lv1 §7({desc}){eq}",
    passiveAutoEq: " §e[自動装備]",
    passiveLvUp: "{r} §eLvUP! §f{name} Lv{from}→Lv{to}",
    passiveMaxRefund: "{r} §7{name} (MAX被り → +{refund}コイン還元)",
    coinsGain: "§e+{amt} コイン §7({reason} / 所持: {total})",
    coinsAdded: "§e+500 コイン付与しました！（所持: {total}）",
    reasonGoodFight: "善戦ボーナス",
    reasonJoin: "参加ボーナス",
    reasonKill: "撃破",
    reasonKillStreak: "撃破＋連勝",
    reasonKillBounty: "撃破＋賞金首討伐!",
    killMsg: "§a§l[KILL] §f{victim} §a撃破！ §e+\${coins} §7| §aHP全回復＆スキル即回復",
    bountyClaim: "§6§l[賞金首討伐] §f{killer} §eが §c{victim} §eの連勝を止め、賞金 +{bounty} を獲得！",
    bountyStart: "§c§l[賞金首発生] §f{killer} §eが3連勝！ 倒すと賞金 +150 コイン！",
    rankUpMsg: "§e§l[RANK UP!] §f{tag} §eに昇格！ 新しいキル演出『§d{fx}§e』が解放されました！",
    rankUpTitle: "§e§lRANK UP! {tag}",
    rankUpSub: "§dキル演出『{fx}』解放！",
    streakSub: "§f{victim} §aを撃破！ §e+\${coins}",
    streak5: "§e§lUNSTOPPABLE! ({n}連勝)",
  },
  en: {
    mainTitle: "§6§lElemental Gacha & Menu",
    coins: "§fCoins: §e{v}",
    pityShort: "§fSSR Pity: §d{v} left",
    prefixRow: "§fTitle Prefix: §b{label} §7({kills} Kills)",
    equippedPassive: "§fPassive: {v}",
    unequipped: "§7None",
    unlockedCount: "§fUnlocked Extras: §b{a} / {b}",
    killFxRow: "§fKill FX: §d{v}",
    auraRow: "§fAura: §a{v}",
    langRow: "§fLanguage: §e{v}",
    btnPull1: "§ePull x1 §7(300 Coins)",
    btnPull10: "§6§lPull x10 §7(2900 Coins)",
    btnReturnLobby: "§cReturn to Lobby §7(Instant in lobby / 3s still)",
    lobbyBlockedMsg: "§c[Lobby] §fCannot use during a 1v1 match!",
    lobbyBlockedBar: "§cDisabled during 1v1!",
    lobbyAlreadyMsg: "§e[Lobby] §fCountdown already in progress.",
    lobbyStartMsg: "§e[Lobby] §fStand still without taking damage for 3s to return...",
    lobbyCountdownBar: "§e§lReturning in §c{s}s §7(Move/Hit cancels)",
    lobbyCancelHurtMsg: "§c[Lobby] §fCanceled because you took damage.",
    lobbyCancelHurtBar: "§cReturn canceled (damaged)",
    lobbyCancelMoveMsg: "§c[Lobby] §fCanceled because you moved.",
    lobbyCancelMoveBar: "§cReturn canceled (moved)",
    lobbyWarpInstantMsg: "§a[Lobby] §fWarped to lobby!",
    lobbyDoneMsg: "§a[Lobby] §fReturned to lobby. (No coins awarded)",
    btnPassive: "§aPassives (Equip / Remove)",
    btnElements: "§bUnlocked Elements",
    btnElementsLobby: "§bSelect Role / Skill & Details",
    btnSkillSelect: "§a§lSelect / Switch Skill",
    btnSkillInfo: "§b§lView Skill Details",
    skillSelectTitle: "§a§lSelect / Switch Skill",
    skillSelectHintLobby: "§a▶ Tap any unlocked skill to switch immediately",
    skillSelectHintNoLobby: "§7*Skills can only be changed in the lobby",
    elemInfoHint: "§7▶ Tap any element to inspect weapon, skill, and ult",
    btnSelectRole: "§a§lSelect This Role / Skill",
    roleChangedMsg: "§a[Role] §fSelected [{role}]!",
    roleChangedBar: "§aRole: §f{role}",
    roleChangeLobbyOnlyMsg: "§c[Role] §fYou can only change roles in the lobby.",
    pvpNoRoleMsg: "§c[PvP] §fPlease select a role from the scroll first.",
    pvpNoRoleBar: "§c⚠ Select a role first",
    lobbyHudCoins: "§6Coins §f{c}",
    lobbyHudSkill: "§eSkill §f{s}",
    lobbyHudKills: "§cKills §f{k}",
    lobbyHudNone: "§7None",
    lobbyHudPvpReady: "§bPvP Ready",
    btnCosmetic: "§dCosmetics / Title / Rank",
    btnLanguage: "§eLanguage Settings",
    btnClose: "§7Close",
    btnBack: "§7Back",
    btnBackMain: "§7Back to Main Menu",
    selectedTag: "[Selected] ",
    autoSuffix: " §7(Auto)",
    manualSuffix: " §7(Manual)",
    noneLabel: "None (OFF)",
    customPrefixLabel: "Custom: ",
    langTitle: "§e§lLanguage Settings",
    langBody: "§fCurrent: §e{v}\\n\\n§7Switch the language for Elemental Scroll menus, notices, and HUD cooldowns.\\n§7Saved individually for each player.",
    langSavedMsg: "§e[Language] §fSwitched to {v}.",
    langSavedBar: "§eLanguage: §f{v}",
    gachaResultTitle: "§6§lGacha Results",
    pullResultHead: "§6§l{n}x Pull Results:",
    afterCoins: "§fRemaining Coins: §e{v}",
    refund: " §7(Dup refund +{v})",
    noCoins: "§cNot enough coins!\\n§fNeed: §e{cost} §f/ Have: §e{coins}\\n§7Play PvP to earn coins!",
    btnAgain1: "§ePull x1 Again §7(300 Coins)",
    passiveTitle: "§a§lPassives (Equip / Remove)",
    currentEquip: "§fEquipped: ",
    ownedPassives: "§fOwned Passives: §e{a} / {b}",
    passiveHint: "§7*Tap to equip / tap equipped passive to unequip",
    btnUnequip: "§c✖ Unequip Current Passive",
    equippedTag: "§a§l[Equipped] §r",
    btnGoGacha: "§ePull Gacha to Unlock",
    passiveUnequipMsg: "§7[Passive] Unequipped.",
    passiveUnequipBar: "§7Passive unequipped",
    passiveEquipMsg: "§a[Passive] §f{name} Lv{lv}/{max} §7({desc})",
    passiveEquipBar: "§aEquipped: §f{name} Lv{lv}",
    elemTitle: "§b§lUnlocked Elements",
    curRole: "§fCurrent Style: ",
    unselected: "§7None",
    extraUnlocked: "§fExtra Unlocked: §b{a} / {b}",
    secBase: "§f[Base 5 Elements (Unlocked)]",
    secSr: "§f[SR Extra 5 (60% on SR Pull)]",
    secSsr: "§6[SSR Special 5 (60% on SSR Pull)]",
    secKill: "§c[Kill Unlock 4 (50 / 100 / 500 / 1000 Kills)]",
    inUseTag: "[Active] ",
    unlockedTag: " §aUnlocked",
    lockedTag: " [Locked]",
    killLocked: " [{rem} kills left ({cur}/{req})]",
    killDone: "{req} kills",
    elemFooter: "§7*Tap any element below to view ability details (view only)",
    elemFilterUnlocked: "§a✔ Unlocked ({n})",
    elemFilterAll: "§b◆ All Elements ({n})",
    elemFilterLocked: "§8🔒 Locked ({n})",
    elemLobbyCanSelect: "§a▶ Tap any unlocked element to switch",
    elemLobbyViewOnly: "§7*Switch skills in lobby (view only here)",
    elemKillsShort: "§cKills: §f{n}",
    elemUnlockedSummary: "§aUnlocked: §f{a} / {b}",
    elemNoneInTab: "§7No elements in this tab",
    detailHp: "§fBonus HP: §c+{h} ♥ §7(+{hp} HP)",
    detailStatus: "§fStatus: ",
    detailTierBase: "§aBase Element",
    detailTierSr: "§bSR Extra",
    detailTierSsr: "§6SSR Special",
    detailTierKill: "§cKill Unlock",
    detailUnlockCmd: "§7Switch cmd: §f/function role_{id}  §7(tag: {tag})",
    detailLockedSr: "§8Locked (60% chance on SR gacha pull)",
    detailLockedSsr: "§8Locked (60% chance on SSR gacha pull)",
    detailLockedKill: "§8Locked ({req} total kills / now {cur}/{req})",
    detailWeaponHead: "§6§l▼ Signature Weapon",
    detailSkillHead: "§b§l▼ Skill",
    detailUltHead: "§d§l▼ Ultimate",
    cosTitle: "§d§lCosmetics / Title / Rank",
    totalKills: "§fTotal Kills: §e{v}",
    nextRank: " §7({v} to next rank)",
    maxRank: " §6(Max rank!)",
    prefixLine: "§fTitle Prefix: §b{v}",
    killFxLine: "§fKill FX: §d{v}",
    auraLine: "§fAura Particles: §a{v}",
    cosHint: "§7*All cosmetics can be customized or turned OFF",
    btnPref: "§bChange Name Prefix (Title)",
    btnKillFx: "§dChange Kill Effect",
    btnAura: "§aChange Aura Particles",
    btnAllOff: "§cTurn All OFF",
    btnAllAuto: "§eReset All to Rank Auto",
    prefTitle: "§b§lName Prefix (Title / Rank)",
    curSetting: "§fCurrent: ",
    sampleDisp: "§fPreview: ",
    prefHint: "§7Freely switch or hide regardless of rank.",
    btnPrefNone: "None (OFF)",
    btnPrefAuto: "Auto Rank (based on kills)",
    btnPrefCustom: "Enter Custom Title",
    customPrefTitle: "§b§lCustom Title",
    customPrefLabel: "§fEnter prefix text shown before your name\\n§7(Leave blank to turn OFF / Color code § e.g. §b[God])",
    customPrefPlaceholder: "e.g. §b[Bender]",
    killTitle: "§d§lSelect Kill Effect",
    killHint: "§7Selecting previews the effect immediately.",
    auraTitle: "§a§lSelect Aura Particles",
    auraHint: "§7Always shown around you (can be OFF).",
    hudSkill: "Skill",
    hudUlt: "Ult",
    hudCasting: "§eCasting ability...",
    hudCooldown: "§7[{name}] Cooldown: {s}s",
    btnDummy: "§cTraining Dummy (Spawn / Clear)",
    dummyTitle: "§c§lTraining Dummy",
    dummyBody: "§fSpawn a wooden dummy 3m ahead to measure damage & DPS.\\n§7- Works with skills, ults, melee & weapon swings\\n§7- Auto-heals to full HP (never dies)\\n§7- Stats reset automatically after 6s idle",
    btnDummySpawn: "§aSpawn Dummy Ahead",
    btnDummyClear: "§cClear All Dummies",
    dummyIdleTag: "§e§lTraining Dummy\\n§7Attack to test DPS",
    dummyStatsTag: "§e§lTraining Dummy\\n§cHit: {hit} §7| §6DPS: {dps} §7| §fTotal: {total}",
    dummyHitBar: "§c[Dummy] §fHit §c{hit} §7| §6DPS {dps} §7| §fTotal {total}",
    dummySpawnMsg: "§a[Dummy] §fSpawned ahead! §7(Clear: /function dummy_clear)",
    dummyClearMsg: "§e[Dummy] §fRemoved {n} dummy(s).",
    dummyNoneMsg: "§7[Dummy] No training dummies found.",
    rankingSpawnMsg: "§a[Ranking] §fKill ranking hologram placed! §7(Clear: /function ranking_clear)",
    rankingClearMsg: "§e[Ranking] §fRemoved {n} ranking display(s).",
    rankingNoneMsg: "§7[Ranking] No ranking displays found.",
    gachaHeader: "§6§l=== Elemental Gacha Results (x{n}) ===",
    gachaSummary: "§7Coins: §e{coins}{refund}  §7|  SSR Pity: §d{pity} left",
    gachaRefundInline: " §7(Refund +{v})",
    noCoinsChat: "§c[Gacha] Not enough coins! (Need: {cost} / Have: {coins}) §7Earn coins in PvP!",
    noCoinsBar: "§cNot enough coins! ({coins}/{cost})",
    ssrTitle: "§6§l★ SSR GET! ★",
    newSsrElem: "§6§l[SSR NEW ELEMENT] §e[{label} - {name}]§r§7 (tag: {id}_a / /function role_{id})",
    newSrElem: "§d§l[NEW ELEMENT] §b[{label} - {name}]§r§7 (tag: {id}_a / /function role_{id})",
    passiveNew: "{r} §aNEW §f{name} Lv1 §7({desc}){eq}",
    passiveAutoEq: " §e[Auto-Equipped]",
    passiveLvUp: "{r} §eLvUP! §f{name} Lv{from}→Lv{to}",
    passiveMaxRefund: "{r} §7{name} (MAX dup → +{refund} coins)",
    coinsGain: "§e+{amt} Coins §7({reason} / Total: {total})",
    coinsAdded: "§e+500 coins added! (Total: {total})",
    reasonGoodFight: "Good Fight Bonus",
    reasonJoin: "Match Bonus",
    reasonKill: "Elimination",
    reasonKillStreak: "Elim + Streak",
    reasonKillBounty: "Elim + Bounty!",
    killMsg: "§a§l[KILL] §f{victim} §aeliminated! §e+\${coins} §7| §aFull HP & Skill reset",
    bountyClaim: "§6§l[BOUNTY] §f{killer} §eended §c{victim}§e's streak for +{bounty} coins!",
    bountyStart: "§c§l[BOUNTY] §f{killer} §eis on a 3-kill streak! (+150 coin bounty)",
    rankUpMsg: "§e§l[RANK UP!] §f{tag} §e! Unlocked kill FX '{fx}'!",
    rankUpTitle: "§e§lRANK UP! {tag}",
    rankUpSub: "§dUnlocked FX: {fx}",
    streakSub: "§fEliminated {victim}! §e+\${coins}",
    streak5: "§e§lUNSTOPPABLE! ({n} Streak)",
  },
  zh: {
    mainTitle: "§6§l元素扭蛋与管理菜单",
    coins: "§f持有金币: §e{v}",
    pityShort: "§f距SSR保底: §d还差 {v} 次",
    prefixRow: "§f称号前缀: §b{label} §7(累计 {kills} 击杀)",
    equippedPassive: "§f已装被动: {v}",
    unequipped: "§7未装备",
    unlockedCount: "§f已解锁追加属性: §b{a} / {b}",
    killFxRow: "§f击杀特效: §d{v}",
    auraRow: "§f光环粒子: §a{v}",
    langRow: "§f语言 / Language: §e{v}",
    btnPull1: "§e单抽扭蛋 §7(300金币)",
    btnPull10: "§6§l十连扭蛋 §7(2900金币)",
    btnReturnLobby: "§c返回大厅 §7(大厅瞬移 / PvP静止3秒)",
    lobbyBlockedMsg: "§c[返回大厅] §f1v1对战中无法使用！",
    lobbyBlockedBar: "§c1v1中无法返回大厅！",
    lobbyAlreadyMsg: "§e[返回大厅] §f已在倒计时中。",
    lobbyStartMsg: "§e[返回大厅] §f原地静止且3秒内不受攻击将返回大厅…",
    lobbyCountdownBar: "§e§l返回大厅倒计时 §c{s}秒 §7(移动或受伤取消)",
    lobbyCancelHurtMsg: "§c[返回大厅] §f因受到攻击已取消。",
    lobbyCancelHurtBar: "§c受伤已取消返回大厅",
    lobbyCancelMoveMsg: "§c[返回大厅] §f因移动已取消。",
    lobbyCancelMoveBar: "§c移动已取消返回大厅",
    lobbyWarpInstantMsg: "§a[大厅] §f已传送回大厅！",
    lobbyDoneMsg: "§a[返回大厅] §f已返回大厅。（无金币奖励）",
    btnPassive: "§a被动管理（装备/卸下）",
    btnElements: "§b查看已解锁属性",
    btnElementsLobby: "§b选择职业・技能与详情",
    btnSkillSelect: "§a§l选择・切换技能",
    btnSkillInfo: "§b§l查看技能详情",
    skillSelectTitle: "§a§l选择・切换技能",
    skillSelectHintLobby: "§a▶ 点击已解锁技能即可立即切换",
    skillSelectHintNoLobby: "§7※仅可在大厅切换技能",
    elemInfoHint: "§7▶ 点击属性可查看武器・技能・奥义详情",
    btnSelectRole: "§a§l切换为此职业・技能",
    roleChangedMsg: "§a[职业切换] §f已选择【{role}】！",
    roleChangedBar: "§a职业: §f{role}",
    roleChangeLobbyOnlyMsg: "§c[职业切换] §f仅在大厅中可以切换职业。",
    pvpNoRoleMsg: "§c[PvP] §f请先在书本中选择一个职业。",
    pvpNoRoleBar: "§c⚠ 请先选择职业",
    lobbyHudCoins: "§6金币 §f{c}",
    lobbyHudSkill: "§e技能 §f{s}",
    lobbyHudKills: "§c击杀 §f{k}",
    lobbyHudNone: "§7未选",
    lobbyHudPvpReady: "§bPvP待机",
    btnCosmetic: "§d外观・称号・段位管理",
    btnLanguage: "§e语言设置 / Language",
    btnClose: "§7关闭",
    btnBack: "§7返回",
    btnBackMain: "§7返回主菜单",
    selectedTag: "[已选择] ",
    autoSuffix: " §7(自动)",
    manualSuffix: " §7(手动)",
    noneLabel: "无（OFF）",
    customPrefixLabel: "自定义: ",
    langTitle: "§e§l语言设置 / Language",
    langBody: "§f当前语言: §e{v}\\n\\n§7切换元素卷轴菜单、提示与冷却显示的语言。\\n§7每位玩家可独立保存。",
    langSavedMsg: "§e[语言设置] §f已切换为 {v}。",
    langSavedBar: "§e语言: §f{v}",
    gachaResultTitle: "§6§l扭蛋结果",
    pullResultHead: "§6§l{n}连结果:",
    afterCoins: "§f剩余金币: §e{v}",
    refund: " §7(重复返还 +{v})",
    noCoins: "§c金币不足！\\n§f需要: §e{cost} §f/ 持有: §e{coins}\\n§7参与PvP赚取金币吧！",
    btnAgain1: "§e再抽1次 §7(300金币)",
    passiveTitle: "§a§l被动管理（装备/卸下）",
    currentEquip: "§f当前装备: ",
    ownedPassives: "§f持有被动: §e{a} / {b}种",
    passiveHint: "§7※点击装备 / 点击已装备项可卸下",
    btnUnequip: "§c✖ 卸下当前被动",
    equippedTag: "§a§l[装备中] §r",
    btnGoGacha: "§e前往扭蛋获取",
    passiveUnequipMsg: "§7[被动] 已卸下。",
    passiveUnequipBar: "§7已卸下被动",
    passiveEquipMsg: "§a[被动装备] §f{name} Lv{lv}/{max} §7({desc})",
    passiveEquipBar: "§a已装备: §f{name} Lv{lv}",
    elemTitle: "§b§l已解锁属性一览",
    curRole: "§f当前流派: ",
    unselected: "§7未选择",
    extraUnlocked: "§f追加属性解锁: §b{a} / {b}",
    secBase: "§f【基础5属性（默认解锁）】",
    secSr: "§f【SR追加5属性（扭蛋SR 60%解锁）】",
    secSsr: "§6【SSR特殊5属性（扭蛋SSR 60%解锁）】",
    secKill: "§c【击杀解锁4属性（50 / 100 / 500 / 1000）】",
    inUseTag: "[使用中] ",
    unlockedTag: " §a已解锁",
    lockedTag: " [未解锁]",
    killLocked: " [还差{rem}击杀 ({cur}/{req})]",
    killDone: "达成{req}击杀",
    elemFooter: "§7※点击下方属性按钮可查看能力详情（仅查看）",
    elemFilterUnlocked: "§a✔ 已解锁 ({n})",
    elemFilterAll: "§b◆ 全部属性 ({n})",
    elemFilterLocked: "§8🔒 未解锁 ({n})",
    elemLobbyCanSelect: "§a▶ 点击已解锁属性即可切换",
    elemLobbyViewOnly: "§7※在大厅可切换技能（当前仅查看）",
    elemKillsShort: "§c击杀: §f{n}",
    elemUnlockedSummary: "§a已解锁: §f{a} / {b}",
    elemNoneInTab: "§7此分类暂无属性",
    detailHp: "§f最大HP加成: §c+{h} ♥ §7(+{hp} HP)",
    detailStatus: "§f状态: ",
    detailTierBase: "§a基础属性",
    detailTierSr: "§bSR追加属性",
    detailTierSsr: "§6SSR特殊属性",
    detailTierKill: "§c击杀解锁属性",
    detailUnlockCmd: "§7切换指令: §f/function role_{id}  §7(tag: {tag})",
    detailLockedSr: "§8未解锁（扭蛋SR 60%概率解锁）",
    detailLockedSsr: "§8未解锁（扭蛋SSR 60%概率解锁）",
    detailLockedKill: "§8未解锁（累计{req}击杀 / 当前 {cur}/{req}）",
    detailWeaponHead: "§6§l▼ 专属武器",
    detailSkillHead: "§b§l▼ 技能",
    detailUltHead: "§d§l▼ 奥义",
    cosTitle: "§d§l外观・称号・段位管理",
    totalKills: "§f累计击杀: §e{v}",
    nextRank: " §7(距下一段位还差 {v})",
    maxRank: " §6(已达最高段位！)",
    prefixLine: "§f称号前缀: §b{v}",
    killFxLine: "§f击杀特效: §d{v}",
    auraLine: "§f自身粒子: §a{v}",
    cosHint: "§7※可自由组合或全部关闭",
    btnPref: "§b修改称号前缀",
    btnKillFx: "§d修改击杀特效",
    btnAura: "§a修改自身粒子",
    btnAllOff: "§c全部关闭（OFF）",
    btnAllAuto: "§e全部恢复段位自动",
    prefTitle: "§b§l称号前缀设置",
    curSetting: "§f当前设置: ",
    sampleDisp: "§f预览效果: ",
    prefHint: "§7无视解锁条件自由切换或关闭。",
    btnPrefNone: "无（关闭）",
    btnPrefAuto: "段位自动（按击杀数）",
    btnPrefCustom: "自定义称号文本",
    customPrefTitle: "§b§l自定义称号",
    customPrefLabel: "§f输入显示在名字左侧的称号\\n§7（留空则关闭 / 颜色代码 § 例: §b[神]）",
    customPrefPlaceholder: "例: §b[元素使]",
    killTitle: "§d§l选择击杀特效",
    killHint: "§7选择时会立即预览效果。",
    auraTitle: "§a§l选择自身光环粒子",
    auraHint: "§7常驻显示在身旁（可关闭）。",
    hudSkill: "技能",
    hudUlt: "奥义",
    hudCasting: "§e技能吟唱中…",
    hudCooldown: "§7[{name}] 冷却中: {s}秒",
    btnDummy: "§c训练假人（放置 / 清除）",
    dummyTitle: "§c§l训练假人管理",
    dummyBody: "§f在前方3m放置用于测试伤害与DPS的木制假人。\\n§7・支持技能 / 奥义 / 武器左右键全部攻击\\n§7・自动回满生命值（不会死亡）\\n§7・6秒未攻击自动重置统计",
    btnDummySpawn: "§a在前方放置假人",
    btnDummyClear: "§c清除所有假人",
    dummyIdleTag: "§e§l训练假人\\n§7攻击以测试DPS",
    dummyStatsTag: "§e§l训练假人\\n§c单次: {hit} §7| §6DPS: {dps} §7| §f总计: {total}",
    dummyHitBar: "§c[假人] §f单次 §c{hit} §7| §6DPS {dps} §7| §f总计 {total}",
    dummySpawnMsg: "§a[训练假人] §f已在前方放置！ §7(清除: /function dummy_clear)",
    dummyClearMsg: "§e[训练假人] §f已清除 {n} 个假人。",
    dummyNoneMsg: "§7[训练假人] 未找到可清除的假人。",
    rankingSpawnMsg: "§a[排行榜] §f已放置击杀排行榜浮空文字！ §7(清除: /function ranking_clear)",
    rankingClearMsg: "§e[排行榜] §f已清除 {n} 个排行榜显示。",
    rankingNoneMsg: "§7[排行榜] 未找到排行榜显示。",
    gachaHeader: "§6§l=== 元素扭蛋结果（{n}连） ===",
    gachaSummary: "§7剩余金币: §e{coins}{refund}  §7|  SSR保底: §d还差{pity}次",
    gachaRefundInline: " §7(重复返还 +{v})",
    noCoinsChat: "§c[扭蛋] 金币不足！（需要: {cost} / 持有: {coins}）§7参与PvP赚取金币吧！",
    noCoinsBar: "§c金币不足！ ({coins}/{cost})",
    ssrTitle: "§6§l★ SSR GET! ★",
    newSsrElem: "§6§l[SSR 新特殊属性] §e【{label}・{name}】§r§7 (tag: {id}_a / /function role_{id})",
    newSrElem: "§d§l[新属性解锁] §b【{label}・{name}】§r§7 (tag: {id}_a / /function role_{id})",
    passiveNew: "{r} §aNEW §f{name} Lv1 §7({desc}){eq}",
    passiveAutoEq: " §e[自动装备]",
    passiveLvUp: "{r} §e升级! §f{name} Lv{from}→Lv{to}",
    passiveMaxRefund: "{r} §7{name} (满级重复 → +{refund}金币)",
    coinsGain: "§e+{amt} 金币 §7({reason} / 持有: {total})",
    coinsAdded: "§e已发放 +500 金币！（持有: {total}）",
    reasonGoodFight: "鏖战奖励",
    reasonJoin: "参与奖励",
    reasonKill: "击杀",
    reasonKillStreak: "击杀＋连胜",
    reasonKillBounty: "击杀＋终结赏金!",
    killMsg: "§a§l[KILL] §f击杀 {victim}！ §e+\${coins} §7| §a回满HP＆技能重置",
    bountyClaim: "§6§l[赏金终结] §f{killer} §e终结了 §c{victim} §e的连胜，获得 +{bounty} 赏金！",
    bountyStart: "§c§l[赏金目标] §f{killer} §e已达成3连胜！击杀可获 +150 金币！",
    rankUpMsg: "§e§l[段位晋升!] §f{tag} §e！解锁击杀特效『§d{fx}§e』！",
    rankUpTitle: "§e§lRANK UP! {tag}",
    rankUpSub: "§d解锁特效『{fx}』！",
    streakSub: "§f击杀 {victim}！ §e+\${coins}",
    streak5: "§e§lUNSTOPPABLE! ({n}连胜)",
  },
  ko: {
    mainTitle: "§6§l원소 가챠 및 관리 메뉴",
    coins: "§f보유 코인: §e{v}",
    pityShort: "§fSSR 천장까지: §d{v}회 남음",
    prefixRow: "§f칭호 접두사: §b{label} §7(누적 {kills}킬)",
    equippedPassive: "§f장착 패시브: {v}",
    unequipped: "§7미장착",
    unlockedCount: "§f해금된 추가 속성: §b{a} / {b}",
    killFxRow: "§f킬 이펙트: §d{v}",
    auraRow: "§f오라 입자: §a{v}",
    langRow: "§f언어 / Language: §e{v}",
    btnPull1: "§e1회 가챠 §7(300코인)",
    btnPull10: "§6§l10연 가챠 §7(2900코인)",
    btnReturnLobby: "§c로비로 돌아가기 §7(로비 즉시 / PvP 3초 정지)",
    lobbyBlockedMsg: "§c[로비 복귀] §f1v1 대전 중에는 사용할 수 없습니다!",
    lobbyBlockedBar: "§c1v1 중 로비 복귀 불가!",
    lobbyAlreadyMsg: "§e[로비 복귀] §f이미 카운트다운 중입니다.",
    lobbyStartMsg: "§e[로비 복귀] §f3초간 움직이지 않고 공격받지 않으면 돌아갑니다…",
    lobbyCountdownBar: "§e§l로비 복귀까지 §c{s}초 §7(이동/피격 시 취소)",
    lobbyCancelHurtMsg: "§c[로비 복귀] §f공격을 받아 취소되었습니다.",
    lobbyCancelHurtBar: "§c피격으로 로비 복귀 취소",
    lobbyCancelMoveMsg: "§c[로비 복귀] §f움직여서 취소되었습니다.",
    lobbyCancelMoveBar: "§c이동으로 로비 복귀 취소",
    lobbyWarpInstantMsg: "§a[로비] §f로비로 이동했습니다!",
    lobbyDoneMsg: "§a[로비 복귀] §f로비로 돌아왔습니다. (코인 미지급)",
    btnPassive: "§a패시브 관리 (장착/해제)",
    btnElements: "§b해금된 속성 확인",
    btnElementsLobby: "§b직업・스킬 선택 및 상세",
    btnSkillSelect: "§a§l스킬 선택・변경",
    btnSkillInfo: "§b§l스킬 내용 확인",
    skillSelectTitle: "§a§l스킬 선택・변경",
    skillSelectHintLobby: "§a▶ 해금된 스킬을 누르면 즉시 변경됩니다",
    skillSelectHintNoLobby: "§7※스킬 변경은 로비에서만 가능합니다",
    elemInfoHint: "§7▶ 속성을 눌러 무기・스킬・궁극기 상세 확인",
    btnSelectRole: "§a§l이 직업・스킬로 변경",
    roleChangedMsg: "§a[직업 변경] §f[{role}]을(를) 선택했습니다!",
    roleChangedBar: "§a직업: §f{role}",
    roleChangeLobbyOnlyMsg: "§c[직업 변경] §f로비에서만 변경할 수 있습니다.",
    pvpNoRoleMsg: "§c[PvP] §f먼저 책에서 직업을 선택해 주세요.",
    pvpNoRoleBar: "§c⚠ 먼저 직업을 선택하세요",
    lobbyHudCoins: "§6코인 §f{c}",
    lobbyHudSkill: "§e스킬 §f{s}",
    lobbyHudKills: "§c킬 §f{k}",
    lobbyHudNone: "§7미선택",
    lobbyHudPvpReady: "§bPvP대기",
    btnCosmetic: "§d외형・칭호・랭크 관리",
    btnLanguage: "§e언어 설정 / Language",
    btnClose: "§7닫기",
    btnBack: "§7뒤로",
    btnBackMain: "§7메인 메뉴로 돌아가기",
    selectedTag: "[선택됨] ",
    autoSuffix: " §7(자동)",
    manualSuffix: " §7(수동)",
    noneLabel: "없음 (OFF)",
    customPrefixLabel: "커스텀: ",
    langTitle: "§e§l언어 설정 / Language",
    langBody: "§f현재 언어: §e{v}\\n\\n§7원소 두루마리 메뉴, 알림, 쿨타임 표시 언어를 변경합니다.\\n§7설정은 플레이어별로 저장됩니다.",
    langSavedMsg: "§e[언어 설정] §f{v}(으)로 변경했습니다.",
    langSavedBar: "§e언어: §f{v}",
    gachaResultTitle: "§6§l가챠 결과",
    pullResultHead: "§6§l{n}연 결과:",
    afterCoins: "§f남은 코인: §e{v}",
    refund: " §7(중복 환급 +{v})",
    noCoins: "§c코인이 부족합니다!\\n§f필요: §e{cost} §f/ 보유: §e{coins}\\n§7PvP로 코인을 모아보세요!",
    btnAgain1: "§e1회 더 뽑기 §7(300코인)",
    passiveTitle: "§a§l패시브 관리 (장착/해제)",
    currentEquip: "§f현재 장착: ",
    ownedPassives: "§f보유 패시브: §e{a} / {b}종",
    passiveHint: "§7※탭하여 장착 / 장착 중인 항목 탭 시 해제",
    btnUnequip: "§c✖ 장착 해제",
    equippedTag: "§a§l[장착중] §r",
    btnGoGacha: "§e가챠 뽑아서 획득",
    passiveUnequipMsg: "§7[패시브] 장착을 해제했습니다.",
    passiveUnequipBar: "§7패시브 장착 해제",
    passiveEquipMsg: "§a[패시브 장착] §f{name} Lv{lv}/{max} §7({desc})",
    passiveEquipBar: "§a패시브 장착: §f{name} Lv{lv}",
    elemTitle: "§b§l해금된 속성 목록",
    curRole: "§f현재 속성: ",
    unselected: "§7미선택",
    extraUnlocked: "§f추가 속성 해금: §b{a} / {b}",
    secBase: "§f【기본 5속성 (기본 해금)】",
    secSr: "§f【SR 추가 5속성 (가챠 SR 60% 해금)】",
    secSsr: "§6【SSR 특수 5속성 (가챠 SSR 60% 해금)】",
    secKill: "§c【킬 해금 4속성 (50 / 100 / 500 / 1000)】",
    inUseTag: "[사용중] ",
    unlockedTag: " §a해금됨",
    lockedTag: " [잠김]",
    killLocked: " [{rem}킬 남음 ({cur}/{req})]",
    killDone: "{req}킬 달성",
    elemFooter: "§7※아래 속성 버튼을 눌러 능력 상세를 확인하세요 (보기 전용)",
    elemFilterUnlocked: "§a✔ 해금됨 ({n})",
    elemFilterAll: "§b◆ 전체 보기 ({n})",
    elemFilterLocked: "§8🔒 잠김 ({n})",
    elemLobbyCanSelect: "§a▶ 해금된 속성을 눌러 변경하세요",
    elemLobbyViewOnly: "§7※로비에서 스킬 변경 가능 (현재 보기 전용)",
    elemKillsShort: "§c킬: §f{n}",
    elemUnlockedSummary: "§a해금: §f{a} / {b}",
    elemNoneInTab: "§7이 탭에 해당하는 속성이 없습니다",
    detailHp: "§f최대 HP 증가: §c+{h} ♥ §7(+{hp} HP)",
    detailStatus: "§f상태: ",
    detailTierBase: "§a기본 속성",
    detailTierSr: "§bSR 추가 속성",
    detailTierSsr: "§6SSR 특수 속성",
    detailTierKill: "§c킬 해금 속성",
    detailUnlockCmd: "§7전환 명령어: §f/function role_{id}  §7(tag: {tag})",
    detailLockedSr: "§8잠김 (가챠 SR 60% 확률 해금)",
    detailLockedSsr: "§8잠김 (가챠 SSR 60% 확률 해금)",
    detailLockedKill: "§8잠김 (누적 {req}킬 / 현재 {cur}/{req})",
    detailWeaponHead: "§6§l▼ 전용 무기",
    detailSkillHead: "§b§l▼ 스킬",
    detailUltHead: "§d§l▼ 궁극기",
    cosTitle: "§d§l외형・칭호・랭크 관리",
    totalKills: "§f누적 킬: §e{v}",
    nextRank: " §7(다음 랭크까지 {v}킬)",
    maxRank: " §6(최고 랭크 달성!)",
    prefixLine: "§f칭호 접두사: §b{v}",
    killFxLine: "§f킬 이펙트: §d{v}",
    auraLine: "§f오라 입자: §a{v}",
    cosHint: "§7※모두 OFF 또는 자유롭게 조합 가능",
    btnPref: "§b칭호 접두사 변경",
    btnKillFx: "§d킬 이펙트 변경",
    btnAura: "§a오라 입자 변경",
    btnAllOff: "§c모두 OFF",
    btnAllAuto: "§e모두 랭크 자동으로 초기화",
    prefTitle: "§b§l칭호 접두사 설정",
    curSetting: "§f현재 설정: ",
    sampleDisp: "§f미리보기: ",
    prefHint: "§7해금 조건과 관계없이 자유 변경・OFF 가능",
    btnPrefNone: "없음 (OFF)",
    btnPrefAuto: "랭크 자동 연동 (킬 수 기준)",
    btnPrefCustom: "커스텀 칭호 직접 입력",
    customPrefTitle: "§b§l커스텀 칭호 설정",
    customPrefLabel: "§f이름 왼쪽에 표시할 텍스트 입력\\n§7(비우면 OFF / 색상 코드 § 예: §b[신])",
    customPrefPlaceholder: "예: §b[원소술사]",
    killTitle: "§d§l킬 이펙트 선택",
    killHint: "§7선택 즉시 미리보기 효과가 출력됩니다.",
    auraTitle: "§a§l오라 입자 선택",
    auraHint: "§7항상 주변에 표시됩니다 (OFF 가능).",
    hudSkill: "스킬",
    hudUlt: "궁극기",
    hudCasting: "§e스킬 시전 중…",
    hudCooldown: "§7[{name}] 쿨타임: {s}초",
    btnDummy: "§c연습용 허수아비 (설치 / 제거)",
    dummyTitle: "§c§l연습용 허수아비 관리",
    dummyBody: "§f전방 3m에 피해량과 DPS를 측정하는 허수아비를 설치합니다.\\n§7・스킬 / 궁극기 / 무기 좌・우클릭 모두 대응\\n§7・체력 자동 회복 (죽지 않음)\\n§7・6초간 공격 없으면 자동 초기화",
    btnDummySpawn: "§a전방에 허수아비 설치",
    btnDummyClear: "§c모든 허수아비 제거",
    dummyIdleTag: "§e§l연습용 허수아비\\n§7공격하여 DPS 측정",
    dummyStatsTag: "§e§l연습용 허수아비\\n§c타격: {hit} §7| §6DPS: {dps} §7| §f누적: {total}",
    dummyHitBar: "§c[허수아비] §f타격 §c{hit} §7| §6DPS {dps} §7| §f누적 {total}",
    dummySpawnMsg: "§a[허수아비] §f전방에 설치했습니다! §7(제거: /function dummy_clear)",
    dummyClearMsg: "§e[허수아비] §f{n}개를 제거했습니다.",
    dummyNoneMsg: "§7[허수아비] 제거할 허수아비가 없습니다.",
    rankingSpawnMsg: "§a[랭킹] §f킬 랭킹 홀로그램을 설치했습니다! §7(제거: /function ranking_clear)",
    rankingClearMsg: "§e[랭킹] §f{n}개의 랭킹 표시를 제거했습니다.",
    rankingNoneMsg: "§7[랭킹] 제거할 랭킹 표시가 없습니다.",
    gachaHeader: "§6§l=== 원소 가챠 결과 ({n}연) ===",
    gachaSummary: "§7남은 코인: §e{coins}{refund}  §7|  SSR 천장: §d{pity}회 남음",
    gachaRefundInline: " §7(중복 환급 +{v})",
    noCoinsChat: "§c[가챠] 코인이 부족합니다! (필요: {cost} / 보유: {coins}) §7PvP로 코인을 모아보세요!",
    noCoinsBar: "§c코인 부족! ({coins}/{cost})",
    ssrTitle: "§6§l★ SSR GET! ★",
    newSsrElem: "§6§l[SSR 새 특수 속성] §e【{label}・{name}】§r§7 (tag: {id}_a / /function role_{id})",
    newSrElem: "§d§l[새 속성 해금] §b【{label}・{name}】§r§7 (tag: {id}_a / /function role_{id})",
    passiveNew: "{r} §aNEW §f{name} Lv1 §7({desc}){eq}",
    passiveAutoEq: " §e[자동 장착]",
    passiveLvUp: "{r} §eLvUP! §f{name} Lv{from}→Lv{to}",
    passiveMaxRefund: "{r} §7{name} (최대 레벨 중복 → +{refund} 코인)",
    coinsGain: "§e+{amt} 코인 §7({reason} / 보유: {total})",
    coinsAdded: "§e+500 코인 지급! (보유: {total})",
    reasonGoodFight: "선전 보너스",
    reasonJoin: "참가 보너스",
    reasonKill: "처치",
    reasonKillStreak: "처치＋연승",
    reasonKillBounty: "처치＋현상금!",
    killMsg: "§a§l[KILL] §f{victim} §a처치! §e+\${coins} §7| §aHP 회복＆스킬 초기화",
    bountyClaim: "§6§l[현상금 처치] §f{killer}§e님이 §c{victim}§e님의 연승을 저지하고 +{bounty} 획득!",
    bountyStart: "§c§l[현상금 발생] §f{killer}§e님 3연승! 처치 시 +150 코인!",
    rankUpMsg: "§e§l[RANK UP!] §f{tag} §e승급! 새 킬 이펙트『§d{fx}§e』해금!",
    rankUpTitle: "§e§lRANK UP! {tag}",
    rankUpSub: "§d킬 이펙트『{fx}』해금!",
    streakSub: "§f{victim} §a처치! §e+\${coins}",
    streak5: "§e§lUNSTOPPABLE! ({n}연승)",
  },
  es: {
    mainTitle: "§6§lGacha Elemental y Menú",
    coins: "§fMonedas: §e{v}",
    pityShort: "§fSSR asegurado en: §d{v}",
    prefixRow: "§fTítulo: §b{label} §7({kills} Bajas)",
    equippedPassive: "§fPasiva: {v}",
    unequipped: "§7Ninguna",
    unlockedCount: "§fExtras desbloqueados: §b{a} / {b}",
    killFxRow: "§fEfecto baja: §d{v}",
    auraRow: "§fAura: §a{v}",
    langRow: "§fIdioma / Language: §e{v}",
    btnPull1: "§eTirar x1 §7(300 monedas)",
    btnPull10: "§6§lTirar x10 §7(2900 monedas)",
    btnReturnLobby: "§cVolver al Lobby §7(Instante / PvP 3s quieto)",
    lobbyBlockedMsg: "§c[Lobby] §f¡No disponible durante un 1v1!",
    lobbyBlockedBar: "§c¡Bloqueado en 1v1!",
    lobbyAlreadyMsg: "§e[Lobby] §fYa hay una cuenta regresiva.",
    lobbyStartMsg: "§e[Lobby] §fQuédate quieto sin recibir daño 3s para volver...",
    lobbyCountdownBar: "§e§lVolviendo en §c{s}s §7(Mover/Daño cancela)",
    lobbyCancelHurtMsg: "§c[Lobby] §fCancelado por recibir daño.",
    lobbyCancelHurtBar: "§cRegreso cancelado (daño)",
    lobbyCancelMoveMsg: "§c[Lobby] §fCancelado por moverte.",
    lobbyCancelMoveBar: "§cRegreso cancelado (movimiento)",
    lobbyWarpInstantMsg: "§a[Lobby] §f¡Teletransportado al lobby!",
    lobbyDoneMsg: "§a[Lobby] §fRegresaste al lobby. (Sin monedas)",
    btnPassive: "§aPasivas (Equipar / Quitar)",
    btnElements: "§bElementos Desbloqueados",
    btnElementsLobby: "§bElegir Rol / Habilidad",
    btnSkillSelect: "§a§lElegir / Cambiar Habilidad",
    btnSkillInfo: "§b§lVer Detalles de Habilidades",
    skillSelectTitle: "§a§lElegir / Cambiar Habilidad",
    skillSelectHintLobby: "§a▶ Toca una habilidad desbloqueada para cambiar",
    skillSelectHintNoLobby: "§7*Solo puedes cambiar habilidades en el lobby",
    elemInfoHint: "§7▶ Toca un elemento para ver arma, habilidad y ulti",
    btnSelectRole: "§a§lElegir Este Rol / Habilidad",
    roleChangedMsg: "§a[Rol] §f¡Elegiste [{role}]!",
    roleChangedBar: "§aRol: §f{role}",
    roleChangeLobbyOnlyMsg: "§c[Rol] §fSolo puedes cambiar en el lobby.",
    pvpNoRoleMsg: "§c[PvP] §fPrimero elige un rol desde el pergamino.",
    pvpNoRoleBar: "§c⚠ Primero elige un rol",
    lobbyHudCoins: "§6Monedas §f{c}",
    lobbyHudSkill: "§eHabilidad §f{s}",
    lobbyHudKills: "§cBajas §f{k}",
    lobbyHudNone: "§7Ninguno",
    lobbyHudPvpReady: "§bPvP Listo",
    btnCosmetic: "§dEstética / Título / Rango",
    btnLanguage: "§eIdioma / Language",
    btnClose: "§7Cerrar",
    btnBack: "§7Volver",
    btnBackMain: "§7Volver al Menú Principal",
    selectedTag: "[Activo] ",
    autoSuffix: " §7(Auto)",
    manualSuffix: " §7(Manual)",
    noneLabel: "Ninguno (OFF)",
    customPrefixLabel: "Personal: ",
    langTitle: "§e§lIdioma / Language",
    langBody: "§fIdioma actual: §e{v}\\n\\n§7Cambia el idioma de los menús del Pergamino Elemental, avisos y enfriamientos.\\n§7Se guarda por jugador.",
    langSavedMsg: "§e[Idioma] §fCambiado a {v}.",
    langSavedBar: "§eIdioma: §f{v}",
    gachaResultTitle: "§6§lResultados del Gacha",
    pullResultHead: "§6§lResultados x{n}:",
    afterCoins: "§fMonedas restantes: §e{v}",
    refund: " §7(Reembolso +{v})",
    noCoins: "§c¡Monedas insuficientes!\\n§fNecesitas: §e{cost} §f/ Tienes: §e{coins}\\n§7¡Juega PvP para ganar monedas!",
    btnAgain1: "§eTirar x1 otra vez §7(300 monedas)",
    passiveTitle: "§a§lPasivas (Equipar / Quitar)",
    currentEquip: "§fEquipada: ",
    ownedPassives: "§fPasivas obtenidas: §e{a} / {b}",
    passiveHint: "§7*Toca para equipar / toca la equipada para quitar",
    btnUnequip: "§c✖ Quitar pasiva actual",
    equippedTag: "§a§l[Equipada] §r",
    btnGoGacha: "§eIr al Gacha",
    passiveUnequipMsg: "§7[Pasiva] Quitada.",
    passiveUnequipBar: "§7Pasiva quitada",
    passiveEquipMsg: "§a[Pasiva] §f{name} Nv{lv}/{max} §7({desc})",
    passiveEquipBar: "§aEquipada: §f{name} Nv{lv}",
    elemTitle: "§b§lElementos Desbloqueados",
    curRole: "§fEstilo actual: ",
    unselected: "§7Ninguno",
    extraUnlocked: "§fExtras: §b{a} / {b}",
    secBase: "§f[5 Elementos Base (Desbloqueados)]",
    secSr: "§f[5 Extras SR (60% en SR)]",
    secSsr: "§6[5 Especiales SSR (60% en SSR)]",
    secKill: "§c[4 por Bajas (50 / 100 / 500 / 1000)]",
    inUseTag: "[En uso] ",
    unlockedTag: " §aDesbloqueado",
    lockedTag: " [Bloqueado]",
    killLocked: " [Faltan {rem} ({cur}/{req})]",
    killDone: "{req} bajas",
    elemFooter: "§7*Toca un elemento para ver sus detalles (solo lectura)",
    elemFilterUnlocked: "§a✔ Desbloqueados ({n})",
    elemFilterAll: "§b◆ Ver Todos ({n})",
    elemFilterLocked: "§8🔒 Bloqueados ({n})",
    elemLobbyCanSelect: "§a▶ Toca un elemento para cambiar",
    elemLobbyViewOnly: "§7*Cambia en el lobby (solo lectura)",
    elemKillsShort: "§cBajas: §f{n}",
    elemUnlockedSummary: "§aDesbloqueados: §f{a} / {b}",
    elemNoneInTab: "§7No hay elementos en esta pestaña",
    detailHp: "§fHP extra: §c+{h} ♥ §7(+{hp} HP)",
    detailStatus: "§fEstado: ",
    detailTierBase: "§aElemento Base",
    detailTierSr: "§bExtra SR",
    detailTierSsr: "§6Especial SSR",
    detailTierKill: "§cDesbloqueo por Bajas",
    detailUnlockCmd: "§7Comando: §f/function role_{id}  §7(tag: {tag})",
    detailLockedSr: "§8Bloqueado (60% en tirada SR)",
    detailLockedSsr: "§8Bloqueado (60% en tirada SSR)",
    detailLockedKill: "§8Bloqueado ({req} bajas / actual {cur}/{req})",
    detailWeaponHead: "§6§l▼ Arma Especial",
    detailSkillHead: "§b§l▼ Habilidad",
    detailUltHead: "§d§l▼ Definitiva",
    cosTitle: "§d§lEstética / Título / Rango",
    totalKills: "§fBajas totales: §e{v}",
    nextRank: " §7({v} para el siguiente)",
    maxRank: " §6(¡Rango máximo!)",
    prefixLine: "§fTítulo: §b{v}",
    killFxLine: "§fEfecto baja: §d{v}",
    auraLine: "§fAura: §a{v}",
    cosHint: "§7*Todo se puede personalizar o desactivar",
    btnPref: "§bCambiar Título",
    btnKillFx: "§dCambiar Efecto de Baja",
    btnAura: "§aCambiar Partículas de Aura",
    btnAllOff: "§cDesactivar Todo (OFF)",
    btnAllAuto: "§eRestablecer a Automático",
    prefTitle: "§b§lTítulo / Rango",
    curSetting: "§fActual: ",
    sampleDisp: "§fVista previa: ",
    prefHint: "§7Cambia u oculta libremente.",
    btnPrefNone: "Ninguno (OFF)",
    btnPrefAuto: "Rango Automático (por bajas)",
    btnPrefCustom: "Escribir Título Personalizado",
    customPrefTitle: "§b§lTítulo Personalizado",
    customPrefLabel: "§fEscribe el texto antes de tu nombre\\n§7(Vacío = OFF / Código § ej: §b[Dios])",
    customPrefPlaceholder: "Ej: §b[Maestro]",
    killTitle: "§d§lElegir Efecto de Baja",
    killHint: "§7Al elegir se muestra una vista previa.",
    auraTitle: "§a§lElegir Partículas de Aura",
    auraHint: "§7Visibles alrededor tuyo (OFF opcional).",
    hudSkill: "Habilidad",
    hudUlt: "Definitiva",
    hudCasting: "§eConjurando técnica...",
    hudCooldown: "§7[{name}] Espera: {s}s",
    btnDummy: "§cMuñeco de Práctica (Poner / Quitar)",
    dummyTitle: "§c§lMuñeco de Práctica",
    dummyBody: "§fColoca un muñeco 3m al frente para medir daño y DPS.\\n§7- Funciona con habilidades, ultis y armas\\n§7- Se cura al máximo (nunca muere)\\n§7- Reinicia stats tras 6s sin golpes",
    btnDummySpawn: "§aColocar Muñeco",
    btnDummyClear: "§cEliminar Muñecos",
    dummyIdleTag: "§e§lMuñeco de Práctica\\n§7Ataca para medir DPS",
    dummyStatsTag: "§e§lMuñeco de Práctica\\n§cGolpe: {hit} §7| §6DPS: {dps} §7| §fTotal: {total}",
    dummyHitBar: "§c[Muñeco] §fGolpe §c{hit} §7| §6DPS {dps} §7| §fTotal {total}",
    dummySpawnMsg: "§a[Muñeco] §f¡Colocado al frente! §7(Quitar: /function dummy_clear)",
    dummyClearMsg: "§e[Muñeco] §fSe eliminaron {n} muñeco(s).",
    dummyNoneMsg: "§7[Muñeco] No se encontraron muñecos.",
    rankingSpawnMsg: "§a[Ranking] §f¡Holograma de ranking colocado! §7(Quitar: /function ranking_clear)",
    rankingClearMsg: "§e[Ranking] §fSe eliminaron {n} ranking(s).",
    rankingNoneMsg: "§7[Ranking] No se encontraron rankings.",
    gachaHeader: "§6§l=== Resultados Gacha (x{n}) ===",
    gachaSummary: "§7Monedas: §e{coins}{refund}  §7|  SSR asegurado: §d{pity}",
    gachaRefundInline: " §7(Reembolso +{v})",
    noCoinsChat: "§c[Gacha] ¡Monedas insuficientes! (Necesitas: {cost} / Tienes: {coins})",
    noCoinsBar: "§c¡Faltan monedas! ({coins}/{cost})",
    ssrTitle: "§6§l★ SSR GET! ★",
    newSsrElem: "§6§l[SSR NUEVO ELEMENTO] §e[{label} - {name}]§r§7 (tag: {id}_a / /function role_{id})",
    newSrElem: "§d§l[NUEVO ELEMENTO] §b[{label} - {name}]§r§7 (tag: {id}_a / /function role_{id})",
    passiveNew: "{r} §aNUEVA §f{name} Nv1 §7({desc}){eq}",
    passiveAutoEq: " §e[Equipada]",
    passiveLvUp: "{r} §e¡NvUP! §f{name} Nv{from}→Nv{to}",
    passiveMaxRefund: "{r} §7{name} (MAX dup → +{refund} monedas)",
    coinsGain: "§e+{amt} Monedas §7({reason} / Total: {total})",
    coinsAdded: "§e¡+500 monedas añadidas! (Total: {total})",
    reasonGoodFight: "Buen Combate",
    reasonJoin: "Participación",
    reasonKill: "Baja",
    reasonKillStreak: "Baja + Racha",
    reasonKillBounty: "Baja + ¡Recompensa!",
    killMsg: "§a§l[KILL] §f¡{victim} §aeliminado! §e+\${coins} §7| §aHP y Habilidad restaurados",
    bountyClaim: "§6§l[RECOMPENSA] §f{killer} §edetuvo la racha de §c{victim} §epor +{bounty}!",
    bountyStart: "§c§l[RECOMPENSA] §f¡{killer} §elleva 3 bajas! (+150 monedas)",
    rankUpMsg: "§e§l[¡RANGO SUBIDO!] §f{tag} §e! Efecto '{fx}' desbloqueado!",
    rankUpTitle: "§e§lRANK UP! {tag}",
    rankUpSub: "§dEfecto: {fx}",
    streakSub: "§f¡{victim} eliminado! §e+\${coins}",
    streak5: "§e§lUNSTOPPABLE! (Racha {n})",
  },
};

const PASSIVE_I18N = {
  swift_start:   { en: ["Swift Start", "Brief Speed I on skill cast"], zh: ["疾风起手", "释放技能时获得短暂速度I"], ko: ["질풍의 시작", "스킬 시전 시 짧은 속도 I"], es: ["Inicio Veloz", "Velocidad I breve al usar habilidad"] },
  iron_heart:    { en: ["Iron Guard", "Faster sneak-heal startup"], zh: ["铁壁架势", "潜行回血启动更快"], ko: ["철벽의 태세", "웅크리기 회복 시작 단축"], es: ["Guardia Férrea", "Curación al agacharse más rápida"] },
  combo_edge:    { en: ["Combo Instinct", "Longer RUSH speed on 5-combo"], zh: ["连击直觉", "5连击RUSH加速延长"], ko: ["연격의 감각", "5콤보 RUSH 가속 연장"], es: ["Instinto Combo", "RUSH más largo en 5 combos"] },
  vampiric_edge: { en: ["Victor's Surge", "Absorption & Regen on kill"], zh: ["胜者余韵", "击杀获得吸收心与再生"], ko: ["승자의 여운", "처치 시 흡수 하트 및 재생"], es: ["Ímpetu Victorioso", "Absorción y regeneración al eliminar"] },
  bounty_hunter: { en: ["Bounty Hunter", "More coins (+15–60%)"], zh: ["赏金猎人", "获得金币提升(+15~60%)"], ko: ["현상금 사냥꾼", "코인 획득량 증가(+15~60%)"], es: ["Cazarrecompensas", "Más monedas (+15–60%)"] },
  ult_charger:   { en: ["Ult Insight", "5-combo reduces Ult CD"], zh: ["奥义灵感", "每5连击缩短奥义CD"], ko: ["궁극기의 섬광", "5콤보마다 궁극기 쿨 감소"], es: ["Visión Definitiva", "5 combos reducen enfriamiento Ult"] },
  crit_master:   { en: ["Crit Mastery", "Stronger CRIT hits"], zh: ["会心极意", "暴击伤害提升"], ko: ["치명의 극의", "치명타(CRIT) 피해 증가"], es: ["Maestría Crítica", "Golpes CRIT más fuertes"] },
  quick_step:    { en: ["Fleet Breath", "Speed II right after a kill"], zh: ["瞬步呼吸", "击杀后立即获得速度II"], ko: ["순보의 호흡", "처치 직후 속도 II 부여"], es: ["Paso Ligero", "Velocidad II tras eliminar"] },
};

const RANK_I18N = {
  apprentice:        { en: ["Apprentice", "§7[Apprentice]"], zh: ["见习", "§7[见习]"], ko: ["견습", "§7[견습]"], es: ["Aprendiz", "§7[Aprendiz]"] },
  challenger:        { en: ["Challenger", "§a[Challenger]"], zh: ["挑战者", "§a[挑战者]"], ko: ["도전자", "§a[도전자]"], es: ["Retador", "§a[Retador]"] },
  adept:             { en: ["Adept", "§b[Adept]"], zh: ["熟练者", "§b[熟练者]"], ko: ["숙련자", "§b[숙련자]"], es: ["Adepto", "§b[Adepto]"] },
  elite:             { en: ["Elite", "§d[Elite]"], zh: ["精锐", "§d[精锐]"], ko: ["정예", "§d[정예]"], es: ["Élite", "§d[Élite]"] },
  master:            { en: ["Master", "§6[Master]"], zh: ["大师", "§6[大师]"], ko: ["달인", "§6[달인]"], es: ["Maestro", "§6[Maestro]"] },
  overlord:          { en: ["Overlord", "§c§l[Overlord]"], zh: ["霸王", "§c§l[霸王]"], ko: ["패왕", "§c§l[패왕]"], es: ["Soberano", "§c§l[Soberano]"] },
  combustion_master: { en: ["Combustion Lord", "§4§l[Combustion]"], zh: ["爆炎霸主", "§4§l[爆炎霸主]"], ko: ["폭염의 패자", "§4§l[폭염의 패자]"], es: ["Señor Explosivo", "§4§l[Explosión]"] },
  avatar_master:     { en: ["Avatar Apex", "§b§l[Avatar]"], zh: ["轮回之极", "§b§l[轮回之极]"], ko: ["윤회의 극의", "§b§l[윤회의 극의]"], es: ["Cima Avatar", "§b§l[Avatar]"] },
  spirit_master:     { en: ["Spirit Guide", "§d§l[Spirit]"], zh: ["灵界导师", "§d§l[灵界导师]"], ko: ["영계의 인도자", "§d§l[영계의 인도자]"], es: ["Guía Espiritual", "§d§l[Espíritu]"] },
  cosmic_master:     { en: ["Cosmic God", "§6§l[Cosmic]"], zh: ["星神化身", "§6§l[星神化身]"], ko: ["성신의 화신", "§6§l[성신의 화신]"], es: ["Dios Cósmico", "§6§l[Cósmico]"] },
};

const KILL_FX_I18N = {
  none:       { en: "None (OFF)", zh: "无（OFF）", ko: "없음 (OFF)", es: "Ninguno (OFF)" },
  auto:       { en: "Rank Auto", zh: "段位自动", ko: "랭크 자동", es: "Automático" },
  heart:      { en: "Hearts", zh: "爱心", ko: "하트", es: "Corazones" },
  flame:      { en: "Flame Bloom", zh: "炎花", ko: "불꽃", es: "Llama" },
  spark:      { en: "Azure Spark", zh: "苍雷火花", ko: "청뢰 스파크", es: "Chispa Azul" },
  happy:      { en: "Emerald Gleam", zh: "翠闪", ko: "비취 섬광", es: "Destello Verde" },
  totem:      { en: "Golden Totem", zh: "黄金图腾", ko: "황금 토템", es: "Tótem Dorado" },
  overlord:   { en: "Overlord Burst", zh: "霸王光岚", ko: "패왕의 광풍", es: "Tormenta Soberana" },
  combustion: { en: "Combustion Flash", zh: "第三只眼爆闪", ko: "폭염 섬광", es: "Destello Ígneo" },
  endrod:     { en: "Avatar Radiance", zh: "四元素神光", ko: "사원소 신광", es: "Luz Elemental" },
  spirit:     { en: "Spirit Harmony", zh: "和谐灵光", ko: "조화의 영광", es: "Luz Armónica" },
  cosmic:     { en: "Cosmic Supernova", zh: "七轮超新星", ko: "칠륜 초신성", es: "Supernova Cósmica" },
  water:      { en: "Water Splash", zh: "水花爆发", ko: "물보라", es: "Salpicadura" },
  lava:       { en: "Lava Burst", zh: "岩浆飞溅", ko: "용암 튀김", es: "Lava" },
  note:       { en: "Note Symphony", zh: "音符交响", ko: "음표 교향곡", es: "Notas" },
  portal:     { en: "Eclipse Portal", zh: "星霜传送门", ko: "성상 포털", es: "Portal Eclipse" },
};

const AURA_FX_I18N = {
  none:        { en: "None (OFF)", zh: "无（OFF）", ko: "없음 (OFF)", es: "Ninguno (OFF)" },
  auto:        { en: "Rank Auto", zh: "段位自动", ko: "랭크 자동", es: "Automático" },
  water:       { en: "Water Splash", zh: "水花", ko: "물보라", es: "Agua" },
  flame:       { en: "Flame Aura", zh: "火焰光环", ko: "화염 오라", es: "Aura de Fuego" },
  endrod:      { en: "Starlight", zh: "白光星屑", ko: "별빛", es: "Luz Estelar" },
  heart:       { en: "Hearts", zh: "爱心", ko: "하트", es: "Corazones" },
  happy:       { en: "Emerald Sparkle", zh: "翠光", ko: "비취 반짝임", es: "Brillo Verde" },
  spark:       { en: "Sparks", zh: "火花", ko: "스파크", es: "Chispas" },
  lava:        { en: "Lava Ember", zh: "岩浆粒", ko: "용암 불티", es: "Brasas" },
  note:        { en: "Music Notes", zh: "音符光环", ko: "음표 오라", es: "Notas Musicales" },
  smoke:       { en: "Mist Smoke", zh: "雾烟", ko: "안개 연기", es: "Humo" },
  white_smoke: { en: "White Mist", zh: "白雾", ko: "백무 오라", es: "Niebla Blanca" },
  redstone:    { en: "Crimson Dust", zh: "红尘", ko: "홍진 오라", es: "Polvo Carmesí" },
};

const ELEMENT_I18N = {
  fire:       { en: ["Fire", "Blazing Array"], zh: ["火", "烈火阵"], ko: ["화", "열화의 진"], es: ["Fuego", "Matriz Ígnea"] },
  water:      { en: ["Water", "Frost Vortex"], zh: ["水", "苍冰涡"], ko: ["수", "창빙의 소용돌이"], es: ["Agua", "Vórtice Helado"] },
  earth:      { en: ["Earth", "Ironstone Fist"], zh: ["土", "岩钢拳"], ko: ["토", "암강의 주먹"], es: ["Tierra", "Puño de Roca"] },
  air:        { en: ["Air", "Cyclone Dance"], zh: ["风", "旋风舞"], ko: ["풍", "선풍의 춤"], es: ["Aire", "Danza Ciclón"] },
  lightning:  { en: ["Lightning", "Violet Lance"], zh: ["雷", "紫电枪"], ko: ["뇌", "자전의 창"], es: ["Rayo", "Lanza Violeta"] },
  magma:      { en: ["Magma", "Lava Flow"], zh: ["熔岩", "炽焰流"], ko: ["용암", "용암류"], es: ["Magma", "Flujo de Lava"] },
  metal:      { en: ["Metal", "Steel Thread"], zh: ["钢铁", "钢丝阵"], ko: ["강철", "강사의 진"], es: ["Metal", "Hilos de Acero"] },
  blood:      { en: ["Blood", "Crimson Tide"], zh: ["血潮", "猩红阵"], ko: ["혈조", "적월의 진"], es: ["Sangre", "Marea Carmesí"] },
  sand:       { en: ["Sand", "Yellow Sand"], zh: ["砂尘", "黄砂涡"], ko: ["모래", "황사의 소용돌이"], es: ["Arena", "Arena Dorada"] },
  plant:      { en: ["Plant", "Forest Cage"], zh: ["翠藤", "森罗槛"], ko: ["초목", "삼라의 우리"], es: ["Planta", "Jaula Viva"] },
  mist:       { en: ["Mist", "Mist Shadow"], zh: ["雾影", "雾影"], ko: ["무영", "안개 그림자"], es: ["Niebla", "Sombra Niebla"] },
  mirror:     { en: ["Mirror", "Mirror Ward"], zh: ["镜反", "镜反"], ko: ["경반", "거울 반사"], es: ["Espejo", "Reflejo"] },
  sonic:      { en: ["Sonic", "Echo Pulse"], zh: ["音响", "音响"], ko: ["음향", "음향"], es: ["Sónico", "Pulso Eco"] },
  comet:      { en: ["Comet", "Eclipse"], zh: ["星霜", "星霜"], ko: ["성상", "성상"], es: ["Cometa", "Eclipse"] },
  smoke:      { en: ["Sun", "Heat Haze"], zh: ["阳炎", "阳炎"], ko: ["양염", "양염"], es: ["Sol", "Espejismo"] },
  combustion: { en: ["Combustion", "Third Eye"], zh: ["爆炎", "爆炎"], ko: ["폭염", "폭염"], es: ["Explosión", "Tercer Ojo"] },
  avatar:     { en: ["Avatar", "Cycle Apex"], zh: ["轮回", "轮回"], ko: ["윤회", "윤회"], es: ["Avatar", "Cima Elemental"] },
  spirit:     { en: ["Spirit", "Harmonic"], zh: ["灵界", "灵界"], ko: ["영계", "영계"], es: ["Espíritu", "Armonía"] },
  cosmic:     { en: ["Cosmic", "Star God"], zh: ["宇宙", "宇宙"], ko: ["우주", "우주"], es: ["Cósmico", "Estelar"] },
};

function getPlayerLang(player) {
  if (!player) return "ja";
  if (playerLangCache.has(player.id)) {
    return playerLangCache.get(player.id);
  }
  try {
    const val = player.getDynamicProperty("ec_lang");
    if (typeof val === "string" && LANG_SET.has(val)) {
      playerLangCache.set(player.id, val);
      return val;
    }
  } catch {
    // 無視
  }
  playerLangCache.set(player.id, "ja");
  return "ja";
}

function setPlayerLang(player, langId) {
  const safe = LANG_SET.has(langId) ? langId : "ja";
  playerLangCache.set(player.id, safe);
  try {
    player.setDynamicProperty("ec_lang", safe);
  } catch {
    // 無視
  }
  refreshPlayerItemLores(player, safe);
  const opt = LANG_OPTIONS.find((o) => o.id === safe) || LANG_OPTIONS[0];
  try {
    player.playSound("random.orb", { volume: 0.6, pitch: 1.45 });
    player.sendMessage(tr(safe, "langSavedMsg", { v: opt.label }));
  } catch {
    // 無視
  }
  setHeldActionBar(player, tr(safe, "langSavedBar", { v: opt.short }), 1800, 2);
}

function getLangLabel(langId) {
  const opt = LANG_OPTIONS.find((o) => o.id === langId);
  return opt ? opt.short : "日本語";
}

function tr(lang, key, vars) {
  const dict = I18N_UI[lang] || I18N_UI.ja;
  let out = dict[key] ?? I18N_UI.ja[key] ?? key;
  if (vars) {
    for (const [k, v] of Object.entries(vars)) {
      out = out.split("{" + k + "}").join(String(v));
    }
  }
  return out;
}

function localizePassive(pv, lang) {
  if (!pv) return { name: "", desc: "" };
  const row = PASSIVE_I18N[pv.id] && PASSIVE_I18N[pv.id][lang];
  if (row) return { name: row[0], desc: row[1] };
  return { name: pv.name, desc: pv.desc };
}

function localizeRank(tier, lang) {
  if (!tier) return { label: "", tag: "" };
  const row = RANK_I18N[tier.id] && RANK_I18N[tier.id][lang];
  if (row) return { label: row[0], tag: row[1] };
  return { label: tier.label, tag: tier.tag };
}

function localizePresetName(table, preset, lang) {
  if (!preset) return "";
  const row = table[preset.id] && table[preset.id][lang];
  return row || preset.name;
}

function localizeElement(roleTag, role, lang) {
  const row = ELEMENT_I18N[roleTag] && ELEMENT_I18N[roleTag][lang];
  if (row) return { label: row[0], nameJa: row[1] };
  return { label: role ? role.label : roleTag, nameJa: role ? role.nameJa : roleTag };
}

function getLocalizedPrefixLabel(pref, lang) {
  if (!pref) return tr(lang, "noneLabel");
  if (pref.mode === "none") return tr(lang, "noneLabel");
  if (pref.mode === "custom") return pref.label;
  if (pref.mode.startsWith("tier:")) {
    const id = pref.mode.slice(5);
    const tier = RANK_TIERS.find((t) => t.id === id);
    if (tier) return localizeRank(tier, lang).tag + tr(lang, "manualSuffix");
  }
  const matched = RANK_TIERS.find((t) => t.tag === pref.text);
  if (matched) return localizeRank(matched, lang).tag + tr(lang, "autoSuffix");
  return pref.label;
}

function getLocalizedKillFxLabel(info, lang) {
  if (!info || !info.preset) return tr(lang, "noneLabel");
  const name = localizePresetName(KILL_FX_I18N, info.preset, lang);
  return info.mode === "auto" ? name + tr(lang, "autoSuffix") : name;
}

function getLocalizedAuraFxLabel(info, lang) {
  if (!info || !info.preset) return tr(lang, "noneLabel");
  const name = localizePresetName(AURA_FX_I18N, info.preset, lang);
  return info.mode === "auto" ? name + tr(lang, "autoSuffix") : name;
}

function getPrefixModeInfo(player, kills, tagSet = null) {
  if (playerHasTagFast(player, "ec_pref_none", tagSet)) {
    return { mode: "none", label: "なし（OFF）", text: "" };
  }
  if (playerHasTagFast(player, "ec_pref_custom", tagSet)) {
    const custom = getCustomPrefixText(player);
    if (custom) {
      return { mode: "custom", label: "カスタム: " + custom, text: custom };
    }
    return { mode: "none", label: "なし（OFF）", text: "" };
  }
  for (const tier of RANK_TIERS) {
    if (playerHasTagFast(player, "ec_pref_tier_" + tier.id, tagSet)) {
      return { mode: "tier:" + tier.id, label: tier.tag + " §7(手動)", text: tier.tag };
    }
  }
  const autoTier = getRankTierForKills(kills);
  return { mode: "auto", label: autoTier.tag + " §7(自動)", text: autoTier.tag };
}

function clearPrefixTags(player) {
  for (const tag of ["ec_pref_none", "ec_pref_auto", "ec_pref_custom"]) {
    try {
      if (player.hasTag(tag)) player.removeTag(tag);
    } catch {}
  }
  for (const tier of RANK_TIERS) {
    try {
      if (player.hasTag("ec_pref_tier_" + tier.id)) player.removeTag("ec_pref_tier_" + tier.id);
    } catch {}
  }
}

function applyPlayerNameTag(player, kills, tagSet = null) {
  if (!player || !player.isValid()) return;
  const info = getPrefixModeInfo(player, kills, tagSet);
  const desired = info.text ? info.text + " §r" + player.name : player.name;
  try {
    if (player.nameTag !== desired) {
      player.nameTag = desired;
    }
  } catch {
    // 無視
  }
}

function setPrefixMode(player, mode, customText = "") {
  clearPrefixTags(player);
  try {
    if (mode === "none") {
      player.addTag("ec_pref_none");
    } else if (mode === "auto") {
      player.addTag("ec_pref_auto");
    } else if (mode === "custom") {
      const cleaned = setCustomPrefixText(player, customText);
      if (cleaned) {
        player.addTag("ec_pref_custom");
      } else {
        player.addTag("ec_pref_none");
      }
    } else if (mode.startsWith("tier:")) {
      player.addTag("ec_pref_tier_" + mode.slice(5));
    }
  } catch {
    // 無視
  }
  const kills = getScore(player, "ec_kills");
  applyPlayerNameTag(player, kills);
  const info = getPrefixModeInfo(player, kills);
  try {
    player.playSound("random.orb", { volume: 0.55, pitch: 1.35 });
    player.sendMessage("§b[称号設定] §f" + (info.text ? info.text + " " + player.name : player.name + " §7(称号なし)"));
  } catch {}
  setHeldActionBar(player, "§b称号: §f" + info.label, 1800, 2);
}

function getSelectedKillEffectInfo(player, kills) {
  for (const preset of KILL_EFFECT_PRESETS) {
    if (preset.id === "auto") continue;
    try {
      if (player.hasTag("ec_killfx_" + preset.id)) {
        return { mode: preset.id, label: preset.name, preset };
      }
    } catch {}
  }
  const autoTier = getSelectedCosmeticTier(player, kills);
  const autoPreset =
    KILL_EFFECT_PRESETS.find((p) => p.id === autoTier.killFx) || KILL_EFFECT_PRESETS[2];
  return { mode: "auto", label: autoPreset.name + " §7(自動)", preset: autoPreset };
}

function setKillEffectMode(player, presetId) {
  for (const preset of KILL_EFFECT_PRESETS) {
    try {
      if (player.hasTag("ec_killfx_" + preset.id)) player.removeTag("ec_killfx_" + preset.id);
    } catch {}
  }
  for (const t of RANK_TIERS) {
    try {
      if (player.hasTag("ec_cos_" + t.id)) player.removeTag("ec_cos_" + t.id);
    } catch {}
  }
  try {
    if (presetId !== "auto") {
      player.addTag("ec_killfx_" + presetId);
    }
  } catch {}
  const kills = getScore(player, "ec_kills");
  const info = getSelectedKillEffectInfo(player, kills);
  if (info.preset && info.preset.particle) {
    spawnKillEffectPreset(player, info.preset, 0.7);
  }
  try {
    player.playSound("random.orb", { volume: 0.55, pitch: 1.35 });
    player.sendMessage("§d[キル演出] §f" + info.label);
  } catch {}
  setHeldActionBar(player, "§dキル演出: §f" + info.label, 1800, 2);
}

function getSelectedAuraEffectInfo(player, kills, tagSet = null) {
  for (const preset of AURA_EFFECT_PRESETS) {
    if (preset.id === "auto") continue;
    if (playerHasTagFast(player, "ec_aura_" + preset.id, tagSet)) {
      return { mode: preset.id, label: preset.name, preset };
    }
  }
  const autoTier = getSelectedCosmeticTier(player, kills, tagSet);
  const autoPreset =
    AURA_EFFECT_PRESETS.find((p) => p.id === autoTier.auraFx) || AURA_EFFECT_PRESETS[0];
  return { mode: "auto", label: autoPreset.name + " §7(自動)", preset: autoPreset };
}

function setAuraEffectMode(player, presetId) {
  for (const preset of AURA_EFFECT_PRESETS) {
    try {
      if (player.hasTag("ec_aura_" + preset.id)) player.removeTag("ec_aura_" + preset.id);
    } catch {}
  }
  try {
    if (presetId !== "auto") {
      player.addTag("ec_aura_" + presetId);
    }
  } catch {}
  const kills = getScore(player, "ec_kills");
  const info = getSelectedAuraEffectInfo(player, kills);
  if (info.preset && info.preset.particle) {
    for (let i = 0; i < 4; i++) {
      try {
        player.dimension.spawnParticle(info.preset.particle, {
          x: player.location.x + (Math.random() - 0.5) * 0.9,
          y: player.location.y + 0.3 + Math.random() * 0.9,
          z: player.location.z + (Math.random() - 0.5) * 0.9,
        });
      } catch {}
    }
  }
  try {
    player.playSound("random.orb", { volume: 0.55, pitch: 1.4 });
    player.sendMessage("§a[自身パーティクル] §f" + info.label);
  } catch {}
  setHeldActionBar(player, "§a自身パーティクル: §f" + info.label, 1800, 2);
}

function grantCoins(player, baseAmount, reason = "") {
  if (!player || !player.isValid() || baseAmount <= 0) return 0;
  const bhLv = getEquippedPassiveLevel(player, "bounty_hunter");
  const mult = 1 + bhLv * 0.15;
  const amount = Math.round(baseAmount * mult);
  const total = addScore(player, "ec_coins", amount);
  if (reason) {
    const lang = getPlayerLang(player);
    try {
      player.sendMessage(tr(lang, "coinsGain", { amt: amount, reason, total }));
    } catch {
      // 無視
    }
  }
  return amount;
}

function spawnKillEffectPreset(killer, preset, scale = 1.0) {
  if (!killer || !killer.isValid() || !preset || !preset.particle || preset.count <= 0) return;
  const count = Math.max(4, Math.round(preset.count * scale));
  for (let i = 0; i < count; i++) {
    try {
      killer.dimension.spawnParticle(preset.particle, {
        x: killer.location.x + (Math.random() - 0.5) * 1.6,
        y: killer.location.y + 1.0 + Math.random() * 1.2,
        z: killer.location.z + (Math.random() - 0.5) * 1.6,
      });
    } catch {
      // 無視
    }
  }
  if (preset.ringParticle) {
    for (let i = 0; i < 8; i++) {
      const ang = (i / 8) * Math.PI * 2;
      try {
        killer.dimension.spawnParticle(preset.ringParticle, {
          x: killer.location.x + Math.cos(ang) * 1.6,
          y: killer.location.y + 0.6,
          z: killer.location.z + Math.sin(ang) * 1.6,
        });
      } catch {
        // 無視
      }
    }
  }
}

function spawnRankKillEffect(killer, kills) {
  const info = getSelectedKillEffectInfo(killer, kills);
  if (!info || !info.preset || info.preset.id === "none" || !info.preset.particle) return;
  spawnKillEffectPreset(killer, info.preset, 1.0);
}

function pickOneGachaReward(player, lang = "ja") {
  const pity = getScore(player, "ec_pity");
  let rarity = "R";
  if (pity >= GACHA_PITY_MAX - 1) {
    rarity = "SSR";
  } else {
    // 全体的にレア排出率をやや抑えめ調整: SSR 5% / SR 20% / R 75%
    const roll = Math.random();
    if (roll < 0.05) rarity = "SSR";
    else if (roll < 0.25) rarity = "SR";
    else rarity = "R";
  }

  addScore(player, "ec_pulls", 1);
  if (rarity === "SSR") {
    setScore(player, "ec_pity", 0);
  } else {
    addScore(player, "ec_pity", 1);
  }

  // SSR枠では未解放の特殊5属性（霧影・鏡反・音響・星霜・陽炎）を60%で排出！
  if (rarity === "SSR") {
    const lockedSsr = SSR_UNLOCKABLE_ELEMENTS.filter((id) => !isElementUnlocked(player, id));
    if (lockedSsr.length > 0 && Math.random() < 0.6) {
      const pickedId = lockedSsr[Math.floor(Math.random() * lockedSsr.length)];
      unlockElement(player, pickedId);
      const role = ROLE_CONFIG[pickedId];
      const eLoc = localizeElement(pickedId, role, lang);
      return {
        rarity: "SSR",
        isNewElement: true,
        refund: 0,
        line: tr(lang, "newSsrElem", { label: eLoc.label, name: eLoc.nameJa, id: pickedId }),
      };
    }
  }

  // SR枠では未解放の追加5属性を60%で排出！
  if (rarity === "SR") {
    const lockedElems = SR_UNLOCKABLE_ELEMENTS.filter((id) => !isElementUnlocked(player, id));
    if (lockedElems.length > 0 && Math.random() < 0.6) {
      const pickedId = lockedElems[Math.floor(Math.random() * lockedElems.length)];
      unlockElement(player, pickedId);
      const role = ROLE_CONFIG[pickedId];
      const eLoc = localizeElement(pickedId, role, lang);
      return {
        rarity: "SR",
        isNewElement: true,
        refund: 0,
        line: tr(lang, "newSrElem", { label: eLoc.label, name: eLoc.nameJa, id: pickedId }),
      };
    }
  }

  // パッシブ抽選
  const pool = PASSIVE_LIST.filter((pv) => pv.rarity === rarity);
  const picked = pool[Math.floor(Math.random() * pool.length)];
  const pLoc = localizePassive(picked, lang);
  const curLv = getPassiveLevel(player, picked.id);

  if (curLv === 0) {
    setPassiveLevel(player, picked.id, 1);
    const autoEq = !getEquippedPassiveId(player);
    if (autoEq) {
      setEquippedPassiveId(player, picked.id);
    }
    const rTag = rarity === "SSR" ? "§6§l[SSR]" : rarity === "SR" ? "§b[SR]" : "§7[R]";
    return {
      rarity,
      isNewElement: false,
      refund: 0,
      line: tr(lang, "passiveNew", {
        r: rTag,
        name: pLoc.name,
        desc: pLoc.desc,
        eq: autoEq ? tr(lang, "passiveAutoEq") : "",
      }),
    };
  }
  if (curLv < MAX_PASSIVE_LEVEL) {
    const nextLv = curLv + 1;
    setPassiveLevel(player, picked.id, nextLv);
    const rTag = rarity === "SSR" ? "§6§l[SSR]" : rarity === "SR" ? "§b[SR]" : "§7[R]";
    return {
      rarity,
      isNewElement: false,
      refund: 0,
      line: tr(lang, "passiveLvUp", { r: rTag, name: pLoc.name, from: curLv, to: nextLv }),
    };
  }

  const refund = rarity === "SSR" ? 100 : rarity === "SR" ? 60 : 35;
  addScore(player, "ec_coins", refund);
  const rTag = rarity === "SSR" ? "§6§l[SSR]" : rarity === "SR" ? "§b[SR]" : "§7[R]";
  return {
    rarity,
    isNewElement: false,
    refund,
    line: tr(lang, "passiveMaxRefund", { r: rTag, name: pLoc.name, refund }),
  };
}

function runGachaPull(player, count = 1) {
  if (!player || !player.isValid()) return { ok: false, reason: "invalid" };
  const lang = getPlayerLang(player);
  const cost = count === 10 ? GACHA_COST_TEN : GACHA_COST_SINGLE * count;
  const coins = getScore(player, "ec_coins");
  if (coins < cost) {
    try {
      player.playSound("note.bass", { volume: 0.6, pitch: 0.7 });
      player.sendMessage(tr(lang, "noCoinsChat", { cost, coins }));
    } catch {
      // 無視
    }
    setHeldActionBar(player, tr(lang, "noCoinsBar", { coins, cost }), 1600, 3);
    return { ok: false, reason: "coins", cost, coins };
  }

  setScore(player, "ec_coins", coins - cost);
  const results = [];
  let hasSsr = false;
  let hasSrOrNew = false;
  let totalRefund = 0;
  for (let i = 0; i < count; i++) {
    const res = pickOneGachaReward(player, lang);
    results.push(res);
    if (res.rarity === "SSR") hasSsr = true;
    if (res.rarity === "SR" || res.isNewElement) hasSrOrNew = true;
    totalRefund += res.refund;
  }

  const afterCoins = getScore(player, "ec_coins");
  const afterPity = getScore(player, "ec_pity");
  try {
    player.sendMessage(tr(lang, "gachaHeader", { n: count }));
    for (const r of results) {
      player.sendMessage(" " + r.line);
    }
    player.sendMessage(
      tr(lang, "gachaSummary", {
        coins: afterCoins,
        refund: totalRefund > 0 ? tr(lang, "gachaRefundInline", { v: totalRefund }) : "",
        pity: GACHA_PITY_MAX - afterPity,
      })
    );
  } catch {
    // 無視
  }

  if (hasSsr) {
    try {
      player.playSound("random.levelup", { volume: 0.95, pitch: 1.4 });
      player.onScreenDisplay.setTitle(tr(lang, "ssrTitle"), {
        subtitle: results.find((r) => r.rarity === "SSR")?.line ?? "",
        fadeInDuration: 3,
        stayDuration: 30,
        fadeOutDuration: 10,
      });
    } catch {
      // 無視
    }
    for (let i = 0; i < 16; i++) {
      try {
        player.dimension.spawnParticle("minecraft:totem_particle", {
          x: player.location.x + (Math.random() - 0.5) * 1.8,
          y: player.location.y + 1.0 + Math.random() * 1.2,
          z: player.location.z + (Math.random() - 0.5) * 1.8,
        });
      } catch {
        // 無視
      }
    }
  } else if (hasSrOrNew) {
    try {
      player.playSound("note.pling", { volume: 0.75, pitch: 1.45 });
    } catch {
      // 無視
    }
    setHeldActionBar(player, results.find((r) => r.isNewElement || r.rarity === "SR").line, 2600, 3);
  } else {
    try {
      player.playSound("random.orb", { volume: 0.6, pitch: 1.25 });
    } catch {
      // 無視
    }
    setHeldActionBar(player, results[0].line, 2000, 3);
  }
  return { ok: true, count, results, afterCoins, afterPity, totalRefund };
}

function showPlayerProfile(player) {
  if (!player || !player.isValid()) return;
  syncKillUnlocks(player, true);
  const coins = getScore(player, "ec_coins");
  const kills = getScore(player, "ec_kills");
  const pity = getScore(player, "ec_pity");
  const rank = getRankTierForKills(kills);
  const nextRank = getNextRankTierForKills(kills);
  const pref = getPrefixModeInfo(player, kills);
  const killFx = getSelectedKillEffectInfo(player, kills);
  const auraFx = getSelectedAuraEffectInfo(player, kills);
  const eqId = getEquippedPassiveId(player);
  const eqLv = eqId ? getPassiveLevel(player, eqId) : 0;
  const unlockedExtras = UNLOCKABLE_ELEMENTS.filter((id) => isElementUnlocked(player, id))
    .map((id) => ROLE_CONFIG[id]?.label ?? id);

  try {
    player.sendMessage("§e§l=== 戦績＆育成プロフィール ===");
    player.sendMessage("§fランク: " + rank.tag + " §7(累計 " + kills + " キル" + (nextRank ? " / 次まであと " + (nextRank.minKills - kills) + " キル" : " / 最高ランク!") + ")");
    player.sendMessage("§f名前の左側（称号）: §b" + pref.label);
    player.sendMessage("§f所持コイン: §e" + coins + "  §7|  SSR天井まで: §d" + (GACHA_PITY_MAX - pity) + "回");
    player.sendMessage("§f解放済み追加属性: §b" + (unlockedExtras.length > 0 ? unlockedExtras.join(" / ") : "なし（ガチャで解放！）"));
    player.sendMessage("§f装備パッシブ: §a" + (eqId ? PASSIVE_BY_ID[eqId].name + " Lv" + eqLv + "/" + MAX_PASSIVE_LEVEL + " (" + PASSIVE_BY_ID[eqId].desc + ")" : "未装備（ガチャで入手！）"));
    player.sendMessage("§fキル演出: §d" + killFx.label + "  §7|  §f自身パーティクル: §a" + auraFx.label);
    player.sendMessage("§7ガチャ: /function gacha_menu  |  見た目・称号設定: /function cosmetic_menu");
  } catch {
    // 無視
  }
}

function cycleEquippedPassive(player) {
  const owned = PASSIVE_LIST.filter((pv) => getPassiveLevel(player, pv.id) > 0);
  if (owned.length === 0) {
    try {
      player.sendMessage("§cまだパッシブを持っていません！ /function gacha で入手しよう！");
    } catch {
      // 無視
    }
    return;
  }
  const curId = getEquippedPassiveId(player);
  const curIdx = owned.findIndex((pv) => pv.id === curId);
  const next = owned[(curIdx + 1) % owned.length];
  const lv = getPassiveLevel(player, next.id);
  setEquippedPassiveId(player, next.id);
  try {
    player.playSound("random.orb", { volume: 0.55, pitch: 1.5 });
    player.sendMessage("§a[パッシブ切替] §f" + next.name + " Lv" + lv + "/" + MAX_PASSIVE_LEVEL + " §7(" + next.desc + ")");
  } catch {
    // 無視
  }
  setHeldActionBar(player, "§aパッシブ: §f" + next.name + " Lv" + lv, 1800, 2);
}

function cycleCosmeticTier(player) {
  const kills = getScore(player, "ec_kills");
  const cur = getSelectedKillEffectInfo(player, kills);
  const curIdx = KILL_EFFECT_PRESETS.findIndex((p) => p.id === cur.mode);
  const next = KILL_EFFECT_PRESETS[(curIdx + 1) % KILL_EFFECT_PRESETS.length];
  setKillEffectMode(player, next.id);
}

function unlockAllElementsForPlayer(player) {
  for (const id of UNLOCKABLE_ELEMENTS) {
    unlockElement(player, id);
  }
  try {
    player.playSound("random.levelup", { volume: 0.75, pitch: 1.3 });
    player.sendMessage("§b[全属性解放] 追加14属性（SR: 溶岩・鋼鉄・血潮・砂塵・翠蔦 / SSR: 霧影・鏡反・音響・星霜・陽炎 / キル解放: 爆炎・輪廻・霊界・宇宙）をすべて解放しました！（tag: *_a 付与）");
  } catch {
    // 無視
  }
}

/**
 * ActionFormData を安全に表示します（UserBusy時は数ティック待って自動リトライ）
 */
function showFormSafe(player, form, onSubmit, attempt = 0) {
  if (!player || !player.isValid()) return;
  try {
    form.show(player).then((res) => {
      if (!player.isValid()) return;
      if (res.canceled) {
        if (res.cancelationReason === "UserBusy" && attempt < 3) {
          system.runTimeout(() => showFormSafe(player, form, onSubmit, attempt + 1), 4);
        }
        return;
      }
      if (typeof res.selection === "number") {
        onSubmit(res.selection);
      }
    }).catch(() => {
      // 非対応環境・フォーム閉じ時などは無視
    });
  } catch {
    // 無視
  }
}

function showModalFormSafe(player, form, onSubmit, attempt = 0) {
  if (!player || !player.isValid()) return;
  try {
    form.show(player).then((res) => {
      if (!player.isValid()) return;
      if (res.canceled) {
        if (res.cancelationReason === "UserBusy" && attempt < 3) {
          system.runTimeout(() => showModalFormSafe(player, form, onSubmit, attempt + 1), 4);
        }
        return;
      }
      if (Array.isArray(res.formValues)) {
        onSubmit(res.formValues);
      }
    }).catch(() => {
      // 無視
    });
  } catch {
    // 無視
  }
}

function setCosmeticTierById(player, tierId) {
  const target = RANK_TIERS.find((t) => t.id === tierId);
  if (!target) return;
  setKillEffectMode(player, target.killFx);
}

function openLanguageMenu(player) {
  if (!player || !player.isValid()) return;
  const curLang = getPlayerLang(player);
  const curOpt = LANG_OPTIONS.find((o) => o.id === curLang) || LANG_OPTIONS[0];
  const form = new ActionFormData()
    .title(tr(curLang, "langTitle"))
    .body(tr(curLang, "langBody", { v: curOpt.label }));

  for (const opt of LANG_OPTIONS) {
    const isCur = opt.id === curLang;
    form.button((isCur ? "§e§l" + tr(curLang, "selectedTag") : "§f") + opt.label);
  }
  form.button(tr(curLang, "btnBack"));

  showFormSafe(player, form, (sel) => {
    if (sel >= 0 && sel < LANG_OPTIONS.length) {
      setPlayerLang(player, LANG_OPTIONS[sel].id);
      openLanguageMenu(player);
    } else {
      openGachaMenu(player);
    }
  });
}

function openGachaResultMenu(player, pullOutcome, notice = "") {
  if (!player || !player.isValid()) return;
  const lang = getPlayerLang(player);
  const coins = getScore(player, "ec_coins");
  const pity = getScore(player, "ec_pity");
  let body = "";
  if (notice) {
    body += notice + "\\n\\n";
  } else if (pullOutcome && pullOutcome.ok) {
    body += tr(lang, "pullResultHead", { n: pullOutcome.count }) + "\\n";
    for (const r of pullOutcome.results) {
      body += "・" + r.line + "\\n";
    }
    body += "\\n" + tr(lang, "afterCoins", { v: pullOutcome.afterCoins });
    if (pullOutcome.totalRefund > 0) {
      body += tr(lang, "refund", { v: pullOutcome.totalRefund });
    }
    body += "\\n" + tr(lang, "pityShort", { v: GACHA_PITY_MAX - pullOutcome.afterPity });
  } else if (pullOutcome && pullOutcome.reason === "coins") {
    body += tr(lang, "noCoins", { cost: pullOutcome.cost, coins: pullOutcome.coins });
  } else {
    body += tr(lang, "coins", { v: coins }) + "\\n" + tr(lang, "pityShort", { v: GACHA_PITY_MAX - pity });
  }

  const form = new ActionFormData()
    .title(tr(lang, "gachaResultTitle"))
    .body(body)
    .button(tr(lang, "btnAgain1"))
    .button(tr(lang, "btnPull10"))
    .button(tr(lang, "btnPassive"))
    .button(tr(lang, "btnBackMain"));

  showFormSafe(player, form, (sel) => {
    if (sel === 0) {
      openGachaResultMenu(player, runGachaPull(player, 1));
    } else if (sel === 1) {
      openGachaResultMenu(player, runGachaPull(player, 10));
    } else if (sel === 2) {
      openPassiveMenu(player);
    } else {
      openGachaMenu(player);
    }
  });
}

function openPassiveMenu(player) {
  if (!player || !player.isValid()) return;
  const lang = getPlayerLang(player);
  const eqId = getEquippedPassiveId(player);
  const eqLv = eqId ? getPassiveLevel(player, eqId) : 0;
  const owned = PASSIVE_LIST.filter((pv) => getPassiveLevel(player, pv.id) > 0);

  let body = tr(lang, "currentEquip");
  if (eqId && PASSIVE_BY_ID[eqId]) {
    const loc = localizePassive(PASSIVE_BY_ID[eqId], lang);
    body += "§a" + loc.name + " Lv" + eqLv + "/" + MAX_PASSIVE_LEVEL + "\\n§7" + loc.desc;
  } else {
    body += tr(lang, "unequipped");
  }
  body += "\\n" + tr(lang, "ownedPassives", { a: owned.length, b: PASSIVE_LIST.length });
  body += "\\n" + tr(lang, "passiveHint");

  const form = new ActionFormData()
    .title(tr(lang, "passiveTitle"))
    .body(body);

  const actions = [];
  if (eqId) {
    form.button(tr(lang, "btnUnequip"));
    actions.push({ type: "unequip" });
  }

  for (const pv of owned) {
    const lv = getPassiveLevel(player, pv.id);
    const isEq = pv.id === eqId;
    const loc = localizePassive(pv, lang);
    const rTag = pv.rarity === "SSR" ? "§6[SSR]" : pv.rarity === "SR" ? "§b[SR]" : "§7[R]";
    const label = isEq
      ? tr(lang, "equippedTag") + rTag + " §f" + loc.name + " Lv" + lv + "/" + MAX_PASSIVE_LEVEL + "\\n§7" + loc.desc
      : rTag + " §f" + loc.name + " Lv" + lv + "/" + MAX_PASSIVE_LEVEL + "\\n§7" + loc.desc;
    form.button(label);
    actions.push({ type: isEq ? "unequip" : "equip", passive: pv, lv });
  }

  if (owned.length === 0) {
    form.button(tr(lang, "btnGoGacha"));
    actions.push({ type: "goto_gacha" });
  }

  form.button(tr(lang, "btnBack"));
  actions.push({ type: "back" });

  showFormSafe(player, form, (sel) => {
    const act = actions[sel];
    if (!act || act.type === "back") {
      openGachaMenu(player);
      return;
    }
    if (act.type === "goto_gacha") {
      openGachaResultMenu(player, runGachaPull(player, 1));
      return;
    }
    if (act.type === "unequip") {
      setEquippedPassiveId(player, null);
      try {
        player.playSound("random.click", { volume: 0.6, pitch: 0.9 });
        player.sendMessage(tr(lang, "passiveUnequipMsg"));
      } catch {
        // 無視
      }
      setHeldActionBar(player, tr(lang, "passiveUnequipBar"), 1500, 2);
      openPassiveMenu(player);
      return;
    }
    if (act.type === "equip") {
      setEquippedPassiveId(player, act.passive.id);
      const loc = localizePassive(act.passive, lang);
      try {
        player.playSound("random.orb", { volume: 0.6, pitch: 1.5 });
        player.sendMessage(tr(lang, "passiveEquipMsg", { name: loc.name, lv: act.lv, max: MAX_PASSIVE_LEVEL, desc: loc.desc }));
      } catch {
        // 無視
      }
      setHeldActionBar(player, tr(lang, "passiveEquipBar", { name: loc.name, lv: act.lv }), 1800, 2);
      openPassiveMenu(player);
    }
  });
}

/**
 * スキル選択・変更専用画面（解放済み属性のみをアイコン付きで表示し、1タップで即変更）
 */
function openSkillSelectMenu(player) {
  if (!player || !player.isValid()) return;
  const lang = getPlayerLang(player);
  syncKillUnlocks(player, true);
  const inLobby = player.hasTag("lobby");
  const curRole = resolvePlayerRoleTag(player, activeRoleMap.get(player.id) || null);
  const orderedTags = [
    ...Object.keys(ROLE_CONFIG).filter((t) => BASE_ELEMENT_SET.has(t)),
    ...SR_UNLOCKABLE_ELEMENTS,
    ...SSR_UNLOCKABLE_ELEMENTS,
    ...KILL_UNLOCKABLE_ELEMENTS,
  ];
  const uniqueTags = orderedTags.filter((t, idx) => ROLE_CONFIG[t] && orderedTags.indexOf(t) === idx);
  const unlockedTags = uniqueTags.filter((t) => isElementUnlocked(player, t));
  const sortedList = [...unlockedTags].sort((a, b) => (a === curRole ? -1 : b === curRole ? 1 : 0));

  const curLoc = curRole && ROLE_CONFIG[curRole] ? localizeElement(curRole, ROLE_CONFIG[curRole], lang) : null;
  const body =
    tr(lang, "curRole") + (curLoc ? "§e§l" + curLoc.label + " §f" + curLoc.nameJa : tr(lang, "unselected")) + "\\n" +
    tr(lang, "elemUnlockedSummary", { a: unlockedTags.length, b: uniqueTags.length }) + "\\n" +
    (inLobby ? tr(lang, "skillSelectHintLobby") : tr(lang, "skillSelectHintNoLobby"));

  const form = new ActionFormData()
    .title(tr(lang, "skillSelectTitle"))
    .body(body);

  for (const roleTag of sortedList) {
    const role = ROLE_CONFIG[roleTag];
    if (!role) continue;
    const loc = localizeElement(roleTag, role, lang);
    const isCur = curRole === roleTag;
    const isBase = BASE_ELEMENT_SET.has(roleTag);
    const isSr = SR_UNLOCKABLE_ELEMENTS.includes(roleTag);
    const isSsr = SSR_UNLOCKABLE_ELEMENTS.includes(roleTag);
    const killReq = KILL_UNLOCK_REQUIREMENTS[roleTag];
    const tierColor = isBase ? "§a" : isSr ? "§b" : isSsr ? "§6" : "§c";
    const tierBadge = isBase ? "BASE" : isSr ? "SR" : isSsr ? "SSR" : killReq + "K";
    const line1 = isCur
      ? "§a§l✔ " + loc.label + " §f" + loc.nameJa
      : tierColor + "● §f§l" + loc.label + " §7" + loc.nameJa;
    const line2 = isCur
      ? "§a" + tr(lang, "inUseTag").trim() + " §7| " + tierColor + tierBadge + " §7| §c+" + role.bonusHpHearts + "♥"
      : tierColor + tierBadge + " §7| §c+" + role.bonusHpHearts + "♥ §7| §f" + role.skillName;
    form.button(line1 + "\\n" + line2, role.skillIcon);
  }
  form.button(tr(lang, "btnBack"));

  showFormSafe(player, form, (sel) => {
    if (sel < 0 || sel >= sortedList.length) {
      openGachaMenu(player);
      return;
    }
    const targetTag = sortedList[sel];
    const targetRole = ROLE_CONFIG[targetTag];
    if (!targetRole) {
      openSkillSelectMenu(player);
      return;
    }
    if (!player.hasTag("lobby")) {
      try {
        player.playSound("note.bass", { volume: 0.65, pitch: 0.75 });
        player.sendMessage(tr(lang, "roleChangeLobbyOnlyMsg"));
      } catch {
        // 無視
      }
      openSkillSelectMenu(player);
      return;
    }
    if (curRole === targetTag) {
      openSkillSelectMenu(player);
      return;
    }
    for (const oldTag of ROLE_TAG_LIST) {
      try {
        if (player.hasTag(oldTag)) player.removeTag(oldTag);
      } catch {
        // 無視
      }
    }
    try {
      player.addTag(targetTag);
    } catch {
      // 無視
    }
    activeRoleMap.delete(player.id);
    const tLoc = localizeElement(targetTag, targetRole, lang);
    const roleDisp = tLoc.label + "・" + tLoc.nameJa;
    try {
      player.playSound("random.orb", { volume: 0.75, pitch: 1.35 });
      player.sendMessage(tr(lang, "roleChangedMsg", { role: roleDisp }));
    } catch {
      // 無視
    }
    setHeldActionBar(player, tr(lang, "roleChangedBar", { role: roleDisp }), 1800, 3);
    openSkillSelectMenu(player);
  });
}

/**
 * スキル内容・詳細確認専用画面（役職切替は別画面 openSkillSelectMenu に分離）
 */
function openElementDetailMenu(player, roleTag, returnTab = "all") {
  if (!player || !player.isValid()) return;
  const role = ROLE_CONFIG[roleTag];
  if (!role) {
    openElementMenu(player, returnTab);
    return;
  }
  const lang = getPlayerLang(player);
  const loc = localizeElement(roleTag, role, lang);
  const unlocked = isElementUnlocked(player, roleTag);
  const curRole = resolvePlayerRoleTag(player, activeRoleMap.get(player.id) || null);
  const isCur = curRole === roleTag;
  const curKills = getScore(player, "ec_kills");
  const isBase = BASE_ELEMENT_SET.has(roleTag);
  const isSr = SR_UNLOCKABLE_ELEMENTS.includes(roleTag);
  const isSsr = SSR_UNLOCKABLE_ELEMENTS.includes(roleTag);
  const killReq = KILL_UNLOCK_REQUIREMENTS[roleTag];

  const tierLabel = isBase
    ? tr(lang, "detailTierBase")
    : isSr
    ? tr(lang, "detailTierSr")
    : isSsr
    ? tr(lang, "detailTierSsr")
    : tr(lang, "detailTierKill");

  const statusLine = unlocked
    ? (isCur ? "§a§l✔ " + tr(lang, "inUseTag") : "§a● " + tr(lang, "unlockedTag").trim())
    : killReq !== undefined
    ? tr(lang, "detailLockedKill", { req: killReq, cur: curKills })
    : isSsr
    ? tr(lang, "detailLockedSsr")
    : tr(lang, "detailLockedSr");

  const divider = "§8────────────────";
  let body =
    tierLabel + "  §7|  " + statusLine + "\\n" +
    tr(lang, "detailHp", { h: role.bonusHpHearts, hp: role.bonusHpHearts * 2 }) + "\\n" +
    divider;

  const loreDict = ITEM_LORE_MAP_I18N[lang] || ITEM_LORE_MAP_I18N.ja;
  const cleanLore = (itemId) => {
    const lines = loreDict[itemId] || ITEM_LORE_MAP_I18N.ja[itemId] || [];
    return lines.filter((line) => !line.startsWith("§8")).join("\\n");
  };

  body += "\\n" + tr(lang, "detailWeaponHead") + "\\n" + cleanLore(role.weaponId);
  body += "\\n" + divider;
  body += "\\n" + tr(lang, "detailSkillHead") + "\\n" + cleanLore(role.skillId);
  body += "\\n" + divider;
  body += "\\n" + tr(lang, "detailUltHead") + "\\n" + cleanLore(role.ultId);
  if (unlocked) {
    const tagHint = isBase || killReq !== undefined ? roleTag : roleTag + "_a";
    body += "\\n" + divider + "\\n" + tr(lang, "detailUnlockCmd", { id: roleTag, tag: tagHint });
  }

  const form = new ActionFormData()
    .title("§e§l" + loc.label + " §f" + loc.nameJa)
    .body(body)
    .button(tr(lang, "btnBack"));

  showFormSafe(player, form, () => {
    openElementMenu(player, returnTab);
  });
}

function openElementMenu(player, tab = "all") {
  if (!player || !player.isValid()) return;
  const lang = getPlayerLang(player);
  syncKillUnlocks(player, true);
  const curRole = resolvePlayerRoleTag(player, activeRoleMap.get(player.id) || null);
  const curKills = getScore(player, "ec_kills");
  const orderedTags = [
    ...Object.keys(ROLE_CONFIG).filter((t) => BASE_ELEMENT_SET.has(t)),
    ...SR_UNLOCKABLE_ELEMENTS,
    ...SSR_UNLOCKABLE_ELEMENTS,
    ...KILL_UNLOCKABLE_ELEMENTS,
  ];
  const uniqueTags = orderedTags.filter((t, idx) => ROLE_CONFIG[t] && orderedTags.indexOf(t) === idx);
  const unlockedTags = uniqueTags.filter((t) => isElementUnlocked(player, t));
  const lockedTags = uniqueTags.filter((t) => !isElementUnlocked(player, t));

  const curLoc = curRole && ROLE_CONFIG[curRole] ? localizeElement(curRole, ROLE_CONFIG[curRole], lang) : null;
  let body =
    tr(lang, "curRole") + (curLoc ? "§e§l" + curLoc.label + " §f" + curLoc.nameJa : tr(lang, "unselected")) + "\\n" +
    tr(lang, "elemUnlockedSummary", { a: unlockedTags.length, b: uniqueTags.length }) +
    "  §7|  " + tr(lang, "elemKillsShort", { n: curKills }) + "\\n" +
    tr(lang, "elemInfoHint");

  const activeList = tab === "all" ? uniqueTags : tab === "locked" ? lockedTags : unlockedTags;
  if (activeList.length === 0) {
    body += "\\n\\n" + tr(lang, "elemNoneInTab");
  }

  // 使用中の属性を先頭へ並べて探しやすくする
  const sortedList = [...activeList].sort((a, b) => (a === curRole ? -1 : b === curRole ? 1 : 0));

  const form = new ActionFormData()
    .title(tr(lang, "elemTitle"))
    .body(body);

  const actions = [];
  for (const roleTag of sortedList) {
    const role = ROLE_CONFIG[roleTag];
    if (!role) continue;
    const loc = localizeElement(roleTag, role, lang);
    const unlocked = isElementUnlocked(player, roleTag);
    const isCur = curRole === roleTag;
    const isBase = BASE_ELEMENT_SET.has(roleTag);
    const isSr = SR_UNLOCKABLE_ELEMENTS.includes(roleTag);
    const isSsr = SSR_UNLOCKABLE_ELEMENTS.includes(roleTag);
    const killReq = KILL_UNLOCK_REQUIREMENTS[roleTag];

    const tierColor = isBase ? "§a" : isSr ? "§b" : isSsr ? "§6" : "§c";
    const tierBadge = isBase ? "BASE" : isSr ? "SR" : isSsr ? "SSR" : killReq + "K";

    let line1 = "";
    let line2 = "";
    if (isCur) {
      line1 = "§a§l✔ " + loc.label + " §f" + loc.nameJa;
      line2 = "§a" + tr(lang, "inUseTag").trim() + " §7| " + tierColor + tierBadge + " §7| §c+" + role.bonusHpHearts + "♥";
    } else if (unlocked) {
      line1 = tierColor + "● §f§l" + loc.label + " §7" + loc.nameJa;
      line2 = tierColor + tierBadge + " §7| §c+" + role.bonusHpHearts + "♥ §7| §f" + role.skillName;
    } else if (killReq !== undefined) {
      line1 = "§8🔒 " + loc.label + " " + loc.nameJa;
      line2 = "§8" + curKills + "/" + killReq + "K  |  +" + role.bonusHpHearts + "♥";
    } else {
      line1 = "§8🔒 " + loc.label + " " + loc.nameJa;
      line2 = "§8" + tierBadge + tr(lang, "lockedTag");
    }

    form.button(line1 + "\\n" + line2, role.skillIcon);
    actions.push({ kind: "role", roleTag });
  }

  // 下部にシンプルなタブ切替ボタンを配置（1タップで切替）
  if (tab !== "unlocked") {
    form.button(tr(lang, "elemFilterUnlocked", { n: unlockedTags.length }));
    actions.push({ kind: "tab", tab: "unlocked" });
  }
  if (tab !== "locked" && lockedTags.length > 0) {
    form.button(tr(lang, "elemFilterLocked", { n: lockedTags.length }));
    actions.push({ kind: "tab", tab: "locked" });
  }
  if (tab !== "all") {
    form.button(tr(lang, "elemFilterAll", { n: uniqueTags.length }));
    actions.push({ kind: "tab", tab: "all" });
  }
  form.button(tr(lang, "btnBack"));
  actions.push({ kind: "back" });

  showFormSafe(player, form, (sel) => {
    const act = actions[sel];
    if (!act || act.kind === "back") {
      openGachaMenu(player);
      return;
    }
    if (act.kind === "tab") {
      openElementMenu(player, act.tab);
      return;
    }
    openElementDetailMenu(player, act.roleTag, tab);
  });
}

function openCustomPrefixModal(player) {
  if (!player || !player.isValid()) return;
  const lang = getPlayerLang(player);
  const current = getCustomPrefixText(player);
  const form = new ModalFormData()
    .title(tr(lang, "customPrefTitle"))
    .textField(
      tr(lang, "customPrefLabel"),
      tr(lang, "customPrefPlaceholder"),
      current
    );

  showModalFormSafe(player, form, (values) => {
    const input = typeof values[0] === "string" ? values[0] : "";
    if (!input.trim()) {
      setPrefixMode(player, "none");
    } else {
      setPrefixMode(player, "custom", input);
    }
    openPrefixMenu(player);
  });
}

function openPrefixMenu(player) {
  if (!player || !player.isValid()) return;
  const lang = getPlayerLang(player);
  const kills = getScore(player, "ec_kills");
  const cur = getPrefixModeInfo(player, kills);
  const curLabel = getLocalizedPrefixLabel(cur, lang);
  const form = new ActionFormData()
    .title(tr(lang, "prefTitle"))
    .body(tr(lang, "curSetting") + curLabel + "\\n" + tr(lang, "sampleDisp") + (cur.text ? cur.text + " §r" + player.name : player.name) + "\\n\\n" + tr(lang, "prefHint"));

  const actions = [];
  form.button((cur.mode === "none" ? "§b§l" + tr(lang, "selectedTag") : "§8") + tr(lang, "btnPrefNone"));
  actions.push({ type: "mode", mode: "none" });

  form.button((cur.mode === "auto" ? "§b§l" + tr(lang, "selectedTag") : "§a") + tr(lang, "btnPrefAuto"));
  actions.push({ type: "mode", mode: "auto" });

  form.button((cur.mode === "custom" ? "§b§l" + tr(lang, "selectedTag") : "§e") + tr(lang, "btnPrefCustom"));
  actions.push({ type: "custom" });

  for (const tier of RANK_TIERS) {
    const key = "tier:" + tier.id;
    const loc = localizeRank(tier, lang);
    form.button((cur.mode === key ? "§b§l" + tr(lang, "selectedTag") : "§f") + loc.tag + " §7(" + loc.label + ")");
    actions.push({ type: "mode", mode: key });
  }

  form.button(tr(lang, "btnBack"));
  actions.push({ type: "back" });

  showFormSafe(player, form, (sel) => {
    const act = actions[sel];
    if (!act || act.type === "back") {
      openCosmeticMenu(player);
      return;
    }
    if (act.type === "custom") {
      openCustomPrefixModal(player);
      return;
    }
    setPrefixMode(player, act.mode);
    openPrefixMenu(player);
  });
}

function openKillEffectMenu(player) {
  if (!player || !player.isValid()) return;
  const lang = getPlayerLang(player);
  const kills = getScore(player, "ec_kills");
  const cur = getSelectedKillEffectInfo(player, kills);
  const form = new ActionFormData()
    .title(tr(lang, "killTitle"))
    .body(tr(lang, "curSetting") + "§d" + getLocalizedKillFxLabel(cur, lang) + "\\n" + tr(lang, "killHint"));

  const actions = [];
  for (const preset of KILL_EFFECT_PRESETS) {
    const isCur = cur.mode === preset.id;
    form.button((isCur ? "§d§l" + tr(lang, "selectedTag") : preset.id === "none" ? "§8" : "§f") + localizePresetName(KILL_FX_I18N, preset, lang));
    actions.push(preset.id);
  }
  form.button(tr(lang, "btnBack"));
  actions.push("__back");

  showFormSafe(player, form, (sel) => {
    const id = actions[sel];
    if (!id || id === "__back") {
      openCosmeticMenu(player);
      return;
    }
    setKillEffectMode(player, id);
    openKillEffectMenu(player);
  });
}

function openAuraEffectMenu(player) {
  if (!player || !player.isValid()) return;
  const lang = getPlayerLang(player);
  const kills = getScore(player, "ec_kills");
  const cur = getSelectedAuraEffectInfo(player, kills);
  const form = new ActionFormData()
    .title(tr(lang, "auraTitle"))
    .body(tr(lang, "curSetting") + "§a" + getLocalizedAuraFxLabel(cur, lang) + "\\n" + tr(lang, "auraHint"));

  const actions = [];
  for (const preset of AURA_EFFECT_PRESETS) {
    const isCur = cur.mode === preset.id;
    form.button((isCur ? "§a§l" + tr(lang, "selectedTag") : preset.id === "none" ? "§8" : "§f") + localizePresetName(AURA_FX_I18N, preset, lang));
    actions.push(preset.id);
  }
  form.button(tr(lang, "btnBack"));
  actions.push("__back");

  showFormSafe(player, form, (sel) => {
    const id = actions[sel];
    if (!id || id === "__back") {
      openCosmeticMenu(player);
      return;
    }
    setAuraEffectMode(player, id);
    openAuraEffectMenu(player);
  });
}

function openCosmeticMenu(player) {
  if (!player || !player.isValid()) return;
  const lang = getPlayerLang(player);
  syncKillUnlocks(player, true);
  const kills = getScore(player, "ec_kills");
  const pref = getPrefixModeInfo(player, kills);
  const killFx = getSelectedKillEffectInfo(player, kills);
  const auraFx = getSelectedAuraEffectInfo(player, kills);
  const nextRank = getNextRankTierForKills(kills);

  let body = tr(lang, "totalKills", { v: kills });
  body += nextRank ? tr(lang, "nextRank", { v: nextRank.minKills - kills }) : tr(lang, "maxRank");
  body += "\\n" + tr(lang, "prefixLine", { v: getLocalizedPrefixLabel(pref, lang) });
  body += "\\n" + tr(lang, "killFxLine", { v: getLocalizedKillFxLabel(killFx, lang) });
  body += "\\n" + tr(lang, "auraLine", { v: getLocalizedAuraFxLabel(auraFx, lang) });
  body += "\\n\\n" + tr(lang, "cosHint");

  const form = new ActionFormData()
    .title(tr(lang, "cosTitle"))
    .body(body)
    .button(tr(lang, "btnPref"))
    .button(tr(lang, "btnKillFx"))
    .button(tr(lang, "btnAura"))
    .button(tr(lang, "btnAllOff"))
    .button(tr(lang, "btnAllAuto"))
    .button(tr(lang, "btnBack"));

  showFormSafe(player, form, (sel) => {
    if (sel === 0) {
      openPrefixMenu(player);
    } else if (sel === 1) {
      openKillEffectMenu(player);
    } else if (sel === 2) {
      openAuraEffectMenu(player);
    } else if (sel === 3) {
      setPrefixMode(player, "none");
      setKillEffectMode(player, "none");
      setAuraEffectMode(player, "none");
      openCosmeticMenu(player);
    } else if (sel === 4) {
      setPrefixMode(player, "auto");
      setKillEffectMode(player, "auto");
      setAuraEffectMode(player, "auto");
      openCosmeticMenu(player);
    } else {
      openGachaMenu(player);
    }
  });
}

function resetDummyHealth(dummy) {
  if (!dummy || !dummy.isValid()) return;
  try {
    const hp = dummy.getComponent("minecraft:health");
    if (hp) {
      if (typeof hp.resetToMaxValue === "function") {
        hp.resetToMaxValue();
      } else if (typeof hp.effectiveMax === "number") {
        hp.setCurrentValue(hp.effectiveMax);
      }
    }
  } catch {
    // 無視
  }
}

function formatDummyDmg(n) {
  const rounded = Math.round(n * 10) / 10;
  return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1);
}

function spawnTrainingDummy(player) {
  if (!player || !player.isValid()) return;
  const lang = getPlayerLang(player);
  const { yawDeg, forward } = getPlayerForwardAndYaw(player);
  const dim = player.dimension;
  const rawX = player.location.x + forward.x * 3.0;
  const rawZ = player.location.z + forward.z * 3.0;
  const groundY = findGroundY(dim, rawX, player.location.y + 1.5, rawZ, 12);
  const facingPlayerYaw = normalizeYawDeg(yawDeg + 180);
  try {
    let dummy;
    try {
      dummy = dim.spawnEntity(DUMMY_ENTITY_ID, { x: rawX, y: groundY, z: rawZ }, { initialRotation: facingPlayerYaw });
    } catch {
      dummy = dim.spawnEntity(DUMMY_ENTITY_ID, { x: rawX, y: groundY, z: rawZ });
    }
    if (dummy && dummy.isValid()) {
      try {
        dummy.addTag("ec_training_dummy");
        dummy.nameTag = tr(lang, "dummyIdleTag");
        dummy.setRotation({ x: 0, y: facingPlayerYaw });
      } catch {
        // 無視
      }
      resetDummyHealth(dummy);
    }
    player.playSound("dig.wood", { volume: 0.85, pitch: 1.0 });
    player.sendMessage(tr(lang, "dummySpawnMsg"));
  } catch {
    // 無視
  }
}

function clearTrainingDummies(player) {
  const lang = player ? getPlayerLang(player) : "ja";
  let removed = 0;
  for (const dimId of ["minecraft:overworld", "minecraft:nether", "minecraft:the_end"]) {
    try {
      const dim = world.getDimension(dimId);
      const list = dim.getEntities({ type: DUMMY_ENTITY_ID });
      for (const d of list) {
        if (!d || !d.isValid()) continue;
        dummyStatsMap.delete(d.id);
        try {
          d.triggerEvent("elemental:despawn");
        } catch {
          // 無視
        }
        try {
          d.remove();
        } catch {
          // 無視
        }
        removed++;
      }
    } catch {
      // 未ロードディメンションは無視
    }
  }
  if (player && player.isValid()) {
    try {
      player.playSound("random.pop", { volume: 0.7, pitch: removed > 0 ? 1.2 : 0.7 });
      player.sendMessage(
        removed > 0 ? tr(lang, "dummyClearMsg", { n: removed }) : tr(lang, "dummyNoneMsg")
      );
    } catch {
      // 無視
    }
  }
}

// =============================================================================
// 浮き文字キル数ランキング（elemental:ranking_text）
// =============================================================================
function buildKillRankingText() {
  ensureScoreboards();
  const lines = ["§6§l=== KILL RANKING ==="];
  let entries = [];
  try {
    const obj = objectiveCache.get("ec_kills") || world.scoreboard.getObjective("ec_kills");
    if (obj && typeof obj.getScores === "function") {
      const scores = obj.getScores();
      for (const s of scores) {
        const scoreVal = typeof s.score === "number" ? s.score : 0;
        if (scoreVal <= 0) continue;
        let name = "";
        try {
          name = s.participant ? String(s.participant.displayName || "") : "";
        } catch {
          name = "";
        }
        if (!name || name.startsWith("commands.scoreboard.")) continue;
        entries.push({ name, kills: scoreVal });
      }
    }
  } catch {
    // 無視
  }
  entries.sort((a, b) => b.kills - a.kills);
  if (entries.length === 0) {
    lines.push("§7No kills recorded yet");
  } else {
    const top = entries.slice(0, 10);
    for (let i = 0; i < top.length; i++) {
      const rank = i + 1;
      const color = rank === 1 ? "§e§l" : rank === 2 ? "§f§l" : rank === 3 ? "§c§l" : "§7";
      lines.push(color + "#" + rank + " §f" + top[i].name + " §7- §6" + top[i].kills + " §ekills");
    }
  }
  return lines.join("\\n");
}

function updateAllKillRankingEntities() {
  let text = null;
  for (const dimId of ["minecraft:overworld", "minecraft:nether", "minecraft:the_end"]) {
    try {
      const dim = world.getDimension(dimId);
      const list = dim.getEntities({ type: RANKING_ENTITY_ID });
      if (!list || list.length === 0) continue;
      if (text === null) text = buildKillRankingText();
      for (const ent of list) {
        if (!ent || !ent.isValid()) continue;
        try {
          if (ent.nameTag !== text) ent.nameTag = text;
        } catch {
          // 無視
        }
      }
    } catch {
      // 未ロードディメンションは無視
    }
  }
}

function spawnKillRankingEntity(player) {
  if (!player || !player.isValid()) return;
  const lang = getPlayerLang(player);
  const { forward } = getPlayerForwardAndYaw(player);
  const dim = player.dimension;
  const loc = {
    x: player.location.x + forward.x * 2.5,
    y: player.location.y + 1.8,
    z: player.location.z + forward.z * 2.5,
  };
  try {
    const ent = dim.spawnEntity(RANKING_ENTITY_ID, loc);
    if (ent && ent.isValid()) {
      try {
        ent.addTag("ec_ranking_text");
        ent.nameTag = buildKillRankingText();
      } catch {
        // 無視
      }
    }
    player.playSound("random.orb", { volume: 0.75, pitch: 1.35 });
    player.sendMessage(tr(lang, "rankingSpawnMsg"));
  } catch {
    // 無視
  }
}

function clearKillRankingEntities(player) {
  const lang = player ? getPlayerLang(player) : "ja";
  let removed = 0;
  for (const dimId of ["minecraft:overworld", "minecraft:nether", "minecraft:the_end"]) {
    try {
      const dim = world.getDimension(dimId);
      const list = dim.getEntities({ type: RANKING_ENTITY_ID });
      for (const ent of list) {
        if (!ent || !ent.isValid()) continue;
        try {
          ent.triggerEvent("elemental:despawn");
        } catch {
          // 無視
        }
        try {
          ent.remove();
        } catch {
          // 無視
        }
        removed++;
      }
    } catch {
      // 未ロードディメンションは無視
    }
  }
  if (player && player.isValid()) {
    try {
      player.playSound("random.pop", { volume: 0.7, pitch: removed > 0 ? 1.2 : 0.7 });
      player.sendMessage(
        removed > 0 ? tr(lang, "rankingClearMsg", { n: removed }) : tr(lang, "rankingNoneMsg")
      );
    } catch {
      // 無視
    }
  }
}

function recordDummyDamage(dummy, rawDamage, attacker) {
  if (!dummy || !dummy.isValid()) return;
  resetDummyHealth(dummy);
  const dmg = Math.max(0, Number(rawDamage) || 0);
  if (dmg <= 0) return;
  const now = Date.now();
  let st = dummyStatsMap.get(dummy.id);
  if (!st || now - st.lastAt > DUMMY_RESET_IDLE_MS) {
    st = { total: 0, lastHit: 0, hits: [], lastAt: now, resetSeq: 0 };
    dummyStatsMap.set(dummy.id, st);
  }
  st.total += dmg;
  st.lastHit = dmg;
  st.lastAt = now;
  st.resetSeq += 1;
  st.hits.push({ at: now, dmg });
  const cutoff = now - DUMMY_DPS_WINDOW_MS;
  while (st.hits.length > 0 && st.hits[0].at < cutoff) {
    st.hits.shift();
  }
  let sumWindow = 0;
  for (const h of st.hits) sumWindow += h.dmg;
  const spanSec =
    st.hits.length >= 2
      ? Math.max(1.0, (now - st.hits[0].at) / 1000)
      : 1.0;
  const dps = sumWindow / spanSec;
  const hitTxt = formatDummyDmg(st.lastHit);
  const dpsTxt = formatDummyDmg(dps);
  const totalTxt = formatDummyDmg(st.total);
  const lang = attacker && attacker.typeId === "minecraft:player" ? getPlayerLang(attacker) : "ja";
  try {
    dummy.nameTag = tr(lang, "dummyStatsTag", { hit: hitTxt, dps: dpsTxt, total: totalTxt });
  } catch {
    // 無視
  }
  if (attacker && attacker.typeId === "minecraft:player" && attacker.isValid()) {
    setHeldActionBar(
      attacker,
      tr(lang, "dummyHitBar", { hit: hitTxt, dps: dpsTxt, total: totalTxt }),
      2200,
      3
    );
  }
  const mySeq = st.resetSeq;
  system.runTimeout(() => {
    const cur = dummyStatsMap.get(dummy.id);
    if (!cur || cur.resetSeq !== mySeq) return;
    dummyStatsMap.delete(dummy.id);
    if (dummy.isValid()) {
      try {
        dummy.nameTag = tr(lang, "dummyIdleTag");
      } catch {
        // 無視
      }
      resetDummyHealth(dummy);
    }
  }, Math.round((DUMMY_RESET_IDLE_MS / 1000) * 20));
}

function openDummyMenu(player) {
  if (!player || !player.isValid()) return;
  const lang = getPlayerLang(player);
  const form = new ActionFormData()
    .title(tr(lang, "dummyTitle"))
    .body(tr(lang, "dummyBody"))
    .button(tr(lang, "btnDummySpawn"))
    .button(tr(lang, "btnDummyClear"))
    .button(tr(lang, "btnBack"));

  showFormSafe(player, form, (sel) => {
    if (sel === 0) {
      spawnTrainingDummy(player);
    } else if (sel === 1) {
      clearTrainingDummies(player);
    } else {
      openGachaMenu(player);
    }
  });
}

function teleportToLobbySpawn(player) {
  if (!player || !player.isValid()) return;
  const opts = { dimension: player.dimension, rotation: { x: 0, y: 0 } };
  try {
    opts.dimension = world.getDimension("minecraft:overworld");
  } catch {
    // 現在ディメンションを維持
  }
  try {
    player.teleport(LOBBY_SPAWN_LOC, opts);
  } catch {
    try {
      player.teleport(LOBBY_SPAWN_LOC, { rotation: { x: 0, y: 0 } });
    } catch {
      try {
        player.teleport(LOBBY_SPAWN_LOC);
      } catch {
        // 無視
      }
    }
  }
  try {
    if (typeof player.setRotation === "function") {
      player.setRotation({ x: 0, y: 0 });
    }
  } catch {
    // 無視
  }
}

function performLobbyReset(player, teleportToLobby = false) {
  if (!player || !player.isValid()) return;
  const pid = player.id;
  lobbyReturnMap.delete(pid);
  lastAttackerMap.delete(pid);
  lastDealtDamageAtMap.delete(pid);
  sneakHoldStepsMap.delete(pid);
  comboMap.delete(pid);
  killStreakMap.delete(pid);
  mistHistoryMap.delete(pid);
  noFallUntilMap.delete(pid);
  noFallImpactShieldUntilMap.delete(pid);
  castingPlayers.delete(pid);
  swingingPlayers.delete(pid);
  activeRoleMap.delete(pid);
  try {
    stripOtherRoleItems(player, new Set());
  } catch {
    // 無視
  }
  try {
    player.removeEffect("health_boost");
  } catch {
    // 無視
  }
  try {
    lockPlayerJump(player, false, 0);
    setThirdPersonCamera(player, false);
  } catch {
    // 無視
  }
  try {
    if (player.hasTag("1v1")) player.removeTag("1v1");
  } catch {
    // 無視
  }
  try {
    if (player.hasTag("pvp")) player.removeTag("pvp");
  } catch {
    // 無視
  }
  try {
    if (!player.hasTag("lobby")) player.addTag("lobby");
  } catch {
    // 無視
  }
  if (teleportToLobby) {
    teleportToLobbySpawn(player);
    try {
      player.addEffect("resistance", 20 * 10, { amplifier: 4, showParticles: false });
      player.addEffect("instant_health", 1, { amplifier: 5, showParticles: false });
    } catch {
      // 無視
    }
  }
}

function handlePvpArmorStandTrigger(player, entity) {
  if (!player || player.typeId !== "minecraft:player" || !player.isValid()) return;
  if (!entity || entity.typeId !== "minecraft:armor_stand" || !entity.isValid()) return;
  try {
    if (!entity.hasTag("pvp")) return;
  } catch {
    return;
  }
  const now = Date.now();
  if (now - (armorStandWarpCooldownMap.get(player.id) ?? 0) < 600) return;
  armorStandWarpCooldownMap.set(player.id, now);
  // 何らかの役職タグが付いていないプレイヤーはPvPへワープ不可
  const roleTag = resolvePlayerRoleTag(player, null);
  if (!roleTag) {
    const lang = getPlayerLang(player);
    try {
      player.playSound("note.bass", { volume: 0.7, pitch: 0.75 });
      player.sendMessage(tr(lang, "pvpNoRoleMsg"));
    } catch {
      // 無視
    }
    setHeldActionBar(player, tr(lang, "pvpNoRoleBar"), 1800, 3);
    return;
  }
  lobbyReturnMap.delete(player.id);
  try {
    if (!player.hasTag("lobby")) player.addTag("lobby");
  } catch {
    // 無視
  }
  try {
    if (!player.hasTag("pvp")) player.addTag("pvp");
  } catch {
    // 無視
  }
  wasPvpLobbySet.add(player.id);
  try {
    player.teleport(PVP_ARENA_SPAWN_LOC, { dimension: player.dimension });
  } catch {
    try {
      player.teleport(PVP_ARENA_SPAWN_LOC);
    } catch {
      // 無視
    }
  }
  try {
    player.playSound("mob.endermen.portal", { volume: 0.8, pitch: 1.15 });
  } catch {
    // 無視
  }
}

function launchPlayerForward30(player) {
  if (!player || !player.isValid()) return;
  let vx = 0;
  let vy = 0;
  let vz = 1;
  try {
    const dir = player.getViewDirection();
    vx = dir.x;
    vy = dir.y;
    vz = dir.z;
  } catch {
    // 無視
  }
  const hLen = Math.hypot(vx, vz) || 1;
  const hx = vx / hLen;
  const hz = vz / hLen;
  noFallUntilMap.set(player.id, Math.max(noFallUntilMap.get(player.id) ?? 0, Date.now() + 8000));
  const bursts = [
    { delay: 0, h: 3.3, v: Math.max(0.55, Math.min(1.05, vy * 1.1 + 0.52)) },
    { delay: 3, h: 2.6, v: Math.max(0.18, Math.min(0.65, vy * 0.6 + 0.16)) },
    { delay: 6, h: 2.1, v: Math.max(0.1, Math.min(0.45, vy * 0.45 + 0.1)) },
  ];
  for (const b of bursts) {
    const run = () => {
      if (!player || !player.isValid()) return;
      try {
        player.applyKnockback(hx, hz, b.h, b.v);
      } catch {
        // 無視
      }
    };
    if (b.delay === 0) run();
    else system.runTimeout(run, b.delay);
  }
  try {
    player.playSound("mob.phantom.flap", { volume: 0.9, pitch: 1.3 });
    player.playSound("item.trident.riptide_2", { volume: 0.7, pitch: 1.1 });
  } catch {
    // 無視
  }
}

function tryTriggerLaunchPressurePlate(player, blockTypeId) {
  if (!player || player.typeId !== "minecraft:player" || !player.isValid()) return;
  if (!LAUNCH_PLATE_BLOCK_IDS.has(blockTypeId)) return;
  const now = Date.now();
  if (now - (pressurePlateLaunchCooldownMap.get(player.id) ?? 0) < 900) return;
  pressurePlateLaunchCooldownMap.set(player.id, now);
  launchPlayerForward30(player);
}

function isReturnToLobbyBlocked(player) {
  if (!player || !player.isValid()) return true;
  try {
    return player.hasTag("1v1") && !player.hasTag("lobby");
  } catch {
    return false;
  }
}

function cancelReturnToLobby(player, reason) {
  if (!player) return;
  if (!lobbyReturnMap.has(player.id)) return;
  lobbyReturnMap.delete(player.id);
  const lang = getPlayerLang(player);
  if (reason === "hurt") {
    try {
      player.playSound("note.bass", { volume: 0.75, pitch: 0.7 });
      player.sendMessage(tr(lang, "lobbyCancelHurtMsg"));
    } catch {
      // 無視
    }
    setHeldActionBar(player, tr(lang, "lobbyCancelHurtBar"), 1600, 3);
  } else if (reason === "move") {
    try {
      player.playSound("note.bass", { volume: 0.75, pitch: 0.7 });
      player.sendMessage(tr(lang, "lobbyCancelMoveMsg"));
    } catch {
      // 無視
    }
    setHeldActionBar(player, tr(lang, "lobbyCancelMoveBar"), 1600, 3);
  } else if (reason === "blocked") {
    try {
      player.playSound("note.bass", { volume: 0.75, pitch: 0.7 });
      player.sendMessage(tr(lang, "lobbyBlockedMsg"));
    } catch {
      // 無視
    }
    setHeldActionBar(player, tr(lang, "lobbyBlockedBar"), 1600, 3);
  }
}

function startReturnToLobby(player) {
  if (!player || !player.isValid()) return;
  const lang = getPlayerLang(player);
  // ロビー滞在中は一瞬で 0 70 0 にワープ！
  try {
    if (player.hasTag("lobby")) {
      lobbyReturnMap.delete(player.id);
      teleportToLobbySpawn(player);
      try {
        player.playSound("mob.endermen.portal", { volume: 0.75, pitch: 1.25 });
        player.sendMessage(tr(lang, "lobbyWarpInstantMsg"));
      } catch {
        // 無視
      }
      return;
    }
  } catch {
    // 無視
  }
  if (isReturnToLobbyBlocked(player)) {
    try {
      player.playSound("note.bass", { volume: 0.75, pitch: 0.7 });
      player.sendMessage(tr(lang, "lobbyBlockedMsg"));
    } catch {
      // 無視
    }
    setHeldActionBar(player, tr(lang, "lobbyBlockedBar"), 1600, 3);
    return;
  }
  if (lobbyReturnMap.has(player.id)) {
    try {
      player.sendMessage(tr(lang, "lobbyAlreadyMsg"));
    } catch {
      // 無視
    }
    return;
  }
  const pid = player.id;
  const token = ++lobbyReturnSeq;
  const startLoc = player.location;
  lobbyReturnMap.set(pid, {
    token,
    startedAt: Date.now(),
    lastShownSec: 3,
    startPos: { x: startLoc.x, y: startLoc.y, z: startLoc.z },
  });
  try {
    player.playSound("random.orb", { volume: 0.65, pitch: 1.0 });
    player.sendMessage(tr(lang, "lobbyStartMsg"));
  } catch {
    // 無視
  }
  setHeldActionBar(player, tr(lang, "lobbyCountdownBar", { s: "3" }), 1050, 3);
}

function openGachaMenu(player) {
  if (!player || !player.isValid()) return;
  const lang = getPlayerLang(player);
  syncKillUnlocks(player, true);
  const coins = getScore(player, "ec_coins");
  const kills = getScore(player, "ec_kills");
  const pity = getScore(player, "ec_pity");
  const pref = getPrefixModeInfo(player, kills);
  const killFx = getSelectedKillEffectInfo(player, kills);
  const auraFx = getSelectedAuraEffectInfo(player, kills);
  const eqId = getEquippedPassiveId(player);
  const eqLv = eqId ? getPassiveLevel(player, eqId) : 0;
  const unlockedExtras = UNLOCKABLE_ELEMENTS.filter((id) => isElementUnlocked(player, id)).length;
  const eqLoc = eqId && PASSIVE_BY_ID[eqId] ? localizePassive(PASSIVE_BY_ID[eqId], lang) : null;

  const body =
    tr(lang, "coins", { v: coins }) + "  §7|  " + tr(lang, "pityShort", { v: GACHA_PITY_MAX - pity }) + "\\n" +
    tr(lang, "prefixRow", { label: getLocalizedPrefixLabel(pref, lang), kills }) + "\\n" +
    tr(lang, "equippedPassive", { v: eqLoc ? "§a" + eqLoc.name + " Lv" + eqLv + "/" + MAX_PASSIVE_LEVEL : tr(lang, "unequipped") }) + "\\n" +
    tr(lang, "unlockedCount", { a: unlockedExtras, b: UNLOCKABLE_ELEMENTS.length }) + "\\n" +
    tr(lang, "killFxRow", { v: getLocalizedKillFxLabel(killFx, lang) }) + "  §7|  " + tr(lang, "auraRow", { v: getLocalizedAuraFxLabel(auraFx, lang) }) + "\\n" +
    tr(lang, "langRow", { v: getLangLabel(lang) });

  const form = new ActionFormData()
    .title(tr(lang, "mainTitle"))
    .body(body)
    .button(tr(lang, "btnPull1"))
    .button(tr(lang, "btnPull10"))
    .button(tr(lang, "btnReturnLobby"))
    .button(tr(lang, "btnSkillSelect"))
    .button(tr(lang, "btnSkillInfo"))
    .button(tr(lang, "btnPassive"))
    .button(tr(lang, "btnCosmetic"))
    .button(tr(lang, "btnLanguage"))
    .button(tr(lang, "btnClose"));

  showFormSafe(player, form, (sel) => {
    if (sel === 0) {
      openGachaResultMenu(player, runGachaPull(player, 1));
    } else if (sel === 1) {
      openGachaResultMenu(player, runGachaPull(player, 10));
    } else if (sel === 2) {
      startReturnToLobby(player);
    } else if (sel === 3) {
      openSkillSelectMenu(player);
    } else if (sel === 4) {
      openElementMenu(player, "all");
    } else if (sel === 5) {
      openPassiveMenu(player);
    } else if (sel === 6) {
      openCosmeticMenu(player);
    } else if (sel === 7) {
      openLanguageMenu(player);
    }
  });
}

// ▼ 一部ウルト発動時の演出（3人称カメラ切り替えのみ・浮遊なし）
//   thirdPerson: true ならウルト中だけ自動で3人称視点になり、終了時に自動で元へ戻ります
const ULT_CINEMATIC = {
  fire:      { thirdPerson: true,  levitateSec: 0, levitateAmp: 0, safeFallSec: 0 },
  water:     { thirdPerson: false, levitateSec: 0, levitateAmp: 0, safeFallSec: 0 },
  earth:     { thirdPerson: true,  levitateSec: 0, levitateAmp: 0, safeFallSec: 0 },
  air:       { thirdPerson: true,  levitateSec: 0, levitateAmp: 0, safeFallSec: 0 },
  lightning: { thirdPerson: true,  levitateSec: 0, levitateAmp: 0, safeFallSec: 0 },
  metal:      { thirdPerson: true,  levitateSec: 0, levitateAmp: 0, safeFallSec: 0 },
  blood:      { thirdPerson: true,  levitateSec: 0, levitateAmp: 0, safeFallSec: 0 },
  smoke:      { thirdPerson: true,  levitateSec: 1.5, levitateAmp: 1, safeFallSec: 4.5 },
  sonic:      { thirdPerson: true,  levitateSec: 0, levitateAmp: 0, safeFallSec: 0 },
  mirror:     { thirdPerson: true,  levitateSec: 0, levitateAmp: 0, safeFallSec: 0 },
  combustion: { thirdPerson: true,  levitateSec: 0, levitateAmp: 0, safeFallSec: 0 },
  avatar:     { thirdPerson: true,  levitateSec: 2.2, levitateAmp: 1, safeFallSec: 6.0 },
  spirit:     { thirdPerson: true,  levitateSec: 2.0, levitateAmp: 1, safeFallSec: 5.5 },
  cosmic:     { thirdPerson: true,  levitateSec: 2.4, levitateAmp: 1, safeFallSec: 6.5 },
};

// ▼ 属性ごとの既存マイクラ効果音テーブル（お好みでサウンドID・音程を変更できます）
const ELEMENT_SOUNDS = {
  fire: {
    charge: [["mob.blaze.breathe", 0.9, 0.75], ["fire.ignite", 0.8, 0.9]],
    skillCast: [["mob.blaze.shoot", 0.9, 1.25]],
    ultRelease: [["mob.enderdragon.growl", 0.85, 1.1], ["mob.ghast.fireball", 0.9, 0.9]],
    hit: [["fire.fire", 0.7, 1.25]],
    swing: [["mob.blaze.shoot", 0.5, 1.45]],
  },
  water: {
    charge: [["liquid.water", 0.9, 0.8], ["random.swim", 0.75, 0.75]],
    skillCast: [["random.splash", 0.95, 0.95]],
    ultRelease: [["mob.elderguardian.curse", 0.75, 1.15], ["random.splash", 1.0, 0.65]],
    hit: [["random.swim", 0.75, 1.2]],
    swing: [["random.splash", 0.55, 1.35]],
  },
  earth: {
    charge: [["dig.stone", 0.9, 0.6], ["mob.irongolem.walk", 0.85, 0.7]],
    skillCast: [["mob.irongolem.hit", 0.9, 0.75]],
    ultRelease: [["mob.ravager.roar", 0.85, 0.8], ["dig.stone", 1.0, 0.55]],
    hit: [["dig.stone", 0.85, 0.8]],
    swing: [["mob.irongolem.throw", 0.6, 0.85]],
  },
  air: {
    charge: [["mob.phantom.flap", 0.9, 1.25], ["random.bow", 0.55, 0.8]],
    skillCast: [["random.bow", 0.9, 1.5]],
    ultRelease: [["mob.enderdragon.flap", 0.95, 1.1], ["random.bow", 0.8, 0.75]],
    hit: [["mob.phantom.swoop", 0.75, 1.4]],
    swing: [["random.bow", 0.55, 1.65]],
  },
  lightning: {
    charge: [["block.beacon.power", 0.8, 1.45], ["random.orb", 0.7, 0.8]],
    skillCast: [["ambient.weather.thunder", 0.75, 1.7]],
    ultRelease: [["ambient.weather.thunder", 1.0, 0.9], ["random.explode", 0.65, 1.45]],
    hit: [["random.orb", 0.7, 1.9]],
    swing: [["random.fizz", 0.5, 1.8]],
  },
  magma: {
    charge: [["liquid.lavapop", 0.95, 0.7], ["mob.ghast.charge", 0.75, 0.75]],
    skillCast: [["mob.ghast.fireball", 0.9, 0.85]],
    ultRelease: [["random.explode", 1.0, 0.65], ["mob.blaze.shoot", 0.9, 0.6]],
    hit: [["random.fizz", 0.8, 0.75]],
    swing: [["mob.blaze.shoot", 0.55, 0.85]],
  },
  metal: {
    charge: [["random.anvil_use", 0.8, 0.75]],
    skillCast: [["random.anvil_use", 0.9, 1.3]],
    ultRelease: [["random.anvil_land", 0.95, 0.65], ["random.orb", 0.65, 0.6]],
    hit: [["random.anvil_land", 0.7, 1.55]],
    swing: [["random.anvil_use", 0.45, 1.6]],
  },
  blood: {
    charge: [["mob.wither.spawn", 0.55, 1.45]],
    skillCast: [["mob.evocation_illager.cast_spell", 0.9, 0.85]],
    ultRelease: [["mob.wither.shoot", 0.9, 0.75], ["mob.enderdragon.growl", 0.6, 0.65]],
    hit: [["random.drink", 0.75, 1.3]],
    swing: [["mob.phantom.bite", 0.55, 1.25]],
  },
  sand: {
    charge: [["dig.sand", 0.95, 0.75], ["mob.husk.ambient", 0.75, 0.9]],
    skillCast: [["dig.sand", 1.0, 1.2]],
    ultRelease: [["mob.phantom.swoop", 0.9, 0.7], ["dig.sand", 1.0, 0.65]],
    hit: [["dig.sand", 0.8, 1.0]],
    swing: [["dig.sand", 0.6, 1.4]],
  },
  plant: {
    charge: [["dig.grass", 0.95, 0.75], ["random.levelup", 0.5, 0.7]],
    skillCast: [["dig.grass", 1.0, 1.1]],
    ultRelease: [["mob.evocation_illager.prepare_summon", 0.9, 1.0], ["random.levelup", 0.65, 0.8]],
    hit: [["dig.grass", 0.8, 0.9]],
    swing: [["dig.grass", 0.6, 1.35]],
  },
  mist: {
    charge: [["mob.phantom.flap", 0.85, 0.7], ["random.fizz", 0.5, 0.6]],
    skillCast: [["mob.endermen.portal", 0.9, 1.25]],
    ultRelease: [["mob.wither.spawn", 0.65, 0.75], ["mob.phantom.swoop", 0.9, 0.65]],
    hit: [["mob.phantom.bite", 0.7, 0.85]],
    swing: [["mob.phantom.flap", 0.55, 1.3]],
  },
  mirror: {
    charge: [["block.beacon.power", 0.85, 1.55], ["random.glass", 0.6, 1.4]],
    skillCast: [["random.anvil_use", 0.75, 1.65]],
    ultRelease: [["block.beacon.activate", 1.0, 1.2], ["ambient.weather.thunder", 0.8, 1.35]],
    hit: [["random.glass", 0.8, 1.5]],
    swing: [["random.glass", 0.55, 1.85]],
  },
  sonic: {
    charge: [["note.bass", 0.9, 0.75], ["note.chime", 0.7, 1.2]],
    skillCast: [["note.chime", 1.0, 1.5]],
    ultRelease: [["mob.ravager.roar", 0.9, 0.95], ["note.bass", 1.0, 0.6]],
    hit: [["note.pling", 0.8, 1.4]],
    swing: [["note.chime", 0.55, 1.65]],
  },
  comet: {
    charge: [["mob.endermen.portal", 0.8, 0.65], ["block.beacon.power", 0.75, 0.75]],
    skillCast: [["mob.endermen.portal", 1.0, 1.5]],
    ultRelease: [["mob.wither.spawn", 0.85, 0.55], ["block.beacon.activate", 0.9, 0.6]],
    hit: [["mob.endermen.hit", 0.75, 0.8]],
    swing: [["mob.endermen.portal", 0.5, 1.7]],
  },
  smoke: {
    charge: [["mob.blaze.breathe", 0.9, 0.95], ["mob.enderdragon.flap", 0.85, 1.1]],
    skillCast: [["random.fizz", 0.95, 1.1]],
    ultRelease: [["mob.enderdragon.growl", 0.95, 1.15], ["mob.enderdragon.flap", 1.0, 1.25]],
    hit: [["fire.ignite", 0.85, 1.2]],
    swing: [["mob.blaze.shoot", 0.6, 1.35]],
  },
  combustion: {
    charge: [["mob.blaze.breathe", 0.95, 0.65], ["random.fuse", 0.9, 0.85]],
    skillCast: [["mob.ghast.fireball", 0.9, 1.25]],
    ultRelease: [["random.explode", 1.0, 0.7], ["ambient.weather.thunder", 0.85, 0.95]],
    hit: [["random.explode", 0.75, 1.3]],
    swing: [["mob.blaze.shoot", 0.65, 0.9]],
  },
  avatar: {
    charge: [["block.beacon.power", 0.95, 1.1], ["mob.enderdragon.flap", 0.85, 0.95]],
    skillCast: [["note.chime", 0.9, 1.35], ["mob.blaze.shoot", 0.65, 1.25]],
    ultRelease: [["block.beacon.activate", 1.0, 1.0], ["ambient.weather.thunder", 0.9, 1.15]],
    hit: [["random.orb", 0.85, 1.35]],
    swing: [["mob.phantom.flap", 0.6, 1.5]],
  },
  spirit: {
    charge: [["block.beacon.power", 0.9, 1.35], ["note.chime", 0.85, 1.1]],
    skillCast: [["note.chime", 0.95, 1.55], ["random.orb", 0.7, 1.25]],
    ultRelease: [["block.beacon.activate", 1.0, 1.25], ["mob.endermen.portal", 0.85, 0.85]],
    hit: [["note.pling", 0.8, 1.65]],
    swing: [["note.chime", 0.55, 1.75]],
  },
  cosmic: {
    charge: [["block.beacon.power", 1.0, 0.85], ["mob.wither.spawn", 0.6, 0.75]],
    skillCast: [["ambient.weather.thunder", 0.8, 1.45], ["note.chime", 0.9, 1.6]],
    ultRelease: [["block.beacon.activate", 1.0, 0.85], ["random.explode", 0.95, 0.75], ["ambient.weather.thunder", 0.95, 1.0]],
    hit: [["random.orb", 0.9, 1.75]],
    swing: [["block.beacon.power", 0.55, 1.5]],
  },
};

/**
 * プレイヤーが現在持つ役職タグを返します。
 * 新しい役職タグが追加されて複数ある場合は、それ以外の古い役職タグを自動で削除します！
 */
function resolvePlayerRoleTag(player, prevTag, tagSet = null) {
  const activeTags = [];
  if (tagSet) {
    for (const tag of tagSet) {
      if (ROLE_TAG_SET.has(tag)) activeTags.push(tag);
    }
  } else {
    for (const tag of ROLE_TAG_LIST) {
      if (player.hasTag(tag)) activeTags.push(tag);
    }
  }
  if (activeTags.length === 0) return null;
  let chosen = activeTags[0];
  if (activeTags.length > 1) {
    // 直前と異なる「新しく付けられた役職タグ」を優先して残す
    chosen = activeTags.find((t) => t !== prevTag) ?? activeTags[activeTags.length - 1];
    for (const tag of activeTags) {
      if (tag === chosen) continue;
      try {
        player.removeTag(tag);
      } catch {
        // 無視
      }
    }
  }
  // キル数解放またはガチャ未解放の追加属性だった場合は案内してタグを外す
  if (!isElementUnlocked(player, chosen)) {
    const reqKills = KILL_UNLOCK_REQUIREMENTS[chosen];
    if (reqKills !== undefined) {
      const curKills = getScore(player, "ec_kills");
      try {
        player.removeTag(chosen);
        player.playSound("note.bass", { volume: 0.6, pitch: 0.7 });
        player.sendMessage(
          "§c🔒 【" +
            ROLE_CONFIG[chosen].label +
            "・" +
            ROLE_CONFIG[chosen].nameJa +
            "】は累計 " +
            reqKills +
            " キルで解放されます！ §7(現在 " +
            curKills +
            "/" +
            reqKills +
            " キル)"
        );
      } catch {
        // 無視
      }
      setHeldActionBar(
        player,
        "§c🔒 " + ROLE_CONFIG[chosen].label + "は" + reqKills + "キル解放！ (" + curKills + "/" + reqKills + ")",
        2200,
        3
      );
      return prevTag && isElementUnlocked(player, prevTag) ? prevTag : null;
    }
    try {
      player.removeTag(chosen);
      player.playSound("note.bass", { volume: 0.6, pitch: 0.75 });
      player.sendMessage(
        "§c🔒 【" +
          ROLE_CONFIG[chosen].label +
          "・" +
          ROLE_CONFIG[chosen].nameJa +
          "】はガチャで解放されます！ §7(/function gacha で300コイン / 全解放: /function unlock_all)"
      );
    } catch {
      // 無視
    }
    setHeldActionBar(
      player,
      "§c🔒 " + ROLE_CONFIG[chosen].label + "はガチャ未解放！",
      2200,
      3
    );
    return prevTag && isElementUnlocked(player, prevTag) ? prevTag : null;
  }
  return chosen;
}

/**
 * プレイヤーのすべての役職タグを削除し、役職装備とHPブーストも解除します
 */
function clearAllRoleTags(player) {
  if (!player || !player.isValid()) return;
  for (const tag of ROLE_TAG_LIST) {
    try {
      if (player.hasTag(tag)) {
        player.removeTag(tag);
      }
    } catch {
      // 無視
    }
  }
  activeRoleMap.delete(player.id);
  try {
    stripOtherRoleItems(player, new Set());
  } catch {
    // 無視
  }
  try {
    player.removeEffect("health_boost");
  } catch {
    // 無視
  }
}

/**
 * 役職アイテム（武器・スキル・奥義）をインベントリにロックし、効果・説明（Lore）を付与します
 */
function lockRoleItem(stack) {
  try {
    if (ItemLockMode && ItemLockMode.inventory !== undefined) {
      stack.lockMode = ItemLockMode.inventory;
    }
  } catch {
    // 非対応環境ではスキップ
  }
  try {
    if (typeof stack.keepOnDeath === "boolean") {
      stack.keepOnDeath = true;
    }
  } catch {
    // 非対応環境ではスキップ
  }
}

function applyRoleItemLore(stack, itemId, lang = "ja") {
  const dict = ITEM_LORE_MAP_I18N[lang] || ITEM_LORE_MAP_I18N.ja;
  const lore = dict[itemId] || ITEM_LORE_MAP_I18N.ja[itemId];
  if (!lore || lore.length === 0) return false;
  try {
    const cur = typeof stack.getLore === "function" ? stack.getLore() : [];
    const same =
      Array.isArray(cur) &&
      cur.length === lore.length &&
      lore.every((line, idx) => cur[idx] === line);
    if (!same && typeof stack.setLore === "function") {
      stack.setLore(lore);
      return true;
    }
  } catch {
    // 非対応環境ではスキップ
  }
  return false;
}

function refreshPlayerItemLores(player, langOverride = null) {
  if (!player || !player.isValid()) return;
  const lang = langOverride || getPlayerLang(player);
  const invComp = player.getComponent("minecraft:inventory");
  if (!invComp || !invComp.container) return;
  const container = invComp.container;
  for (let i = 0; i < container.size; i++) {
    const slot = container.getItem(i);
    if (!slot) continue;
    if (ALL_ROLE_ITEM_IDS.has(slot.typeId) || slot.typeId === GACHA_SCROLL_ID) {
      if (applyRoleItemLore(slot, slot.typeId, lang)) {
        try {
          container.setItem(i, slot);
        } catch {
          // 無視
        }
      }
    }
  }
}

/**
 * カーソル上（インベントリ内で掴んでいる／ホールド中）やオフハンドのアイテムを安全に取得します
 * （container.getItem() に映らないため、未チェックだと無限複製される原因になります）
 */
function getPlayerCursorItem(player) {
  try {
    const cursorComp = player.getComponent("minecraft:cursor_inventory");
    if (cursorComp && cursorComp.item) return cursorComp.item;
  } catch {
    // 非対応環境ではスキップ
  }
  return null;
}

function getPlayerOffhandItem(player) {
  try {
    const eqComp = player.getComponent("minecraft:equippable");
    if (eqComp && typeof eqComp.getEquipment === "function") {
      return eqComp.getEquipment("Offhand") || null;
    }
  } catch {
    // 非対応環境ではスキップ
  }
  return null;
}

function enforceSingleLockedStack(slot, itemId, lang) {
  let changed = false;
  try {
    if (ItemLockMode && ItemLockMode.inventory !== undefined && slot.lockMode !== ItemLockMode.inventory) {
      slot.lockMode = ItemLockMode.inventory;
      changed = true;
    }
  } catch {
    // 無視
  }
  try {
    if (typeof slot.keepOnDeath === "boolean" && !slot.keepOnDeath) {
      slot.keepOnDeath = true;
      changed = true;
    }
  } catch {
    // 無視
  }
  try {
    if (typeof slot.amount === "number" && slot.amount > 1) {
      slot.amount = 1;
      changed = true;
    }
  } catch {
    // 無視
  }
  if (applyRoleItemLore(slot, itemId, lang)) {
    changed = true;
  }
  return changed;
}

/**
 * インベントリ内に指定アイテムがあるか確認し、なければ効果説明＆ロック付きで自動配布します。
 * カーソル保持中・オフハンド所持中も「所持済み」とみなし、余剰コピーがあれば自動で1個に整理します！
 */
function ensurePlayerItem(player, itemId) {
  const invComp = player.getComponent("minecraft:inventory");
  if (!invComp || !invComp.container) return;
  const container = invComp.container;
  const lang = getPlayerLang(player);
  let found = false;

  const cursorItem = getPlayerCursorItem(player);
  if (cursorItem && cursorItem.typeId === itemId) {
    found = true;
  }

  const offhandItem = getPlayerOffhandItem(player);
  if (offhandItem && offhandItem.typeId === itemId) {
    if (found) {
      try {
        const eqComp = player.getComponent("minecraft:equippable");
        if (eqComp) eqComp.setEquipment("Offhand", undefined);
      } catch {
        // 無視
      }
    } else {
      found = true;
      if (enforceSingleLockedStack(offhandItem, itemId, lang)) {
        try {
          const eqComp = player.getComponent("minecraft:equippable");
          if (eqComp) eqComp.setEquipment("Offhand", offhandItem);
        } catch {
          // 無視
        }
      }
    }
  }

  for (let i = 0; i < container.size; i++) {
    const slot = container.getItem(i);
    if (!slot || slot.typeId !== itemId) continue;
    if (found) {
      // 重複していたら余剰コピーを即削除
      try {
        container.setItem(i, undefined);
      } catch {
        // 無視
      }
      continue;
    }
    found = true;
    if (enforceSingleLockedStack(slot, itemId, lang)) {
      try {
        container.setItem(i, slot);
      } catch {
        // 無視
      }
    }
  }

  if (found) return;

  try {
    const stack = new ItemStack(itemId, 1);
    lockRoleItem(stack);
    applyRoleItemLore(stack, itemId, lang);
    container.addItem(stack);
  } catch {
    // 満杯なら足元へドロップさせずスキップ
  }
}

/**
 * 現在の役職以外の専用武器・巻物をインベントリ（カーソル・オフハンド含む）から整理します
 */
function stripOtherRoleItems(player, allowedIds) {
  const invComp = player.getComponent("minecraft:inventory");
  if (invComp && invComp.container) {
    const container = invComp.container;
    for (let i = 0; i < container.size; i++) {
      const slot = container.getItem(i);
      if (slot && ALL_ROLE_ITEM_IDS.has(slot.typeId) && !allowedIds.has(slot.typeId)) {
        try {
          container.setItem(i, undefined);
        } catch {
          // 無視
        }
      }
    }
  }
  const cursorItem = getPlayerCursorItem(player);
  if (cursorItem && ALL_ROLE_ITEM_IDS.has(cursorItem.typeId) && !allowedIds.has(cursorItem.typeId)) {
    try {
      const cursorComp = player.getComponent("minecraft:cursor_inventory");
      if (cursorComp && typeof cursorComp.clear === "function") cursorComp.clear();
    } catch {
      // 無視
    }
  }
  const offhandItem = getPlayerOffhandItem(player);
  if (offhandItem && ALL_ROLE_ITEM_IDS.has(offhandItem.typeId) && !allowedIds.has(offhandItem.typeId)) {
    try {
      const eqComp = player.getComponent("minecraft:equippable");
      if (eqComp) eqComp.setEquipment("Offhand", undefined);
    } catch {
      // 無視
    }
  }
}

/**
 * 1回のインベントリ走査で「他役職アイテム回収・重複除去・ロック＆説明文維持・欠品補充」をまとめて実行
 * （カーソル保持中・オフハンド所持中もカウントして複製を完全防止）
 */
function syncRoleInventory(player, role, allowedIds) {
  const invComp = player.getComponent("minecraft:inventory");
  if (!invComp || !invComp.container) return;
  const container = invComp.container;
  const lang = getPlayerLang(player);
  const foundIds = new Set();

  const cursorItem = getPlayerCursorItem(player);
  if (cursorItem && ALL_ROLE_ITEM_IDS.has(cursorItem.typeId)) {
    if (!allowedIds.has(cursorItem.typeId)) {
      try {
        const cursorComp = player.getComponent("minecraft:cursor_inventory");
        if (cursorComp && typeof cursorComp.clear === "function") cursorComp.clear();
      } catch {
        // 無視
      }
    } else {
      foundIds.add(cursorItem.typeId);
    }
  }

  const offhandItem = getPlayerOffhandItem(player);
  if (offhandItem && ALL_ROLE_ITEM_IDS.has(offhandItem.typeId)) {
    const oType = offhandItem.typeId;
    if (!allowedIds.has(oType) || foundIds.has(oType)) {
      try {
        const eqComp = player.getComponent("minecraft:equippable");
        if (eqComp) eqComp.setEquipment("Offhand", undefined);
      } catch {
        // 無視
      }
    } else {
      foundIds.add(oType);
      if (enforceSingleLockedStack(offhandItem, oType, lang)) {
        try {
          const eqComp = player.getComponent("minecraft:equippable");
          if (eqComp) eqComp.setEquipment("Offhand", offhandItem);
        } catch {
          // 無視
        }
      }
    }
  }

  for (let i = 0; i < container.size; i++) {
    const slot = container.getItem(i);
    if (!slot) continue;
    const typeId = slot.typeId;
    if (!ALL_ROLE_ITEM_IDS.has(typeId)) continue;
    if (!allowedIds.has(typeId)) {
      try {
        container.setItem(i, undefined);
      } catch {
        // 無視
      }
      continue;
    }
    if (foundIds.has(typeId)) {
      // 余剰コピーがあれば即削除
      try {
        container.setItem(i, undefined);
      } catch {
        // 無視
      }
      continue;
    }
    foundIds.add(typeId);
    if (enforceSingleLockedStack(slot, typeId, lang)) {
      try {
        container.setItem(i, slot);
      } catch {
        // 無視
      }
    }
  }
  for (const reqId of [role.weaponId, role.skillId, role.ultId]) {
    if (foundIds.has(reqId)) continue;
    try {
      const stack = new ItemStack(reqId, 1);
      lockRoleItem(stack);
      applyRoleItemLore(stack, reqId, lang);
      container.addItem(stack);
    } catch {
      // 満杯なら足元へドロップさせずスキップ
    }
  }
}

/**
 * 攻撃を受けた・攻撃したときにスニーク回復を即中断し、開始タイマーを最初からリセットします
 */
function interruptSneakHeal(player) {
  if (!player || player.typeId !== "minecraft:player") return;
  sneakHoldStepsMap.delete(player.id);
}

/**
 * 自分自身の画面揺れと鈍足（技の反動・硬直）を適用します
 */
function applySelfCastFeedback(player, cfg, isReleasePhase) {
  // カメラ揺れ（ウルトは待機開始時と発射時の両方で軽く揺らして迫力アップ）
  if (cfg.selfShakeIntensity > 0 && cfg.selfShakeDurationSec > 0) {
    const intensity = isReleasePhase
      ? cfg.selfShakeIntensity
      : Math.max(0.12, cfg.selfShakeIntensity * 0.45);
    const dur = isReleasePhase
      ? cfg.selfShakeDurationSec
      : Math.max(0.2, Math.min(0.45, cfg.selfShakeDurationSec));
    try {
      player
        .runCommandAsync(
          "camerashake add @s " + intensity.toFixed(2) + " " + dur.toFixed(2) + " positional"
        )
        .catch(() => {});
    } catch {
      // camerashake未許可環境でも処理を止めない
    }
  }

  // 自分への鈍足効果（技の溜め・反動を体感しやすくする）
  if (!isReleasePhase && cfg.selfSlowDurationSec > 0) {
    try {
      player.addEffect("slowness", Math.max(1, Math.round(cfg.selfSlowDurationSec * 20)), {
        amplifier: Math.max(0, cfg.selfSlowAmplifier),
        showParticles: false,
      });
    } catch {
      // エフェクト失敗時は無視
    }
  }
}

/**
 * 優先度付きでアクションバー通知を保持します（キル通知や奥義警告を低い通知で上書きしない）
 */
function setHeldActionBar(player, text, durationMs, priority = 1) {
  if (!player || !player.isValid()) return;
  const now = Date.now();
  const cur = actionBarHoldMap.get(player.id);
  if (cur && now < cur.until && (cur.priority ?? 1) > priority) {
    return;
  }
  actionBarHoldMap.set(player.id, { text, until: now + durationMs, priority });
  try {
    player.onScreenDisplay.setActionBar(text);
  } catch {
    // 無視
  }
}

/**
 * 連続命中（コンボ）を記録し、音程が上がるヒット確認音＆火花パーティクルで爽快感を演出します
 * ※プレイヤー以外のエンティティ（モブ・防具立て等）ではコンボやコインは発生しません
 */
function registerComboHit(attacker, target, isCrit = false, allowCoins = true) {
  if (!attacker || attacker.typeId !== "minecraft:player" || !attacker.isValid()) return 0;
  if (!target || target.typeId !== "minecraft:player" || !target.isValid() || target.id === attacker.id) return 0;

  const now = Date.now();
  const prev = comboMap.get(attacker.id);
  const count = prev && now - prev.lastAt <= COMBO_WINDOW_MS ? prev.count + 1 : 1;
  comboMap.set(attacker.id, { count, lastAt: now });

  // ヒット確認音（コンボが増えるほど音が少しずつ高くなり気持ちいい！）
  const pitch = Math.min(2.0, 1.0 + Math.min(count - 1, 9) * 0.1);
  try {
    attacker.playSound("random.orb", { volume: isCrit ? 0.55 : 0.35, pitch });
  } catch {
    playSoundSafe(attacker.dimension, "random.orb", attacker.location, 0.35, pitch);
  }

  // 2コンボ以上または会心時に火花パーティクルを表示
  if (count >= 2 || isCrit) {
    try {
      target.dimension.spawnParticle("minecraft:critical_hit_emitter", {
        x: target.location.x,
        y: target.location.y + 1.1,
        z: target.location.z,
      });
    } catch {
      // 無視
    }
  }

  // 5コンボごとに短い加速ボーナス（＋左クリック以外のみコイン）＋奥義CT短縮パッシブ！
  if (count >= 5 && count % 5 === 0) {
    const rushBonus = getEquippedPassiveLevel(attacker, "combo_edge") * 0.4;
    applyEffectSafe(attacker, "speed", 1.2 + rushBonus, 0);
    if (allowCoins) {
      grantCoins(attacker, 20, count + "コンボボーナス");
    }
    const ucLv = getEquippedPassiveLevel(attacker, "ult_charger");
    if (ucLv > 0) {
      const aRoleTag = activeRoleMap.get(attacker.id);
      if (aRoleTag && ROLE_CONFIG[aRoleTag]) {
        const uKey = attacker.id + ":" + ROLE_CONFIG[aRoleTag].ultId;
        const uReady = cooldownMap.get(uKey) ?? 0;
        const reduceMs = (ucLv === 1 ? 1.5 : ucLv === 2 ? 2.5 : ucLv === 3 ? 3.5 : 4.5) * 1000;
        if (uReady > Date.now()) {
          cooldownMap.set(uKey, Math.max(Date.now(), uReady - reduceMs));
        }
      }
    }
    setHeldActionBar(
      attacker,
      allowCoins
        ? "§e§l⚡ " + count + " HIT RUSH! §a加速＋コインGET"
        : "§e§l⚡ " + count + " HIT RUSH! §a加速ボーナス",
      1400,
      2
    );
  } else if (isCrit) {
    setHeldActionBar(
      attacker,
      "§e§lCRIT! §6" + (count >= 2 ? count + " HIT" : "会心の一撃！"),
      1100,
      2
    );
  } else if (count >= 2) {
    setHeldActionBar(attacker, "§6§l" + count + " HIT! §eコンボ継続中", 1000, 2);
  }
  return count;
}

/**
 * 奥義の構え開始を周囲のプレイヤーへ音と警告バーで知らせ、駆け引きを盛り上げます
 */
function broadcastUltAlert(caster, cfg) {
  if (!caster || !caster.isValid()) return;
  const cLoc = caster.location;
  for (const other of world.getAllPlayers()) {
    if (!other.isValid() || other.id === caster.id) continue;
    if (other.dimension.id !== caster.dimension.id) continue;
    const dx = other.location.x - cLoc.x;
    const dy = other.location.y - cLoc.y;
    const dz = other.location.z - cLoc.z;
    if (dx * dx + dy * dy + dz * dz > 18 * 18) continue;
    const isCustomCue =
      cfg.element === "mist" ||
      cfg.element === "mirror" ||
      cfg.element === "sonic" ||
      cfg.element === "comet" ||
      cfg.element === "smoke" ||
      cfg.element === "combustion" ||
      cfg.element === "avatar" ||
      cfg.element === "spirit" ||
      cfg.element === "cosmic";
    if (isCustomCue) {
      // 属性ごとに聞き分けられる予兆音＋奥義構えの報告を表示する
      if (cfg.element === "mist") {
        playTargetCue(other, "mob.phantom.flap", 0.95, 0.7);
        playTargetCue(other, "mob.endermen.portal", 0.65, 0.75);
      } else if (cfg.element === "mirror") {
        playTargetCue(other, "block.beacon.power", 0.9, 1.55);
        playTargetCue(other, "random.glass", 0.75, 1.35);
      } else if (cfg.element === "sonic") {
        playTargetCue(other, "note.bass", 0.95, 0.7);
        playTargetCue(other, "note.chime", 0.85, 1.25);
      } else if (cfg.element === "comet") {
        playTargetCue(other, "mob.endermen.portal", 0.9, 0.6);
        playTargetCue(other, "block.beacon.deactivate", 0.85, 0.65);
      } else if (cfg.element === "smoke") {
        playTargetCue(other, "mob.enderdragon.flap", 0.95, 1.15);
        playTargetCue(other, "mob.blaze.breathe", 0.85, 0.95);
      } else if (cfg.element === "combustion") {
        playTargetCue(other, "random.fuse", 1.0, 0.8);
        playTargetCue(other, "mob.blaze.breathe", 0.95, 0.65);
      } else if (cfg.element === "avatar") {
        playTargetCue(other, "block.beacon.power", 1.0, 1.05);
        playTargetCue(other, "ambient.weather.thunder", 0.75, 1.35);
      } else if (cfg.element === "spirit") {
        playTargetCue(other, "block.beacon.power", 0.95, 1.35);
        playTargetCue(other, "note.chime", 0.9, 1.2);
      } else if (cfg.element === "cosmic") {
        playTargetCue(other, "block.beacon.activate", 1.0, 0.85);
        playTargetCue(other, "ambient.weather.thunder", 0.85, 0.95);
      }
    } else {
      try {
        other.playSound("note.pling", { volume: 0.55, pitch: 0.65 });
      } catch {
        // 無視
      }
    }
    setHeldActionBar(
      other,
      "§6§l⚠ §f" + caster.name + " §eが【" + cfg.displayName + "】を構えた！",
      1500,
      3
    );
  }
}

/**
 * 奥義発動の瞬間に足元へ8方向の軽量リングパーティクルを放ちます
 */
let particleBudgetTick = -1;
let particleBudgetUsed = 0;
const MAX_PARTICLES_PER_TICK = 28;

function spawnParticleBudgeted(dim, particleId, loc) {
  const curTick = typeof system.currentTick === "number" ? system.currentTick : -1;
  if (curTick !== particleBudgetTick) {
    particleBudgetTick = curTick;
    particleBudgetUsed = 0;
  }
  if (particleBudgetUsed >= MAX_PARTICLES_PER_TICK) return false;
  try {
    dim.spawnParticle(particleId, loc);
    particleBudgetUsed++;
    return true;
  } catch {
    return false;
  }
}

function spawnUltReleaseRing(dim, origin, particleId) {
  const pid = particleId || "minecraft:critical_hit_emitter";
  for (let i = 0; i < 6; i++) {
    const ang = (i / 6) * Math.PI * 2;
    spawnParticleBudgeted(dim, pid, {
      x: origin.x + Math.cos(ang) * 2.1,
      y: origin.y + 0.65,
      z: origin.z + Math.sin(ang) * 2.1,
    });
  }
}

/**
 * 範囲や帰還地点を敵・味方双方へ直感的に見せる軽量円周パーティクル（負荷軽減上限付き）
 */
function spawnCircleParticles(dim, center, radius, count, particleId, yOffset = 0.35) {
  const pid = particleId || "minecraft:endrod";
  const n = Math.min(10, Math.max(4, Math.round(count * 0.7)));
  for (let i = 0; i < n; i++) {
    const ang = (i / n) * Math.PI * 2;
    if (
      !spawnParticleBudgeted(dim, pid, {
        x: center.x + Math.cos(ang) * radius,
        y: center.y + yOffset,
        z: center.z + Math.sin(ang) * radius,
      })
    ) {
      break;
    }
  }
}

/**
 * 2点間を結ぶ軽量ラインパーティクル（負荷軽減上限付き）
 */
function spawnLineParticles(dim, from, to, steps, particleId) {
  const pid = particleId || "minecraft:endrod";
  const s = Math.min(6, Math.max(2, Math.round(steps * 0.7)));
  for (let i = 0; i <= s; i++) {
    const t = i / s;
    if (
      !spawnParticleBudgeted(dim, pid, {
        x: from.x + (to.x - from.x) * t,
        y: from.y + (to.y - from.y) * t + 0.9,
        z: from.z + (to.z - from.z) * t,
      })
    ) {
      break;
    }
  }
}

/**
 * 照準を遮らない控えめなサブタイトル＋アクションバーで術者へ即通知
 */
function notifyPlayerStatus(player, subtitle, actionBarText, durationMs = 1500, priority = 3) {
  if (!player || player.typeId !== "minecraft:player" || !player.isValid()) return;
  if (actionBarText) {
    setHeldActionBar(player, actionBarText, durationMs, priority);
  }
  if (subtitle) {
    try {
      player.onScreenDisplay.setTitle("§r", {
        subtitle,
        fadeInDuration: 1,
        stayDuration: 20,
        fadeOutDuration: 6,
      });
    } catch {
      // 無視
    }
  }
}

/**
 * 相手プレイヤーの耳元へ技固有の効果音を直接鳴らし、文字なしで即座に気づかせる
 */
function playTargetCue(target, soundId, volume = 0.9, pitch = 1.0) {
  if (!target || target.typeId !== "minecraft:player" || !target.isValid()) return;
  try {
    target.playSound(soundId, { volume, pitch });
  } catch {
    // 無視
  }
}

/**
 * 遠距離弾が壁や地面へ着弾したかを安全に判定します
 */
function isSolidBlockAt(dim, loc) {
  try {
    const b = dim.getBlock({ x: Math.floor(loc.x), y: Math.floor(loc.y), z: Math.floor(loc.z) });
    if (!b) return false;
    return !b.isAir && !b.isLiquid;
  } catch {
    return false;
  }
}

/**
 * 飛行の移動判定用：草・花・雪層・カーペットなど通り抜け可能な非固体ブロックを壁扱いしない
 */
function isSolidBlockForFlight(dim, loc) {
  try {
    const b = dim.getBlock({ x: Math.floor(loc.x), y: Math.floor(loc.y), z: Math.floor(loc.z) });
    if (!b || b.isAir || b.isLiquid) return false;
    if (typeof b.isSolid === "boolean" && !b.isSolid) return false;
    const id = b.typeId || "";
    if (
      /short_grass|tall_grass|tallgrass|double_plant|fern|flower|dandelion|poppy|tulip|orchid|allium|bluets|cornflower|lily|rose|sunflower|lilac|peony|snow_layer|carpet|vine|torch|sapling|rail|pressure_plate|button|sign|banner|deadbush|sugar_cane|reeds|wheat|carrot|potato|beetroot|web|moss_carpet|petals|seagrass|kelp/.test(id)
    ) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * プレイヤーを視点方向へ確実に飛行移動させる（checkForBlocksによる引っかかり防止＋多段フォールバック）
 */
function movePlayerFlightStep(player, target) {
  if (!player || !player.isValid() || !target) return false;
  try {
    player.teleport(target, { checkForBlocks: false, keepVelocity: false });
    return true;
  } catch {}
  try {
    if (typeof player.tryTeleport === "function") {
      if (player.tryTeleport(target, { checkForBlocks: false, keepVelocity: false })) {
        return true;
      }
    }
  } catch {}
  try {
    player.teleport(target);
    return true;
  } catch {}
  try {
    player
      .runCommandAsync(
        "tp @s " + target.x.toFixed(2) + " " + target.y.toFixed(2) + " " + target.z.toFixed(2)
      )
      .catch(() => {});
    return true;
  } catch {}
  return false;
}

/**
 * 役職タグの残りクールタイムをわかりやすい文字列に整形します
 */
function formatCooldownLabel(playerId, itemId, label) {
  const readyAt = cooldownMap.get(playerId + ":" + itemId) ?? 0;
  const remainMs = readyAt - Date.now();
  if (remainMs <= 0) {
    return "§a" + label + ":OK";
  }
  return "§c" + label + ":" + (remainMs / 1000).toFixed(1) + "s";
}

// 切断時にプレイヤーごとのキャッシュを掃除してホストのメモリ増加を防ぐ
if (world.afterEvents.playerLeave) {
  world.afterEvents.playerLeave.subscribe((ev) => {
    const pid = ev && ev.playerId;
    if (!pid) return;
    activeRoleMap.delete(pid);
    sneakHoldStepsMap.delete(pid);
    comboMap.delete(pid);
    lastAttackerMap.delete(pid);
    pendingKillerHpNoticeMap.delete(pid);
    actionBarHoldMap.delete(pid);
    castingPlayers.delete(pid);
    swingingPlayers.delete(pid);
    cameraOverridePlayers.delete(pid);
    lastDealtDamageAtMap.delete(pid);
    customPrefixCache.delete(pid);
    playerLangCache.delete(pid);
    pendingClearRoleOnSpawn.delete(pid);
    pendingResetOnSpawn.delete(pid);
    mistHistoryMap.delete(pid);
    lobbyReturnMap.delete(pid);
    lobbyReturnKillIds.delete(pid);
    noFallUntilMap.delete(pid);
    noFallImpactShieldUntilMap.delete(pid);
    wasPvpLobbySet.delete(pid);
    warpBoxCooldownMap.delete(pid);
    pressurePlateLaunchCooldownMap.delete(pid);
    armorStandWarpCooldownMap.delete(pid);
  });
}

function recordMistHistory(player, nowMs) {
  if (!player || !player.isValid()) return;
  let hpVal = null;
  try {
    const hp = player.getComponent("minecraft:health");
    if (hp && typeof hp.currentValue === "number" && hp.currentValue > 0) {
      hpVal = hp.currentValue;
    }
  } catch {
    return;
  }
  if (hpVal === null) return;
  let rot = null;
  try {
    const r = player.getRotation ? player.getRotation() : null;
    if (r && Number.isFinite(r.x) && Number.isFinite(r.y)) {
      rot = { x: r.x, y: r.y };
    }
  } catch {}
  let facingLoc = null;
  if (!rot) {
    try {
      const f = player.getViewDirection ? player.getViewDirection() : null;
      if (f && Number.isFinite(f.x) && Number.isFinite(f.z)) {
        facingLoc = {
          x: player.location.x + f.x * 10,
          y: player.location.y + 1.62 + (f.y || 0) * 10,
          z: player.location.z + f.z * 10,
        };
      }
    } catch {}
  }
  const snap = {
    at: nowMs,
    dimId: player.dimension ? player.dimension.id : "minecraft:overworld",
    loc: { x: player.location.x, y: player.location.y, z: player.location.z },
    rot,
    facingLoc,
    hp: hpVal,
  };
  let list = mistHistoryMap.get(player.id);
  if (!list) {
    list = [];
    mistHistoryMap.set(player.id, list);
  }
  list.push(snap);
  const cutoff = nowMs - MIST_HISTORY_MAX_MS;
  while (list.length > 0 && list[0].at < cutoff) {
    list.shift();
  }
}

function getMistRewindSnapshot(player, nowMs) {
  const list = mistHistoryMap.get(player.id);
  if (!list || list.length === 0) return null;
  const targetAt = nowMs - MIST_REWIND_MS;
  let best = list[0];
  let bestDiff = Math.abs(best.at - targetAt);
  for (let i = 1; i < list.length; i++) {
    const diff = Math.abs(list[i].at - targetAt);
    if (diff < bestDiff) {
      bestDiff = diff;
      best = list[i];
    }
  }
  return best;
}

// ============================================================================
// ★ 定期処理：tag監視・装備自動配布・最大HP増加・クールタイムHUD表示
// ============================================================================
system.runInterval(() => {
  // 陽炎スキルの設置型炎機雷（7秒持続・警告リング・短時間起爆カウント・誘爆連鎖）
  if (activeEmberMines.length > 0) {
    const nowMine = Date.now();
    for (let i = activeEmberMines.length - 1; i >= 0; i--) {
      const m = activeEmberMines[i];
      if (nowMine >= m.expiresAt) {
        activeEmberMines.splice(i, 1);
        continue;
      }
      const isFused = m.fuseUntil && m.fuseUntil > 0;
      m.pulseTick = (m.pulseTick || 0) + 1;
      try {
        // 敵からも機雷の位置＆危険範囲が分かる軽量炎リング（1秒ごとに間引き）
        if (m.pulseTick % 4 === 0) {
          spawnCircleParticles(
            m.dim,
            m.loc,
            isFused ? 2.4 : 1.7,
            isFused ? 6 : 4,
            isFused ? "minecraft:endrod" : "minecraft:basic_flame_particle",
            0.12
          );
        }
      } catch {}
      try {
        if (!isFused) {
          if (m.pulseTick % 2 !== 0) continue;
          const near = m.dim.getEntities({ location: m.loc, maxDistance: 2.1, excludeFamilies: ["elemental_vfx", "inanimate"], excludeTypes: ["minecraft:item", "minecraft:xp_orb", "minecraft:arrow"] });
          let spottedTarget = null;
          for (const t of near) {
            if (!isValidCombatTarget(t, m.ownerId)) continue;
            spottedTarget = t;
            break;
          }
          if (spottedTarget) {
            // 0.25秒の短い起爆カウントで2連警報音を鳴らし、文字なしで反応を即知らせる
            m.fuseUntil = nowMine + 250;
            playSoundSafe(m.dim, "note.pling", m.loc, 1.0, 1.85);
            playTargetCue(spottedTarget, "note.pling", 1.0, 1.85);
            system.runTimeout(() => {
              if (spottedTarget.isValid()) {
                playTargetCue(spottedTarget, "note.pling", 1.0, 2.2);
              }
            }, 2);
          }
        } else if (nowMine >= m.fuseUntil) {
          playSoundSafe(m.dim, "random.explode", m.loc, 0.95, 1.15);
          spawnCircleParticles(m.dim, m.loc, 2.8, 10, "minecraft:basic_flame_particle", 0.35);
          spawnCircleParticles(m.dim, m.loc, 2.0, 8, "minecraft:critical_hit_emitter", 0.7);
          const blast = m.dim.getEntities({ location: m.loc, maxDistance: 3.3, excludeFamilies: ["elemental_vfx", "inanimate"], excludeTypes: ["minecraft:item", "minecraft:xp_orb", "minecraft:arrow"] });
          let hitCount = 0;
          for (const t of blast) {
            if (!isValidCombatTarget(t, m.ownerId)) continue;
            hitCount++;
            applyDamageSafe(t, m.damage, m.owner);
            applyBurnSafe(t, 3);
            applyImpulseSafe(t, t.location.x - m.loc.x, t.location.z - m.loc.z, m.kbH, m.kbV);
            playTargetCue(t, "random.explode", 0.9, 1.2);
            playTargetCue(t, "fire.ignite", 0.85, 1.1);
          }
          // 近くにある他の機雷も誘爆させて気持ちいい連鎖爆発に！
          for (let j = 0; j < activeEmberMines.length; j++) {
            if (j === i) continue;
            const other = activeEmberMines[j];
            if (other.ownerId !== m.ownerId || other.fuseUntil) continue;
            const dx = other.loc.x - m.loc.x;
            const dz = other.loc.z - m.loc.z;
            if (dx * dx + dz * dz <= 3.1 * 3.1) {
              other.fuseUntil = nowMine + 180;
              playSoundSafe(other.dim, "note.pling", other.loc, 0.9, 2.0);
            }
          }
          if (hitCount > 0 && m.owner && m.owner.isValid()) {
            try { m.owner.playSound("random.orb", { volume: 0.75, pitch: 1.4 }); } catch {}
            setHeldActionBar(m.owner, "§6§l★ 機雷起爆！ §e" + hitCount + "体 HIT！", 1400, 2);
          }
          activeEmberMines.splice(i, 1);
        }
      } catch {
        activeEmberMines.splice(i, 1);
      }
    }
  }
  const allPlayers = world.getAllPlayers();
  const isSlowSyncStep = globalAuraStep % 8 === 0; // 2.0秒ごと（インベントリ・称号・HPブースト維持・解放判定）
  const isAuraStep = globalAuraStep % 4 === 0; // 1.0秒ごと（自身パーティクル）
  const isHudStep = globalAuraStep % 2 === 0; // 0.5秒ごと（通常時アクションバー更新）
  const nowMsTick = Date.now();
  if (isSlowSyncStep) {
    updateAllKillRankingEntities();
    syncArmorStandFloatingLabels(allPlayers);
  }

  for (const player of allPlayers) {
    if (!player.isValid()) continue;

    // 1回のgetTags()で役職・解放・称号・オーラ判定をまとめて高速化
    const tagSet = getPlayerTagSet(player);
    let cachedKills = null;
    const getKillsOnce = () => {
      if (cachedKills === null) cachedKills = getScore(player, "ec_kills");
      return cachedKills;
    };

    // キル数達成の自動スキル解放（2秒ごと・既に全解放済みならタグ確認のみで超軽量）
    if (isSlowSyncStep) {
      syncKillUnlocks(player, true, tagSet, null);
      // 頭上・タブリストの称号（名前の左側）を差分がある場合だけ軽量同期（2秒ごと）
      applyPlayerNameTag(player, getKillsOnce(), tagSet);
      // 全員に捨てられない書物（gacha_scroll）を未所持なら自動配布＆ロック維持
      ensurePlayerItem(player, GACHA_SCROLL_ID);
    }
    // 自身につくパーティクル（ロビー中も表示 / OFF設定時は出さない / 1.0秒ごと1粒）
    if (isAuraStep) {
      const auraInfo = getSelectedAuraEffectInfo(player, getKillsOnce(), tagSet);
      if (auraInfo && auraInfo.preset && auraInfo.preset.particle) {
        try {
          player.dimension.spawnParticle(auraInfo.preset.particle, {
            x: player.location.x + (Math.random() - 0.5) * 0.7,
            y: player.location.y + 0.25,
            z: player.location.z + (Math.random() - 0.5) * 0.7,
          });
        } catch {
          // 無視
        }
      }
    }

    const prevTag = activeRoleMap.get(player.id) ?? null;
    const roleTag = resolvePlayerRoleTag(player, prevTag, tagSet);
    if (roleTag === "mist") {
      recordMistHistory(player, nowMsTick);
    } else if (mistHistoryMap.has(player.id)) {
      mistHistoryMap.delete(player.id);
    }

    // 0) スニーク長押し回復（スニークしていない時はhealthコンポーネント取得をスキップして軽量化）
    let healActionText = null;
    if (player.isSneaking) {
      try {
        const hp = player.getComponent("minecraft:health");
        if (hp && hp.currentValue > 0) {
          const steps = (sneakHoldStepsMap.get(player.id) ?? 0) + 1;
          sneakHoldStepsMap.set(player.id, steps);
          const ironLv = getEquippedPassiveLevel(player, "iron_heart");
          const delaySteps = Math.max(4, SNEAK_HEAL_DELAY_STEPS - ironLv);
          if (hp.currentValue < hp.effectiveMax) {
            if (steps >= delaySteps) {
              // 0.25秒ごとに +1 HP（= 毎秒ハート2個ペースで回復）
              const nextHp = Math.min(hp.effectiveMax, hp.currentValue + 1);
              hp.setCurrentValue(nextHp);
              const curH = (Math.round(nextHp) / 2).toFixed(1).replace(/\\.0$/, "");
              const maxH = (Math.round(hp.effectiveMax) / 2).toFixed(1).replace(/\\.0$/, "");
              healActionText = "§a❤ スニーク回復中… §f♥ " + curH + "/" + maxH;
              if (steps % 2 === 0) {
                try {
                  player.dimension.spawnParticle("minecraft:heart_particle", {
                    x: player.location.x,
                    y: player.location.y + 1.4,
                    z: player.location.z,
                  });
                } catch {
                  // 無視
                }
              }
              if (steps % 4 === 0) {
                playSoundSafe(player.dimension, "random.orb", player.location, 0.35, 1.5);
              }
            } else {
              const remain = ((delaySteps - steps) * 0.25).toFixed(1);
              healActionText = "§a回復まで §f" + remain + "s";
            }
          } else if (steps >= delaySteps) {
            healActionText = "§a❤ 体力満タン";
          }
        } else {
          sneakHoldStepsMap.delete(player.id);
        }
      } catch {
        sneakHoldStepsMap.delete(player.id);
      }
    } else if (sneakHoldStepsMap.has(player.id)) {
      sneakHoldStepsMap.delete(player.id);
    }

    const hasLobby = tagSet.has("lobby");
    const hasPvp = tagSet.has("pvp");

    // 重要通知（キル時の相手残り体力など）が表示中なら上書きしない
    const heldNotice = actionBarHoldMap.get(player.id);
    const hasHeldNotice = heldNotice && nowMsTick < heldNotice.until;
    if (heldNotice && !hasHeldNotice) {
      actionBarHoldMap.delete(player.id);
    }

    // ロビー滞在中は無敵（resistance Lv5）＆専用装備を回収＆スキルアクションバー非表示
    if (hasLobby) {
      if (isSlowSyncStep) {
        stripOtherRoleItems(player, new Set());
      } else if (prevTag !== null) {
        stripOtherRoleItems(player, new Set());
      }
      if (prevTag !== null) {
        activeRoleMap.delete(player.id);
        try {
          player.removeEffect("health_boost");
        } catch {
          // 無視
        }
      }
      try {
        const res = player.getEffect("resistance");
        if (!res || res.amplifier < 4 || res.duration < 60) {
          player.addEffect("resistance", 20 * 10, {
            amplifier: 4,
            showParticles: false,
          });
        }
      } catch {
        // 無視
      }
      if (hasHeldNotice) {
        player.onScreenDisplay.setActionBar(heldNotice.text);
      } else if (isHudStep) {
        const lang = getPlayerLang(player);
        const coins = getScore(player, "ec_coins");
        const kills = getKillsOnce();
        const lobbyRoleTag = resolvePlayerRoleTag(player, null, tagSet);
        const lobbyRole = lobbyRoleTag ? ROLE_CONFIG[lobbyRoleTag] : null;
        const skillText = lobbyRole
          ? localizeElement(lobbyRoleTag, lobbyRole, lang).label
          : tr(lang, "lobbyHudNone");
        const parts = [
          tr(lang, "lobbyHudCoins", { c: coins }),
          tr(lang, "lobbyHudSkill", { s: skillText }),
          tr(lang, "lobbyHudKills", { k: kills }),
        ];
        const eqId = getEquippedPassiveId(player);
        if (eqId && PASSIVE_BY_ID[eqId]) {
          const eqLv = getPassiveLevel(player, eqId);
          const eqLoc = localizePassive(PASSIVE_BY_ID[eqId], lang);
          parts.push("§a" + eqLoc.name + " Lv" + eqLv);
        }
        if (hasPvp) {
          parts.push(tr(lang, "lobbyHudPvpReady"));
        }
        try {
          player.onScreenDisplay.setActionBar(parts.join(" §8| "));
        } catch {
          // 無視
        }
      }
      continue;
    }

    // ロビー外へ出たらロビー無敵用のresistance(>=4)を解除（落下保護シールド中を除く）
    if (nowMsTick >= (noFallImpactShieldUntilMap.get(player.id) ?? 0)) {
      try {
        const res = player.getEffect("resistance");
        if (res && res.amplifier >= 4) {
          player.removeEffect("resistance");
        }
      } catch {
        // 無視
      }
    }

    if (!roleTag) {
      // タグが外れたらHPブーストを解除して記録クリア
      if (prevTag !== null) {
        activeRoleMap.delete(player.id);
        stripOtherRoleItems(player, new Set());
        try {
          player.removeEffect("health_boost");
        } catch {
          // 無視
        }
      }
      if (hasHeldNotice) {
        player.onScreenDisplay.setActionBar(heldNotice.text);
      } else if (healActionText) {
        player.onScreenDisplay.setActionBar(healActionText);
      }
      continue;
    }

    const role = ROLE_CONFIG[roleTag];
    const allowed = new Set([role.weaponId, role.skillId, role.ultId]);

    // 1) 役職が新しく付いた / 切り替わった時の初期化（即時実行）
    if (prevTag !== roleTag) {
      activeRoleMap.set(player.id, roleTag);
      syncRoleInventory(player, role, allowed);
      if (role.healthBoostAmplifier >= 0) {
        try {
          player.addEffect("health_boost", 20 * 60 * 10, {
            amplifier: role.healthBoostAmplifier,
            showParticles: false,
          });
          player.addEffect("instant_health", 1, {
            amplifier: 5,
            showParticles: false,
          });
        } catch {
          // 無視
        }
      }
      player.onScreenDisplay.setActionBar(
        "§e§l【" + role.label + "・" + role.nameJa + "】装備配布 ＆ HP+" + role.bonusHpHearts * 2
      );
      continue;
    }

    // 2) 常時（2秒ごと1パス走査に間引き）：欠けている専用装備の補充＆HPブースト維持
    if (isSlowSyncStep) {
      syncRoleInventory(player, role, allowed);
      if (role.healthBoostAmplifier >= 0) {
        const existing = player.getEffect("health_boost");
        if (!existing || existing.duration < 200) {
          try {
            player.addEffect("health_boost", 20 * 60 * 10, {
              amplifier: role.healthBoostAmplifier,
              showParticles: false,
            });
          } catch {
            // 無視
          }
        }
      }
    }

    // 2.5) スキル・奥義のクールタイムが解禁された瞬間に音＋アクションバーで爽快にお知らせ！
    const skillCdKey = player.id + ":" + role.skillId;
    const ultCdKey = player.id + ":" + role.ultId;
    if (cooldownActiveKeys.has(skillCdKey) && nowMsTick >= (cooldownMap.get(skillCdKey) ?? 0)) {
      cooldownActiveKeys.delete(skillCdKey);
      try {
        player.playSound("random.orb", { volume: 0.45, pitch: 1.65 });
      } catch {
        // 無視
      }
      setHeldActionBar(player, "§a✦ スキル【" + role.skillName + "】準備完了！", 1200, 1);
    }
    if (cooldownActiveKeys.has(ultCdKey) && nowMsTick >= (cooldownMap.get(ultCdKey) ?? 0)) {
      cooldownActiveKeys.delete(ultCdKey);
      try {
        player.playSound("note.pling", { volume: 0.55, pitch: 1.35 });
      } catch {
        // 無視
      }
      setHeldActionBar(player, "§6§l★ 奥義【" + role.ultName + "】発動可能！", 1600, 2);
    }

    // 3) 詠唱中・攻撃中でなければアクションバーに通知 / 回復状況 / 称号・コイン・CTを表示！
    if (hasHeldNotice) {
      player.onScreenDisplay.setActionBar(heldNotice.text);
    } else if (!castingPlayers.has(player.id) && !swingingPlayers.has(player.id)) {
      if (healActionText) {
        const pLang = getPlayerLang(player);
        const skillText = formatCooldownLabel(player.id, role.skillId, tr(pLang, "hudSkill"));
        const ultText = formatCooldownLabel(player.id, role.ultId, tr(pLang, "hudUlt"));
        player.onScreenDisplay.setActionBar(
          healActionText + "  §7|  " + skillText + "  §7|  " + ultText
        );
      } else if (isHudStep) {
        const pLang = getPlayerLang(player);
        const pCoins = getScore(player, "ec_coins");
        const pPref = getPrefixModeInfo(player, getKillsOnce(), tagSet);
        const roleLoc = localizeElement(roleTag, role, pLang);
        const skillText = formatCooldownLabel(player.id, role.skillId, tr(pLang, "hudSkill"));
        const ultText = formatCooldownLabel(player.id, role.ultId, tr(pLang, "hudUlt"));
        player.onScreenDisplay.setActionBar(
          (pPref.text ? pPref.text + " " : "") + "§e$" + pCoins + " §f[" + roleLoc.label + "]  |  " + skillText + "  §7|  " + ultText
        );
      }
    }
  }
  // 30秒ごとにプレイヤーが居るディメンションの取り残し3D技エンティティのみ自動掃除
  if (globalAuraStep % 120 === 0) {
    cleanupAllDimensionsOrphanVfx(allPlayers);
  }
  globalAuraStep++;
}, 5); // 0.25秒ごとに更新（重い処理は段階的に間引きしてホスト負荷を大幅軽減）

// リスポーン時にもHP増加＆回復を掛け直し、万が一残ったジャンプ禁止や攻撃中フラグも解除する
world.afterEvents.playerSpawn.subscribe((ev) => {
  const player = ev.player;
  if (!player || !player.isValid()) return;
  swingingPlayers.delete(player.id);
  sneakHoldStepsMap.delete(player.id);
  comboMap.delete(player.id);
  lastAttackerMap.delete(player.id);
  lockPlayerJump(player, false, 0);
  setThirdPersonCamera(player, false);
  cleanupOrphanVfxEntities(player.dimension);
  syncKillUnlocks(player, true);
  applyPlayerNameTag(player, getScore(player, "ec_kills"));
  // 全員に捨てられない書物（gacha_scroll）を未所持なら即配布＆ロック維持
  ensurePlayerItem(player, GACHA_SCROLL_ID);

  // ワールド参加・再ログイン時は死亡時と同じリセット処理をして初期場所（0 70 0）へワープ
  if (ev.initialSpawn === true) {
    pendingResetOnSpawn.delete(player.id);
    pendingClearRoleOnSpawn.delete(player.id);
    performLobbyReset(player, true);
    system.runTimeout(() => {
      if (!player || !player.isValid()) return;
      ensurePlayerItem(player, GACHA_SCROLL_ID);
      performLobbyReset(player, false);
      try {
        const loc = player.location;
        const dx = loc.x - LOBBY_SPAWN_LOC.x;
        const dy = loc.y - LOBBY_SPAWN_LOC.y;
        const dz = loc.z - LOBBY_SPAWN_LOC.z;
        if (dx * dx + dy * dy + dz * dz > 9.0) {
          teleportToLobbySpawn(player);
        }
      } catch {
        teleportToLobbySpawn(player);
      }
    }, 5);
    return;
  }

  // キルされた直後のリスポーン時に、相手の残り体力（回復前）を見逃さないよう再表示！
  const pendingNotice = pendingKillerHpNoticeMap.get(player.id);
  if (pendingNotice) {
    pendingKillerHpNoticeMap.delete(player.id);
    if (Date.now() - pendingNotice.at < 30000) {
      setHeldActionBar(player, pendingNotice.text, 4500, 4);
    }
  }

  // 死亡直後のリスポーン時は、ロビー帰還と全く同じリセット処理＆0 70 0（目線0 0）へワープ
  if (pendingResetOnSpawn.has(player.id) || pendingClearRoleOnSpawn.has(player.id)) {
    pendingResetOnSpawn.delete(player.id);
    pendingClearRoleOnSpawn.delete(player.id);
    performLobbyReset(player, true);
    system.runTimeout(() => {
      if (!player || !player.isValid()) return;
      ensurePlayerItem(player, GACHA_SCROLL_ID);
      performLobbyReset(player, true);
    }, 2);
    return;
  }

  // lobby滞在中はアイテムを渡さない
  if (player.hasTag("lobby")) {
    activeRoleMap.delete(player.id);
    stripOtherRoleItems(player, new Set());
    try {
      player.removeEffect("health_boost");
    } catch {
      // 無視
    }
    return;
  }

  const roleTag = resolvePlayerRoleTag(player, activeRoleMap.get(player.id) ?? null);
  if (!roleTag) return;
  const role = ROLE_CONFIG[roleTag];
  activeRoleMap.delete(player.id); // 次ティックで再付与＆全回復
  ensurePlayerItem(player, role.weaponId);
  ensurePlayerItem(player, role.skillId);
  ensurePlayerItem(player, role.ultId);
});

// 高応答2ティックループ（対角ワープ領域・PvP落下lobby解除・8秒落下無効ガード・帰還静止判定）
system.runInterval(() => {
  const now = Date.now();
  for (const player of world.getAllPlayers()) {
    if (!player || !player.isValid()) continue;
    const pid = player.id;
    const loc = player.location;

    // 1) 対角線領域 (-134 16 195) 〜 (127 0 -87) に入ったら 0 70 0 へワープ
    if (
      loc.x >= WARP_BOX_MIN_X &&
      loc.x <= WARP_BOX_MAX_X &&
      loc.y >= WARP_BOX_MIN_Y &&
      loc.y <= WARP_BOX_MAX_Y &&
      loc.z >= WARP_BOX_MIN_Z &&
      loc.z <= WARP_BOX_MAX_Z
    ) {
      if (now - (warpBoxCooldownMap.get(pid) ?? 0) >= 500) {
        warpBoxCooldownMap.set(pid, now);
        teleportToLobbySpawn(player);
        try {
          player.playSound("mob.endermen.portal", { volume: 0.7, pitch: 1.2 });
        } catch {
          // 無視
        }
        continue;
      }
    }

    // 1.5) 金（軽量）・銀/鉄（重量）の感圧版を踏んだら目線方向へ約30マスジャンプ
    if (now - (pressurePlateLaunchCooldownMap.get(pid) ?? 0) >= 900) {
      try {
        const bx = Math.floor(loc.x);
        const bz = Math.floor(loc.z);
        const feetY = Math.floor(loc.y + 0.08);
        const belowY = Math.floor(loc.y - 0.15);
        const bFeet = player.dimension.getBlock({ x: bx, y: feetY, z: bz });
        if (bFeet && LAUNCH_PLATE_BLOCK_IDS.has(bFeet.typeId)) {
          tryTriggerLaunchPressurePlate(player, bFeet.typeId);
        } else if (belowY !== feetY) {
          const bBelow = player.dimension.getBlock({ x: bx, y: belowY, z: bz });
          if (bBelow && LAUNCH_PLATE_BLOCK_IDS.has(bBelow.typeId)) {
            tryTriggerLaunchPressurePlate(player, bBelow.typeId);
          }
        }
      } catch {
        // 未ロードチャンク等は無視
      }
    }

    let hasLobby = false;
    let hasPvp = false;
    try {
      hasLobby = player.hasTag("lobby");
      hasPvp = player.hasTag("pvp");
    } catch {
      continue;
    }

    // 2) pvpとlobbyの両方がある状態で y <= 56 に入ったら lobby 解除 ＋ 8秒落下ダメージ無効
    if (hasPvp && hasLobby) {
      wasPvpLobbySet.add(pid);
      if (loc.y <= PVP_DROP_REMOVE_LOBBY_Y) {
        try {
          player.removeTag("lobby");
        } catch {
          // 無視
        }
        hasLobby = false;
        noFallUntilMap.set(pid, Math.max(noFallUntilMap.get(pid) ?? 0, now + 8000));
        wasPvpLobbySet.delete(pid);
        // 落下中に耐性を先に剥がすと直後の着地で即死するため、まず着地シールド判定を先に実行する
        if (!applyNoFallImpactShield(player, now)) {
          try {
            const res = player.getEffect("resistance");
            if (res && res.amplifier >= 4) player.removeEffect("resistance");
          } catch {
            // 無視
          }
        }
      }
    } else if (wasPvpLobbySet.has(pid)) {
      wasPvpLobbySet.delete(pid);
      if (hasPvp && !hasLobby) {
        noFallUntilMap.set(pid, Math.max(noFallUntilMap.get(pid) ?? 0, now + 8000));
        applyNoFallImpactShield(player, now);
      }
    }

    // 3) 8秒落下ダメージ無効中の着地保護（1ティック側でも常時監視、期限切れのみ掃除）
    const noFallUntil = noFallUntilMap.get(pid) ?? 0;
    if (noFallUntil > now) {
      applyNoFallImpactShield(player, now);
    } else if (noFallUntil > 0) {
      noFallUntilMap.delete(pid);
    }

    // 4) PvP帰還カウントダウン中の静止・進行チェック
    const ret = lobbyReturnMap.get(pid);
    if (ret) {
      if (hasLobby) {
        lobbyReturnMap.delete(pid);
        teleportToLobbySpawn(player);
        continue;
      }
      if (isReturnToLobbyBlocked(player)) {
        cancelReturnToLobby(player, "blocked");
        continue;
      }
      const dx = loc.x - ret.startPos.x;
      const dy = loc.y - ret.startPos.y;
      const dz = loc.z - ret.startPos.z;
      if (dx * dx + dy * dy + dz * dz > 0.18 * 0.18) {
        cancelReturnToLobby(player, "move");
        continue;
      }
      const elapsed = now - ret.startedAt;
      if (elapsed >= 3000) {
        lobbyReturnMap.delete(pid);
        performLobbyReset(player, true);
        try {
          player.playSound("mob.endermen.portal", { volume: 0.75, pitch: 1.2 });
          player.sendMessage(tr(getPlayerLang(player), "lobbyDoneMsg"));
        } catch {
          // 無視
        }
        continue;
      }
      const remainSec = Math.ceil((3000 - elapsed) / 1000);
      if (remainSec < ret.lastShownSec && remainSec >= 1) {
        ret.lastShownSec = remainSec;
        const curLang = getPlayerLang(player);
        try {
          player.playSound("note.pling", { volume: 0.55, pitch: remainSec === 1 ? 1.4 : 1.1 });
        } catch {
          // 無視
        }
        setHeldActionBar(player, tr(curLang, "lobbyCountdownBar", { s: String(remainSec) }), 1050, 3);
      }
    }
  }
}, 2);

/**
 * 落下ダメージ無効期間中（8秒等）に、速度に応じた先読み距離＋足元四隅＋水平進行先で着地を検知し、
 * ダメージ判定より前に必ず Resistance V を張ります（致死落下・角着地・高速落下を完全防止）
 */
function applyNoFallImpactShield(player, now) {
  if (!player || !player.isValid()) return false;
  const pid = player.id;
  if (now >= (noFallUntilMap.get(pid) ?? 0)) return false;
  try {
    const vel = player.getVelocity();
    if (!vel || vel.y >= -0.22) return false;
    const loc = player.location;
    const dim = player.dimension;
    const by = Math.floor(loc.y);
    const maxLook = Math.max(4, Math.min(14, Math.ceil(Math.abs(vel.y) * 5) + 3));
    const sampleCoords = [
      [loc.x, loc.z],
      [loc.x - 0.35, loc.z - 0.35],
      [loc.x + 0.35, loc.z - 0.35],
      [loc.x - 0.35, loc.z + 0.35],
      [loc.x + 0.35, loc.z + 0.35],
      [loc.x + vel.x * 1.2, loc.z + vel.z * 1.2],
    ];
    const seenCols = new Set();
    let nearGround = false;
    for (const [sx, sz] of sampleCoords) {
      const bx = Math.floor(sx);
      const bz = Math.floor(sz);
      const key = bx + ":" + bz;
      if (seenCols.has(key)) continue;
      seenCols.add(key);
      for (let dy = 0; dy <= maxLook; dy++) {
        const blk = dim.getBlock({ x: bx, y: by - dy, z: bz });
        if (blk && !blk.isAir && !blk.isLiquid) {
          nearGround = true;
          break;
        }
      }
      if (nearGround) break;
    }
    if (nearGround) {
      noFallImpactShieldUntilMap.set(pid, Math.max(noFallImpactShieldUntilMap.get(pid) ?? 0, now + 600));
      player.addEffect("resistance", 12, { amplifier: 4, showParticles: false });
      return true;
    }
  } catch {
    // 無視
  }
  return false;
}

// 落下保護中のプレイヤーだけ毎ティック（1ティック）高速先読み監視（空なら即終了で軽量）
system.runInterval(() => {
  if (noFallUntilMap.size === 0) return;
  const now = Date.now();
  for (const [pid, until] of Array.from(noFallUntilMap.entries())) {
    if (now >= until) {
      noFallUntilMap.delete(pid);
      continue;
    }
    let player = null;
    for (const p of world.getAllPlayers()) {
      if (p && p.id === pid && p.isValid()) {
        player = p;
        break;
      }
    }
    if (!player) {
      noFallUntilMap.delete(pid);
      continue;
    }
    applyNoFallImpactShield(player, now);
  }
}, 1);

// pvp / 1v1 タグ付き防具立ての右クリックを完全ブロック（装備崩し・破壊防止＋pvpならワープ発動）
try {
  if (world.beforeEvents && world.beforeEvents.playerInteractWithEntity) {
    world.beforeEvents.playerInteractWithEntity.subscribe((ev) => {
      const target = ev.target;
      const player = ev.player;
      if (!target || target.typeId !== "minecraft:armor_stand") return;
      let is1v1 = false;
      let isPvp = false;
      try {
        is1v1 = target.hasTag("1v1");
        isPvp = target.hasTag("pvp");
      } catch {
        return;
      }
      if (!is1v1 && !isPvp) return;
      try {
        ev.cancel = true;
      } catch {
        // 無視
      }
      if (isPvp) {
        system.run(() => {
          handlePvpArmorStandTrigger(player, target);
        });
      }
    });
  } else if (world.afterEvents && world.afterEvents.playerInteractWithEntity) {
    world.afterEvents.playerInteractWithEntity.subscribe((ev) => {
      handlePvpArmorStandTrigger(ev.player, ev.target);
    });
  }
} catch {
  // 非対応環境ではスキップ
}

// 金（軽量）・銀/鉄（重量）の感圧版を押した瞬間の即時反応
try {
  if (world.afterEvents && world.afterEvents.pressurePlatePush) {
    world.afterEvents.pressurePlatePush.subscribe((ev) => {
      const src = ev.source;
      const blk = ev.block;
      if (!src || src.typeId !== "minecraft:player" || !blk) return;
      tryTriggerLaunchPressurePlate(src, blk.typeId);
    });
  }
} catch {
  // 非対応環境では2ティック判定にフォールバック
}

// 万が一、専用武器・スキル・奥義・書物が地面へドロップされたら即消去する（本人の手元には自動再配布）
// また、保護中の pvp / 1v1 防具立てが破損しかけてドロップした防具立てアイテムも即消去する
world.afterEvents.entitySpawn.subscribe((ev) => {
  const entity = ev.entity;
  if (!entity || !entity.isValid() || entity.typeId !== "minecraft:item") return;
  try {
    const itemComp = entity.getComponent("minecraft:item");
    const typeId = itemComp && itemComp.itemStack ? itemComp.itemStack.typeId : "";
    if (ALL_ROLE_ITEM_IDS.has(typeId) || typeId === GACHA_SCROLL_ID) {
      entity.remove();
      return;
    }
    if (typeId === "minecraft:armor_stand" && isNearRecentProtectedStandDrop(entity.dimension, entity.location)) {
      entity.remove();
    }
  } catch {
    // 無視
  }
});

// ダメージを受けたり与えたりしたらスニーク回復を中断！ ＆ ロビー無敵・8秒落下無効・練習用ダミー計測・防具立て保護！
world.afterEvents.entityHurt.subscribe((ev) => {
  const hurt = ev.hurtEntity;
  const attacker = ev.damageSource && ev.damageSource.damagingEntity;
  if (hurt && hurt.typeId === DUMMY_ENTITY_ID) {
    recordDummyDamage(hurt, ev.damage, attacker);
    return;
  }
  if (hurt && isProtectedArmorStand(hurt)) {
    protectArmorStandNow(hurt);
    return;
  }
  if (hurt && hurt.typeId === "minecraft:player") {
    let inLobby = false;
    try {
      inLobby = hurt.hasTag("lobby");
    } catch {
      inLobby = false;
    }
    const cause = ev.damageSource && ev.damageSource.cause;
    const isFallNoDmg =
      String(cause || "").toLowerCase() === "fall" &&
      Date.now() < (noFallUntilMap.get(hurt.id) ?? 0);
    if (inLobby || isFallNoDmg) {
      if (isFallNoDmg) {
        noFallImpactShieldUntilMap.set(
          hurt.id,
          Math.max(noFallImpactShieldUntilMap.get(hurt.id) ?? 0, Date.now() + 300)
        );
      }
      try {
        const hp = hurt.getComponent("minecraft:health");
        if (hp && hp.currentValue > 0 && typeof ev.damage === "number" && ev.damage > 0) {
          hp.setCurrentValue(Math.min(hp.effectiveMax, hp.currentValue + ev.damage));
        }
      } catch {
        // 無視
      }
      return;
    }
    interruptSneakHeal(hurt);
    if (typeof ev.damage !== "number" || ev.damage > 0) {
      cancelReturnToLobby(hurt, "hurt");
    }
  }
  if (attacker && attacker.typeId === "minecraft:player") {
    interruptSneakHeal(attacker);
  }
});

/**
 * プレイヤー自身の全身アニメーションを専用コントローラで再生します
 * （自分・相手のどちらから見ても確実に腕や体が動くように分離！）
 */
function playPlayerAnim(player, animName, blendOut = 0.12) {
  if (!player || !player.isValid()) return;
  try {
    player.playAnimation(animName, {
      blendOutTime: blendOut,
      controller: "controller.animation.elemental_action",
    });
    return;
  } catch {
    // 非対応環境ではplayanimationコマンドへフォールバック
  }
  try {
    player
      .runCommandAsync(
        'playanimation @s ' +
          animName +
          ' default ' +
          blendOut.toFixed(2) +
          ' "" controller.animation.elemental_action'
      )
      .catch(() => {});
  } catch {
    // 無視
  }
}

/**
 * スキル・ウルト発動中のジャンプだけを完全に無効化／解除します
 * ※ジャンプ力上昇(jump_boost)は一切使わず、公式の inputpermission で制御します！
 */
function lockPlayerJump(player, locked, _maxTicks = 40) {
  if (!player || !player.isValid()) return;
  let usedNative = false;
  try {
    if (
      player.inputPermissions &&
      typeof player.inputPermissions.setPermissionCategory === "function"
    ) {
      player.inputPermissions.setPermissionCategory("Jump", !locked);
      usedNative = true;
    }
  } catch {
    // 古いバージョンではコマンドにフォールバック
  }
  if (!usedNative) {
    try {
      player
        .runCommandAsync(
          "inputpermission set @s jump " + (locked ? "disabled" : "enabled")
        )
        .catch(() => {});
    } catch {
      // 無視
    }
  }
  // 安全策：以前付いてしまったjump_boostがあれば念のため除去
  if (locked) {
    try {
      player.removeEffect("jump_boost");
    } catch {
      // 無視
    }
  }
}

// 専用武器での通常攻撃（左クリック）時に追加効果を発動
// ※腕を振るアニメーションや基本ダメージはマイクラ標準の通常攻撃をそのまま使うため、
//   一人称・三人称・空振り・モブ攻撃・ブロック叩きのすべてで通常武器どおり快適に振れます！
world.afterEvents.entityHitEntity.subscribe((ev) => {
  const attacker = ev.damagingEntity;
  const target = ev.hitEntity;
  if (!attacker || attacker.typeId !== "minecraft:player" || !target || !target.isValid()) return;

  if (target.typeId === "minecraft:armor_stand") {
    handlePvpArmorStandTrigger(attacker, target);
    if (isProtectedArmorStand(target)) {
      protectArmorStandNow(target);
    }
    return;
  }

  interruptSneakHeal(attacker);
  interruptSneakHeal(target);
  recordAttacker(target, attacker);

  const invComp = attacker.getComponent("minecraft:inventory");
  if (!invComp || !invComp.container) return;
  const held = invComp.container.getItem(attacker.selectedSlotIndex);
  if (!held) return;

  for (const role of Object.values(ROLE_CONFIG)) {
    if (held.typeId !== role.weaponId) continue;

    // 左クリック命中時にもコンボを計測＆ヒット確認音を鳴らす（コイン付与は無効）
    registerComboHit(attacker, target, false, false);

    // 連打防止：追加効果のみ間隔を管理（左クリックの通常攻撃＆ダメージは毎回そのまま通る）
    const now = Date.now();
    const readyAt = weaponOnHitCooldownMap.get(attacker.id) ?? 0;
    if (now < readyAt) {
      break;
    }
    weaponOnHitCooldownMap.set(attacker.id, now + role.weaponSwingCooldownSec * 1000);

    applyWeaponOnHitEffects(attacker, target, role);
    break;
  }
});

/**
 * 専用武器の命中時効果（状態異常・ノックバック・軽い手応えの画面揺れ）を適用
 */
function applyWeaponOnHitEffects(attacker, target, role, includeShake = true) {
  if (role.weaponOnHitEffect && role.weaponOnHitSec > 0) {
    const effectTarget =
      role.weaponOnHitEffect === "speed" ||
      role.weaponOnHitEffect === "resistance" ||
      role.weaponOnHitEffect === "jump_boost"
        ? attacker
        : target;
    try {
      effectTarget.addEffect(
        role.weaponOnHitEffect,
        Math.max(1, Math.round(role.weaponOnHitSec * 20)),
        {
        amplifier: role.weaponOnHitAmp,
        showParticles: false,
      });
    } catch {
      // 無視
    }
  }

  if (role.weaponOnHitKnockback > 0) {
    const fwd = getFlatForwardVector(attacker.getViewDirection());
    try {
      target.applyKnockback(fwd.x, fwd.z, role.weaponOnHitKnockback, 0.25);
    } catch {
      // 無視
    }
  }

  if (includeShake) {
    try {
      attacker.runCommandAsync("camerashake add @s 0.12 0.18 positional").catch(() => {});
    } catch {
      // 無視
    }
  }
}

/**
 * 専用武器を右クリックしたときに固有モーションで振って前方を攻撃します
 * （スキル・ウルトはそれぞれの巻物アイテムから発動します）
 */
function performWeaponSwingAttack(player, role) {
  if (castingPlayers.has(player.id)) {
    player.onScreenDisplay.setActionBar("§e技を詠唱中です…");
    return;
  }

  const now = Date.now();
  const readyAt = weaponSwingCooldownMap.get(player.id) ?? 0;
  if (now < readyAt || swingingPlayers.has(player.id)) {
    return;
  }

  const cooldownSec = Math.max(0.2, role.weaponSwingCooldownSec);
  const delayTicks = Math.max(1, Math.round(role.weaponSwingDelaySec * 20));
  weaponSwingCooldownMap.set(player.id, now + cooldownSec * 1000);
  swingingPlayers.add(player.id);

  // 武器固有の全身スイングアニメーション＆振りかぶり音を再生
  playPlayerAnim(player, "animation.elemental_player." + role.element + "_weapon_swing", 0.12);
  playElementSound(player.dimension, role.element, "swing", player.location, 1.0);

  // 振りかぶり待機後に前方範囲の敵を斬撃判定
  system.runTimeout(() => {
    if (!player.isValid()) {
      swingingPlayers.delete(player.id);
      return;
    }

    const aim = getPlayerForwardAndYaw(player);
    const forward = aim.forward;
    const right = aim.right;
    const boxCenter = {
      x: player.location.x + forward.x * 2.2,
      y: player.location.y + 1.15,
      z: player.location.z + forward.z * 2.2,
    };
    // プレビュー画面の武器当たり判定（2.6 × 2.1 × 3.2m）と1:1同期
    const weaponHitbox = { width: 2.6, height: 2.1, depth: 3.2 };

    try {
      player.dimension.playSound("game.player.attack.strong", boxCenter, {
        volume: 0.7,
        pitch: 1.0,
      });
    } catch {
      try {
        player.runCommandAsync("playsound game.player.attack.strong @s").catch(() => {});
      } catch {
        // 無視
      }
    }

    try {
      player.runCommandAsync("camerashake add @s 0.12 0.16 positional").catch(() => {});
    } catch {
      // 無視
    }

    const candidates = player.dimension.getEntities({
      location: boxCenter,
      maxDistance: 4.5,
      excludeFamilies: ["elemental_vfx", "inanimate"],
      excludeTypes: ["minecraft:item", "minecraft:xp_orb", "minecraft:arrow"],
    });

    let airborneCrit = false;
    try {
      const vel = player.getVelocity();
      if (vel && typeof vel.y === "number" && vel.y < -0.08) {
        airborneCrit = true;
      }
    } catch {
      // 無視
    }

    for (const target of candidates) {
      if (!isValidCombatTarget(target, player.id)) continue;
      const targetCenter = {
        x: target.location.x,
        y: target.location.y + 0.9,
        z: target.location.z,
      };
      if (!isInsideOrientedHitbox(targetCenter, boxCenter, forward, right, weaponHitbox)) {
        continue;
      }
      interruptSneakHeal(player);
      interruptSneakHeal(target);
      recordAttacker(target, player);

      const isPlayerTarget = target.typeId === "minecraft:player" && target.id !== player.id;
      const prevCombo = isPlayerTarget ? comboMap.get(player.id) : null;
      const nextComboCount = isPlayerTarget
        ? prevCombo && Date.now() - prevCombo.lastAt <= COMBO_WINDOW_MS
          ? prevCombo.count + 1
          : 1
        : 0;
      const isCrit =
        airborneCrit || (isPlayerTarget && nextComboCount >= 3 && nextComboCount % 3 === 0);
      const critMasterLv = getEquippedPassiveLevel(player, "crit_master");
      const swingDamage = Math.min(
        7,
        isCrit ? role.weaponDamage + 2 + critMasterLv : role.weaponDamage
      );

      try {
        target.applyDamage(swingDamage, {
          damagingEntity: player,
          cause: "entityAttack",
        });
      } catch {
        // 無視
      }
      if (isCrit) {
        playSoundSafe(player.dimension, "random.anvil_land", target.location, 0.35, 1.85);
      }
      registerComboHit(player, target, isCrit);
      applyWeaponOnHitEffects(player, target, role, false);
    }

    system.runTimeout(() => {
      swingingPlayers.delete(player.id);
    }, 4);
  }, delayTicks);
}

/**
 * 角度（度）を [-180, 180] に正規化します
 */
function normalizeYawDeg(yawDeg) {
  let y = yawDeg % 360;
  if (y > 180) y -= 360;
  if (y < -180) y += 360;
  return y;
}

/**
 * プレイヤーの視線ベクトル（クロスヘア方向）から正面ベクトル・右ベクトル・Bedrock用yawを算出します
 * ※3Dモデルと当たり判定が必ず同じ正面方向を向きます！真上・真下時のみ回転角へフォールバック。
 */
function getPlayerForwardAndYaw(player) {
  let yawDeg = 0;
  let resolved = false;
  try {
    const v = player.getViewDirection();
    const len = Math.hypot(v.x, v.z);
    if (len > 0.08) {
      yawDeg = normalizeYawDeg((Math.atan2(-v.x, v.z) * 180) / Math.PI);
      resolved = true;
    }
  } catch {
    // 非対応環境ではgetRotationへフォールバック
  }

  if (!resolved) {
    try {
      const rot = player.getRotation();
      if (rot && typeof rot.y === "number" && Number.isFinite(rot.y)) {
        yawDeg = normalizeYawDeg(rot.y);
      }
    } catch {
      yawDeg = 0;
    }
  }

  // forward/rightは3Dモデルへ渡すyawDegと厳密に同じ角度から生成してズレを防止
  const yawRad = (yawDeg * Math.PI) / 180;
  const forward = { x: -Math.sin(yawRad), y: 0, z: Math.cos(yawRad) };
  const right = { x: -forward.z, y: 0, z: forward.x };
  return { yawDeg, forward, right };
}

/**
 * 水平方向（XZ平面）の単位ベクトルを計算します
 */
function getFlatForwardVector(viewDir) {
  const len = Math.hypot(viewDir.x, viewDir.z) || 1;
  return { x: viewDir.x / len, y: 0, z: viewDir.z / len };
}

/**
 * 初期向き（initialRotation）付きで3Dモデルエンティティを正面向きに召喚します
 */
function spawnVfxEntity(dim, entityId, loc, yawDeg) {
  const normYaw = normalizeYawDeg(yawDeg);
  let entity;
  try {
    entity = dim.spawnEntity(entityId, loc, { initialRotation: normYaw });
  } catch {
    entity = dim.spawnEntity(entityId, loc);
  }
  if (entity && entity.id) {
    activeVfxIds.add(entity.id);
  }
  alignVfxEntity(entity, loc, normYaw);
  return entity;
}

/**
 * 3Dモデルエンティティを管理集合から外しつつ、残像なしで即消去します
 */
function removeVfxEntitySafe(entity) {
  if (!entity) return;
  try {
    if (entity.id) activeVfxIds.delete(entity.id);
  } catch {
    // 無視
  }
  try {
    if (!entity.isValid()) return;
  } catch {
    return;
  }
  try {
    entity.triggerEvent("elemental:despawn");
  } catch {
    // 非対応時は通常のremoveで消去
  }
  try {
    entity.remove();
  } catch {
    // 既に消去済みなら無視
  }
}

/**
 * 厳密に本アドオンの3D技エンティティ（アイテム・矢・XP等は除外）かを判定します
 */
function isElementalVfxModelEntity(entity) {
  if (!entity) return false;
  try {
    const tid = entity.typeId;
    if (
      tid === DUMMY_ENTITY_ID ||
      tid === RANKING_ENTITY_ID ||
      tid === LABEL_PVP_ENTITY_ID ||
      tid === LABEL_1V1_ENTITY_ID
    ) {
      return false;
    }
    if (typeof tid === "string" && (ALL_VFX_ENTITY_IDS.has(tid) || tid.startsWith("elemental:"))) {
      return true;
    }
    const fam = entity.getComponent("minecraft:type_family");
    if (fam && typeof fam.hasTypeFamily === "function" && fam.hasTypeFamily("elemental_vfx")) {
      return true;
    }
  } catch {
    // 無視
  }
  return false;
}

/**
 * 指定ディメンションに残った再生中でない透明な3D技エンティティを一括消去します
 */
function cleanupOrphanVfxEntities(dim) {
  if (!dim) return;
  try {
    const entities = dim.getEntities({ families: ["elemental_vfx"] });
    for (const ent of entities) {
      if (!ent || !ent.isValid()) continue;
      if (!activeVfxIds.has(ent.id)) {
        removeVfxEntitySafe(ent);
      }
    }
  } catch {
    // 未ロードディメンション等は無視
  }
}

function cleanupAllDimensionsOrphanVfx(activePlayers = null) {
  if (Array.isArray(activePlayers)) {
    const seen = new Set();
    for (const p of activePlayers) {
      if (!p || !p.isValid() || !p.dimension) continue;
      const dimId = p.dimension.id;
      if (seen.has(dimId)) continue;
      seen.add(dimId);
      cleanupOrphanVfxEntities(p.dimension);
    }
    return;
  }
  for (const dimId of ["minecraft:overworld", "minecraft:nether", "minecraft:the_end"]) {
    try {
      cleanupOrphanVfxEntities(world.getDimension(dimId));
    } catch {
      // 無視
    }
  }
}

/**
 * pvp / 1v1 タグ付き防具立ての破壊防止・装備バックアップ・自動復元
 */
const protectedStandMap = new Map();
const recentProtectedStandDrops = [];
const EQUIP_SLOT_NAMES = ["Head", "Chest", "Legs", "Feet", "Mainhand", "Offhand"];

function isProtectedArmorStand(entity) {
  if (!entity || entity.typeId !== "minecraft:armor_stand") return false;
  try {
    if (entity.isValid()) {
      if (entity.hasTag("pvp") || entity.hasTag("1v1")) return true;
    }
  } catch {
    // 破壊直後はキャッシュ側で判定
  }
  try {
    return protectedStandMap.has(entity.id);
  } catch {
    return false;
  }
}

function markProtectedStandDropGuard(dimId, loc, durationMs = 2500) {
  const now = Date.now();
  for (let i = recentProtectedStandDrops.length - 1; i >= 0; i--) {
    if (now >= recentProtectedStandDrops[i].until) {
      recentProtectedStandDrops.splice(i, 1);
    }
  }
  recentProtectedStandDrops.push({
    dimId,
    x: loc.x,
    y: loc.y,
    z: loc.z,
    until: now + durationMs,
  });
}

function isNearRecentProtectedStandDrop(dim, loc) {
  if (!dim || !loc) return false;
  const now = Date.now();
  for (let i = recentProtectedStandDrops.length - 1; i >= 0; i--) {
    const g = recentProtectedStandDrops[i];
    if (now >= g.until) {
      recentProtectedStandDrops.splice(i, 1);
      continue;
    }
    if (g.dimId !== dim.id) continue;
    const dx = loc.x - g.x;
    const dy = loc.y - g.y;
    const dz = loc.z - g.z;
    if (dx * dx + dy * dy + dz * dz <= 9.0) return true;
  }
  return false;
}

function cleanupDroppedStandItemsNear(dim, loc) {
  try {
    const items = dim.getEntities({ type: "minecraft:item", location: loc, maxDistance: 3.0 });
    for (const it of items) {
      if (!it || !it.isValid()) continue;
      const ic = it.getComponent("minecraft:item");
      if (ic && ic.itemStack && ic.itemStack.typeId === "minecraft:armor_stand") {
        it.remove();
      }
    }
  } catch {
    // 無視
  }
}

function snapshotArmorStand(stand) {
  if (!stand || !stand.isValid() || stand.typeId !== "minecraft:armor_stand") return null;
  try {
    const equip = {};
    try {
      const eqComp = stand.getComponent("minecraft:equippable");
      if (eqComp) {
        for (const slotName of EQUIP_SLOT_NAMES) {
          const item = eqComp.getEquipment(slotName);
          if (item && typeof item.clone === "function") {
            equip[slotName] = item.clone();
          }
        }
      }
    } catch {
      // 無視
    }
    return {
      dimId: stand.dimension.id,
      x: stand.location.x,
      y: stand.location.y,
      z: stand.location.z,
      rot: stand.getRotation ? stand.getRotation() : { x: 0, y: 0 },
      tags: stand.getTags ? stand.getTags() : [],
      nameTag: typeof stand.nameTag === "string" ? stand.nameTag : "",
      equip,
    };
  } catch {
    return null;
  }
}

function restoreArmorStandFromSnapshot(snap, dimOverride = null) {
  if (!snap) return null;
  let dim = dimOverride;
  if (!dim) {
    try {
      dim = world.getDimension(snap.dimId);
    } catch {
      return null;
    }
  }
  try {
    if (!dim.getBlock({ x: Math.floor(snap.x), y: Math.floor(snap.y), z: Math.floor(snap.z) })) {
      return null;
    }
  } catch {
    return null;
  }
  markProtectedStandDropGuard(dim.id, snap, 2500);
  cleanupDroppedStandItemsNear(dim, snap);
  try {
    const restored = dim.spawnEntity("minecraft:armor_stand", { x: snap.x, y: snap.y, z: snap.z });
    try {
      if (snap.rot && typeof restored.setRotation === "function") {
        restored.setRotation(snap.rot);
      }
    } catch {
      // 無視
    }
    try {
      if (snap.nameTag) restored.nameTag = snap.nameTag;
    } catch {
      // 無視
    }
    if (Array.isArray(snap.tags)) {
      for (const tg of snap.tags) {
        try {
          restored.addTag(tg);
        } catch {
          // 無視
        }
      }
    }
    try {
      const eqComp = restored.getComponent("minecraft:equippable");
      if (eqComp && snap.equip) {
        for (const [slotName, item] of Object.entries(snap.equip)) {
          if (item && typeof item.clone === "function") {
            eqComp.setEquipment(slotName, item.clone());
          }
        }
      }
    } catch {
      // 無視
    }
    protectedStandMap.set(restored.id, snap);
    return restored;
  } catch {
    return null;
  }
}

function protectArmorStandNow(stand) {
  if (!stand || stand.typeId !== "minecraft:armor_stand") return;
  let standId = null;
  try {
    standId = stand.id;
  } catch {
    return;
  }
  if (!standId) return;
  let snap = protectedStandMap.get(standId) || null;
  if (stand.isValid()) {
    const fresh = snapshotArmorStand(stand);
    if (fresh) {
      snap = fresh;
      protectedStandMap.set(standId, snap);
    }
    markProtectedStandDropGuard(stand.dimension.id, stand.location, 2500);
    try {
      const hp = stand.getComponent("minecraft:health");
      if (hp && hp.currentValue < hp.effectiveMax) {
        hp.setCurrentValue(hp.effectiveMax);
      }
    } catch {
      // 無視
    }
    if (snap) {
      try {
        stand.teleport(
          { x: snap.x, y: snap.y, z: snap.z },
          { dimension: stand.dimension, rotation: snap.rot }
        );
      } catch {
        // 無視
      }
    }
  }
  if (!snap) return;
  const savedSnap = snap;
  system.runTimeout(() => {
    try {
      const dim = world.getDimension(savedSnap.dimId);
      cleanupDroppedStandItemsNear(dim, savedSnap);
      if (!stand.isValid()) {
        if (protectedStandMap.has(standId)) {
          protectedStandMap.delete(standId);
          restoreArmorStandFromSnapshot(savedSnap, dim);
        }
      } else {
        const hp = stand.getComponent("minecraft:health");
        if (hp && hp.currentValue < hp.effectiveMax) {
          hp.setCurrentValue(hp.effectiveMax);
        }
      }
    } catch {
      // 無視
    }
  }, 2);
}

/**
 * pvp / 1v1 タグ付きの防具立てを走査し、頭上に発光3D浮き文字エンティティを自動同期します
 * （既存エンティティを再利用し、防具立ての保護スナップショット更新・削除防止も実施）
 */
function syncArmorStandFloatingLabels(allPlayers) {
  const dims = [];
  const seenDimIds = new Set();
  if (Array.isArray(allPlayers)) {
    for (const p of allPlayers) {
      if (!p || !p.isValid() || !p.dimension) continue;
      try {
        const dimId = p.dimension.id;
        if (!seenDimIds.has(dimId)) {
          seenDimIds.add(dimId);
          dims.push(p.dimension);
        }
      } catch {
        // 無視
      }
    }
  }
  if (!seenDimIds.has("minecraft:overworld")) {
    try {
      dims.push(world.getDimension("minecraft:overworld"));
    } catch {
      // 無視
    }
  }

  for (const dim of dims) {
    let stands = [];
    try {
      stands = dim.getEntities({ type: "minecraft:armor_stand" });
    } catch {
      continue;
    }

    const aliveProtectedIds = new Set();
    const aliveUnprotectedIds = new Set();
    const targets = [];
    for (const stand of stands) {
      if (!stand || !stand.isValid()) continue;
      let hasPvp = false;
      let has1v1 = false;
      try {
        hasPvp = stand.hasTag("pvp");
        has1v1 = stand.hasTag("1v1");
      } catch {
        continue;
      }
      if (!hasPvp && !has1v1) {
        aliveUnprotectedIds.add(stand.id);
        continue;
      }
      aliveProtectedIds.add(stand.id);
      const snap = snapshotArmorStand(stand);
      if (snap) protectedStandMap.set(stand.id, snap);

      const loc = stand.location;
      if (has1v1 && hasPvp) {
        targets.push({ typeId: LABEL_1V1_ENTITY_ID, x: loc.x, y: loc.y + LABEL_OFFSET_Y, z: loc.z });
        targets.push({ typeId: LABEL_PVP_ENTITY_ID, x: loc.x, y: loc.y + LABEL_SECOND_OFFSET_Y, z: loc.z });
      } else if (has1v1) {
        targets.push({ typeId: LABEL_1V1_ENTITY_ID, x: loc.x, y: loc.y + LABEL_OFFSET_Y, z: loc.z });
      } else {
        targets.push({ typeId: LABEL_PVP_ENTITY_ID, x: loc.x, y: loc.y + LABEL_OFFSET_Y, z: loc.z });
      }
    }

    // タグが外された防具立ては保護解除し、ロード済みチャンク内で消えたものは即復元
    for (const [trackedId, snap] of Array.from(protectedStandMap.entries())) {
      if (snap.dimId !== dim.id) continue;
      if (aliveUnprotectedIds.has(trackedId)) {
        protectedStandMap.delete(trackedId);
        continue;
      }
      if (!aliveProtectedIds.has(trackedId)) {
        const restored = restoreArmorStandFromSnapshot(snap, dim);
        if (restored) {
          protectedStandMap.delete(trackedId);
          const rl = restored.location;
          const rHas1v1 = Array.isArray(snap.tags) && snap.tags.includes("1v1");
          const rHasPvp = Array.isArray(snap.tags) && snap.tags.includes("pvp");
          if (rHas1v1 && rHasPvp) {
            targets.push({ typeId: LABEL_1V1_ENTITY_ID, x: rl.x, y: rl.y + LABEL_OFFSET_Y, z: rl.z });
            targets.push({ typeId: LABEL_PVP_ENTITY_ID, x: rl.x, y: rl.y + LABEL_SECOND_OFFSET_Y, z: rl.z });
          } else if (rHas1v1) {
            targets.push({ typeId: LABEL_1V1_ENTITY_ID, x: rl.x, y: rl.y + LABEL_OFFSET_Y, z: rl.z });
          } else if (rHasPvp) {
            targets.push({ typeId: LABEL_PVP_ENTITY_ID, x: rl.x, y: rl.y + LABEL_OFFSET_Y, z: rl.z });
          }
        }
      }
    }

    const poolByType = new Map();
    for (const labelType of [LABEL_PVP_ENTITY_ID, LABEL_1V1_ENTITY_ID]) {
      let existing = [];
      try {
        existing = dim.getEntities({ type: labelType });
      } catch {
        existing = [];
      }
      poolByType.set(labelType, existing);
    }

    const claimedIds = new Set();

    for (const target of targets) {
      const candidates = poolByType.get(target.typeId) || [];
      let best = null;
      let bestDistSq = 2.25; // 1.5ブロック以内なら同一防具立ての既存ラベルとして再利用
      for (const ent of candidates) {
        if (!ent || !ent.isValid() || claimedIds.has(ent.id)) continue;
        try {
          const el = ent.location;
          const dx = el.x - target.x;
          const dy = el.y - target.y;
          const dz = el.z - target.z;
          const dSq = dx * dx + dy * dy + dz * dz;
          if (dSq < bestDistSq) {
            bestDistSq = dSq;
            best = ent;
          }
        } catch {
          // 無視
        }
      }

      if (best) {
        claimedIds.add(best.id);
        if (bestDistSq > 0.04) {
          try {
            best.teleport({ x: target.x, y: target.y, z: target.z }, { dimension: dim });
          } catch {
            // 無視
          }
        }
      } else {
        try {
          const spawned = dim.spawnEntity(target.typeId, { x: target.x, y: target.y, z: target.z });
          if (spawned && spawned.id) {
            claimedIds.add(spawned.id);
          }
        } catch {
          // 未ロードチャンク等は次回再試行
        }
      }
    }

    // 対応する防具立てが無くなった余剰ラベルを掃除
    for (const [, candidates] of poolByType) {
      for (const ent of candidates) {
        if (!ent || !ent.isValid() || claimedIds.has(ent.id)) continue;
        try {
          ent.triggerEvent("elemental:despawn");
        } catch {
          try {
            ent.remove();
          } catch {
            // 無視
          }
        }
      }
    }
  }
}

/**
 * 3Dモデルエンティティの位置と水平向き（-Z正面）を確実に揃えます
 */
function alignVfxEntity(entity, loc, yawDeg) {
  if (!entity || !entity.isValid()) return;
  const normYaw = normalizeYawDeg(yawDeg);
  try {
    entity.teleport(loc, { rotation: { x: 0, y: normYaw }, keepVelocity: false });
  } catch {
    try {
      entity.teleport(loc, { rotation: { x: 0, y: normYaw } });
    } catch {
      try {
        const rad = (normYaw * Math.PI) / 180;
        entity.teleport(loc, {
          facingLocation: {
            x: loc.x - Math.sin(rad) * 10,
            y: loc.y,
            z: loc.z + Math.cos(rad) * 10,
          },
        });
      } catch {
        // 無視
      }
    }
  }
  try {
    entity.setRotation({ x: 0, y: normYaw });
  } catch {
    // 無視
  }
}

/**
 * 3Dモデルの実際の見た目と同じ「回転付きボックス（OBB）」で
 * ターゲットが当たり判定の中に入っているか厳密に判定します
 *
 * @param {object} targetPos ターゲットの中心座標
 * @param {object} boxCenter 3Dモデルの現在の中心座標
 * @param {object} forward   技が進む正面方向の単位ベクトル
 * @param {object} right     技の右方向の単位ベクトル
 * @param {object} hitbox    { width, height, depth }（単位：ブロック）
 * @returns {boolean}        当たっていれば true
 */
function isInsideOrientedHitbox(targetPos, boxCenter, forward, right, hitbox) {
  const dx = targetPos.x - boxCenter.x;
  const dy = targetPos.y - boxCenter.y;
  const dz = targetPos.z - boxCenter.z;

  // ローカル座標（左右 / 上下 / 前後）へ射影
  const localX = dx * right.x + dz * right.z;
  const localY = dy;
  const localZ = dx * forward.x + dz * forward.z;

  // プレイヤー本体の太さ（半径約0.3ブロック）と胴体高さを最小限だけ考慮した厳密チェック
  const halfW = hitbox.width * 0.5 + 0.3;
  const halfH = hitbox.height * 0.5 + 0.45;
  const halfD = hitbox.depth * 0.5 + 0.3;

  return (
    Math.abs(localX) <= halfW &&
    Math.abs(localY) <= halfH &&
    Math.abs(localZ) <= halfD
  );
}

/**
 * 3Dプレビューと同一の軌道データ（hitboxTrack）から現在progressの座標・倍率・有効判定を補間します
 */
function sampleHitboxTrack(cfg, progress) {
  const track = cfg.hitboxTrack;
  if (!track || track.length === 0) {
    return {
      x: 0,
      y: cfg.hitbox.centerY,
      z: cfg.hitbox.offsetForward + cfg.travelDistance * easeOutCubic(progress),
      scale: 1,
      active: true,
    };
  }
  const p = Math.max(0, Math.min(1, progress));
  if (p <= track[0].t) return track[0];
  const last = track[track.length - 1];
  if (p >= last.t) return last;
  for (let i = 0; i < track.length - 1; i++) {
    const a = track[i];
    const b = track[i + 1];
    if (p >= a.t && p <= b.t) {
      const span = b.t - a.t || 1;
      const f = (p - a.t) / span;
      const out = {
        x: a.x + (b.x - a.x) * f,
        y: a.y + (b.y - a.y) * f,
        z: a.z + (b.z - a.z) * f,
        scale: a.scale + (b.scale - a.scale) * f,
        active: f < 0.5 ? a.active : b.active,
      };
      if (typeof a.w === "number" && typeof b.w === "number") {
        out.w = a.w + (b.w - a.w) * f;
        out.h = a.h + (b.h - a.h) * f;
        out.d = a.d + (b.d - a.d) * f;
      }
      return out;
    }
  }
  return last;
}

/**
 * イージング関数（急激すぎず、目で追える滑らかな動きにする）
 */
function easeOutCubic(t) {
  const x = Math.max(0, Math.min(1, t));
  return 1 - Math.pow(1 - x, 3);
}

function easeInOutCubic(t) {
  const x = Math.max(0, Math.min(1, t));
  return x < 0.5 ? 4 * x * x * x : 1 - Math.pow(-2 * x + 2, 3) / 2;
}

/**
 * 技の3Dモデル（VFXエンティティ）かどうかを厳密に判定します
 * （これが攻撃・ノックバック・浮遊の対象になるとモデルが空中へ飛んでしまうため完全除外！）
 */
function isVfxEntity(entity) {
  if (!entity) return false;
  const tid = entity.typeId;
  if (tid === DUMMY_ENTITY_ID) return false;
  if (
    tid === RANKING_ENTITY_ID ||
    tid === LABEL_PVP_ENTITY_ID ||
    tid === LABEL_1V1_ENTITY_ID
  ) {
    return true;
  }
  if (typeof tid === "string") {
    if (ALL_VFX_ENTITY_IDS.has(tid) || tid.startsWith("elemental:")) return true;
    if (tid === "minecraft:item" || tid === "minecraft:xp_orb" || tid === "minecraft:arrow") return true;
  }
  try {
    const fam = entity.getComponent("minecraft:type_family");
    if (fam && typeof fam.hasTypeFamily === "function") {
      if (fam.hasTypeFamily("elemental_vfx") || fam.hasTypeFamily("inanimate")) {
        return true;
      }
    }
  } catch {
    // 無視
  }
  return false;
}

function isValidCombatTarget(entity, selfId) {
  if (!entity || !entity.isValid()) return false;
  if (entity.id === selfId) return false;
  return !isVfxEntity(entity);
}

/**
 * 共通アクション補助（各属性の個性を安全に実行するためのユーティリティ）
 */
function applyEffectSafe(entity, effectId, durationSec, amplifier = 0) {
  if (!entity || !entity.isValid() || isVfxEntity(entity) || !effectId || durationSec <= 0) return;
  try {
    entity.addEffect(effectId, Math.max(1, Math.round(durationSec * 20)), {
      amplifier: Math.max(0, Math.round(amplifier)),
      showParticles: false,
    });
  } catch {
    // 非対応エフェクトでも処理を止めない
  }
}

function applyBurnSafe(entity, seconds) {
  if (!entity || !entity.isValid() || isVfxEntity(entity) || seconds <= 0) return;
  try {
    entity.setOnFire(seconds, true);
  } catch {
    // 無視
  }
}

function healEntityHp(entity, amount) {
  if (!entity || !entity.isValid() || isVfxEntity(entity) || amount <= 0) return;
  try {
    const hp = entity.getComponent("minecraft:health");
    if (hp && typeof hp.currentValue === "number" && typeof hp.effectiveMax === "number") {
      hp.setCurrentValue(Math.min(hp.effectiveMax, hp.currentValue + amount));
      return;
    }
  } catch {
    // フォールバック
  }
  applyEffectSafe(entity, "instant_health", 0.1, 0);
}

function applyImpulseSafe(entity, dirX, dirZ, strengthH, strengthV) {
  if (!entity || !entity.isValid() || isVfxEntity(entity)) return;
  const len = Math.hypot(dirX, dirZ);
  const nx = len > 0.001 ? dirX / len : 0;
  const nz = len > 0.001 ? dirZ / len : 0;
  try {
    entity.applyKnockback(nx, nz, strengthH, strengthV);
  } catch {
    // ノックバック非対応エンティティは無視
  }
}

function pullTowardPoint(target, center, strengthH, liftV) {
  if (!target || !target.isValid() || isVfxEntity(target)) return;
  const dx = center.x - target.location.x;
  const dz = center.z - target.location.z;
  const dist = Math.hypot(dx, dz);
  if (dist < 0.35) {
    if (liftV > 0) applyImpulseSafe(target, 0, 0, 0, liftV);
    return;
  }
  applyImpulseSafe(target, dx, dz, Math.min(strengthH, dist * 0.55), liftV);
}

function playSoundSafe(dim, soundId, loc, volume = 0.8, pitch = 1.0) {
  try {
    dim.playSound(soundId, loc, { volume, pitch });
  } catch {
    // 未対応サウンドでも処理を止めない
  }
}

/**
 * 属性ごとの既存マイクラ効果音セット（charge / skillCast / ultRelease / hit / swing）を再生します
 */
function playElementSound(dim, element, phase, loc, volScale = 1.0) {
  const pack = ELEMENT_SOUNDS[element];
  if (!pack) return;
  const entries = pack[phase];
  if (!entries) return;
  for (const [soundId, volume, pitch] of entries) {
    playSoundSafe(dim, soundId, loc, volume * volScale, pitch);
  }
}

/**
 * 一部ウルト中だけ自動で3人称視点へ切り替え、終了時は必ず元の視点へ戻します
 */
function setThirdPersonCamera(player, enabled) {
  if (!player || !player.isValid()) return;
  if (enabled) {
    cameraOverridePlayers.add(player.id);
    try {
      player.runCommandAsync("camera @s set minecraft:third_person").catch(() => {});
    } catch {
      // 未対応環境ではそのまま継続
    }
  } else if (cameraOverridePlayers.has(player.id)) {
    cameraOverridePlayers.delete(player.id);
    try {
      player.runCommandAsync("camera @s clear").catch(() => {});
    } catch {
      // 無視
    }
  }
}

function recordAttacker(target, attacker) {
  if (
    !target ||
    !attacker ||
    target.typeId !== "minecraft:player" ||
    attacker.typeId !== "minecraft:player" ||
    target.id === attacker.id
  ) {
    return;
  }
  lastAttackerMap.set(target.id, { attackerId: attacker.id, at: Date.now() });
  if (attacker && attacker.typeId === "minecraft:player") {
    lastDealtDamageAtMap.set(attacker.id, Date.now());
  }
}

function fullHealPlayer(player) {
  if (!player || !player.isValid()) return;
  try {
    const hp = player.getComponent("minecraft:health");
    if (hp) {
      if (typeof hp.resetToMaxValue === "function") {
        hp.resetToMaxValue();
        return;
      }
      if (typeof hp.effectiveMax === "number") {
        hp.setCurrentValue(hp.effectiveMax);
        return;
      }
    }
  } catch {
    // フォールバック
  }
  applyEffectSafe(player, "instant_health", 0.2, 10);
}

function formatHpSummary(curHp, maxHp) {
  const safeMax = Math.max(1, Math.round(maxHp));
  const safeCur = Math.max(0, Math.min(safeMax, curHp));
  const curHpInt = Math.round(safeCur * 10) / 10;
  const curHpText = Number.isInteger(curHpInt) ? String(curHpInt) : (Math.round(safeCur * 2) / 2).toFixed(1);
  const curHearts = (Math.round(safeCur) / 2).toFixed(1).replace(/\\.0$/, "");
  const maxHearts = (safeMax / 2).toFixed(1).replace(/\\.0$/, "");
  return {
    hearts: "♥ " + curHearts + "/" + maxHearts,
    hp: curHpText + "/" + safeMax + " HP",
  };
}

function applyDamageSafe(target, amount, attacker) {
  if (!target || !target.isValid() || isVfxEntity(target) || amount <= 0) return;
  interruptSneakHeal(target);
  interruptSneakHeal(attacker);
  recordAttacker(target, attacker);
  try {
    target.applyDamage(amount, {
      damagingEntity: attacker,
      cause: "entityAttack",
    });
  } catch {
    // 無視
  }
  registerComboHit(attacker, target, false);
}

// PvPキル時：先にキルした側の残り体力（回復前）を記録して敗者へ通知し、勝者の体力を満タン＋スキルCT即回復！
world.afterEvents.entityDie.subscribe((ev) => {
  const victim = ev.deadEntity;
  if (!victim) return;
  if (victim.typeId === "minecraft:armor_stand") {
    const snap = protectedStandMap.get(victim.id);
    if (snap) {
      protectedStandMap.delete(victim.id);
      system.run(() => {
        restoreArmorStandFromSnapshot(snap);
      });
    }
    return;
  }
  if (victim.typeId !== "minecraft:player") return;

  const isLobbyReturn = lobbyReturnKillIds.delete(victim.id);
  lobbyReturnMap.delete(victim.id);
  const victimStreak = killStreakMap.get(victim.id) ?? 0;
  sneakHoldStepsMap.delete(victim.id);
  comboMap.delete(victim.id);
  killStreakMap.delete(victim.id);
  mistHistoryMap.delete(victim.id);
  const lastHitAt = lastDealtDamageAtMap.get(victim.id) ?? 0;
  lastDealtDamageAtMap.delete(victim.id);
  if (isLobbyReturn) {
    pendingResetOnSpawn.add(victim.id);
    performLobbyReset(victim, false);
    try {
      victim.sendMessage(tr(getPlayerLang(victim), "lobbyDoneMsg"));
    } catch {
      // 無視
    }
    return;
  }
  // キルされた側にも毎回30コイン付与（直近10秒以内に攻撃していたら善戦ボーナス表記）
  const vLang = getPlayerLang(victim);
  grantCoins(victim, 30, tr(vLang, Date.now() - lastHitAt <= 10000 ? "reasonGoodFight" : "reasonJoin"));
  // 死亡したら役職タグは残したまま武器・スキル回収、lobby付与、1v1/pvp解除（リスポーン時にも再適用）
  pendingResetOnSpawn.add(victim.id);
  performLobbyReset(victim, false);
  let killer = null;
  const direct = ev.damageSource && ev.damageSource.damagingEntity;
  if (direct && direct.typeId === "minecraft:player" && direct.id !== victim.id && direct.isValid()) {
    killer = direct;
  } else {
    const rec = lastAttackerMap.get(victim.id);
    if (rec && Date.now() - rec.at <= 10000) {
      for (const p of world.getAllPlayers()) {
        if (p.id === rec.attackerId && p.id !== victim.id && p.isValid()) {
          killer = p;
          break;
        }
      }
    }
  }
  lastAttackerMap.delete(victim.id);
  if (!killer) return;

  // 1) 満タン回復の前に「相手の残り体力」を取得して保存！
  let hpInfo = { hearts: "♥ ?/?", hp: "?/? HP" };
  try {
    const killerHp = killer.getComponent("minecraft:health");
    if (killerHp && typeof killerHp.currentValue === "number" && typeof killerHp.effectiveMax === "number") {
      hpInfo = formatHpSummary(killerHp.currentValue, killerHp.effectiveMax);
    }
  } catch {
    // 無視
  }

  // 2) キルされた側へ相手の残り体力（回復前）をチャット＋リスポーン時アクションバーで通知！
  const victimNotice =
    "§c[キル情報] §f" + killer.name + " §7の残り体力（回復前）: §c§l" + hpInfo.hearts + " §7(" + hpInfo.hp + ")";
  pendingKillerHpNoticeMap.set(victim.id, { text: victimNotice, at: Date.now() });
  try {
    victim.sendMessage(victimNotice);
  } catch {
    // 無視
  }

  // 3) キルした側の体力を満タンに回復＆連勝演出＆スキルCT即リセット・奥義CT30%短縮！
  fullHealPlayer(killer);
  const streak = (killStreakMap.get(killer.id) ?? 0) + 1;
  killStreakMap.set(killer.id, streak);

  // パッシブ：勝者の余韻（吸収・再生）／瞬足の呼吸（スピードII）
  const vampLv = getEquippedPassiveLevel(killer, "vampiric_edge");
  if (vampLv > 0) {
    applyEffectSafe(killer, "absorption", vampLv === 1 ? 1.5 : vampLv === 2 ? 2.5 : vampLv === 3 ? 3.0 : 4.0, 0);
    if (vampLv >= 3) applyEffectSafe(killer, "regeneration", vampLv >= 4 ? 2.5 : 1.5, 0);
  }
  const qsLv = getEquippedPassiveLevel(killer, "quick_step");
  if (qsLv > 0) {
    applyEffectSafe(killer, "speed", 1.4 + qsLv * 0.6, 1);
  }

  // 4) コイン付与（基本100＋連勝ボーナス＋賞金首撃破ボーナス！）
  const streakCoinBonus = streak >= 5 ? 120 : streak === 4 ? 90 : streak === 3 ? 60 : streak === 2 ? 30 : 0;
  const bountyBonus = victimStreak >= 3 ? 150 : 0;
  const kLang = getPlayerLang(killer);
  const earnedCoins = grantCoins(
    killer,
    100 + streakCoinBonus + bountyBonus,
    tr(
      kLang,
      bountyBonus > 0 ? "reasonKillBounty" : streakCoinBonus > 0 ? "reasonKillStreak" : "reasonKill"
    )
  );

  // 5) 累計キル加算＆ランクアップ判定！
  const prevKills = getScore(killer, "ec_kills");
  const prevRank = getRankTierForKills(prevKills);
  const newKills = prevKills + 1;
  setScore(killer, "ec_kills", newKills);
  const newRank = getRankTierForKills(newKills);
  const rankedUp = newRank.id !== prevRank.id;

  // 50/100/500/1000キル到達時に自動で解放＆祝福演出！
  syncKillUnlocks(killer, true);
  applyPlayerNameTag(killer, newKills);
  updateAllKillRankingEntities();

  const killerRoleTag = activeRoleMap.get(killer.id);
  if (killerRoleTag && ROLE_CONFIG[killerRoleTag]) {
    const kRole = ROLE_CONFIG[killerRoleTag];
    const kSkillKey = killer.id + ":" + kRole.skillId;
    cooldownMap.delete(kSkillKey);
    cooldownActiveKeys.delete(kSkillKey);
    const kUltKey = killer.id + ":" + kRole.ultId;
    const ultReadyAt = cooldownMap.get(kUltKey) ?? 0;
    const remainUlt = ultReadyAt - Date.now();
    if (remainUlt > 0) {
      cooldownMap.set(kUltKey, Date.now() + Math.round(remainUlt * 0.7));
    }
  }

  const streakLabel =
    streak >= 5
      ? tr(kLang, "streak5", { n: streak })
      : streak === 4
      ? "§d§lMEGA KILL!"
      : streak === 3
      ? "§c§lTRIPLE KILL!"
      : streak === 2
      ? "§6§lDOUBLE KILL!"
      : "";

  const killerMsg = tr(kLang, "killMsg", { victim: victim.name, coins: earnedCoins });
  setHeldActionBar(killer, killerMsg, 3200, 4);
  try {
    killer.sendMessage(streakLabel ? streakLabel + " §r" + killerMsg : killerMsg);
    if (bountyBonus > 0) {
      for (const p of world.getAllPlayers()) {
        if (!p || !p.isValid()) continue;
        try {
          p.sendMessage(
            tr(getPlayerLang(p), "bountyClaim", {
              killer: killer.name,
              victim: victim.name,
              bounty: bountyBonus,
            })
          );
        } catch {}
      }
    } else if (streak === 3) {
      for (const p of world.getAllPlayers()) {
        if (!p || !p.isValid()) continue;
        try {
          p.sendMessage(tr(getPlayerLang(p), "bountyStart", { killer: killer.name }));
        } catch {}
      }
    }
    if (rankedUp) {
      const rLoc = localizeRank(newRank, kLang);
      const fxLoc = KILL_FX_I18N[newRank.killFx]?.[kLang] || newRank.killName;
      killer.sendMessage(tr(kLang, "rankUpMsg", { tag: rLoc.tag, fx: fxLoc }));
      killer.onScreenDisplay.setTitle(tr(kLang, "rankUpTitle", { tag: rLoc.tag }), {
        subtitle: tr(kLang, "rankUpSub", { fx: fxLoc }),
        fadeInDuration: 3,
        stayDuration: 34,
        fadeOutDuration: 12,
      });
    } else if (streakLabel) {
      killer.onScreenDisplay.setTitle(streakLabel, {
        subtitle: tr(kLang, "streakSub", { victim: victim.name, coins: earnedCoins }),
        fadeInDuration: 3,
        stayDuration: 24,
        fadeOutDuration: 10,
      });
    }
  } catch {
    // 無視
  }
  playSoundSafe(killer.dimension, "random.levelup", killer.location, 0.9, rankedUp ? 1.5 : streak >= 2 ? 1.35 : 1.15);
  spawnRankKillEffect(killer, newKills);
});

/**
 * 浮遊中・ジャンプ中でも技が空中へズレないよう、足元の地面Y座標を探します
 */
function findGroundY(dim, x, startY, z, maxDrop = 14) {
  const bx = Math.floor(x);
  const bz = Math.floor(z);
  const baseY = Math.floor(startY);
  try {
    for (let dy = 0; dy <= maxDrop; dy++) {
      const checkY = baseY - dy;
      const block = dim.getBlock({ x: bx, y: checkY, z: bz });
      if (block && !block.isAir && !block.isLiquid) {
        return checkY + 1;
      }
    }
  } catch {
    // 未読み込みチャンクや非対応時は発動時の高さを維持
  }
  return startY;
}

/**
 * 技アイテムを使用したときのメイン処理
 */
world.afterEvents.itemUse.subscribe((ev) => {
  const player = ev.source;
  const item = ev.itemStack;
  if (!player || player.typeId !== "minecraft:player" || !item) return;

  // 元素ガチャの巻物を右クリック → ガチャ＆装備管理メニューUIを開く！
  if (item.typeId === GACHA_SCROLL_ID) {
    system.runTimeout(() => {
      openGachaMenu(player);
    }, 1);
    return;
  }

  // 専用武器を右クリック → スキル・ウルトは発動せず、武器を振って前方範囲を攻撃！
  // ※左クリックでも通常どおり剣の近接攻撃＆追加効果が入ります。
  const weaponRole = WEAPON_ROLE_MAP[item.typeId];
  if (weaponRole) {
    performWeaponSwingAttack(player, weaponRole);
    return;
  }

  const cfg = ABILITY_CONFIG[item.typeId];
  if (!cfg) return; // このアドオンの技アイテム（巻物）でなければ無視

  // 1) すでにウルト待機モーション中なら二重発動を防ぐ
  const useLang = getPlayerLang(player);
  if (castingPlayers.has(player.id)) {
    player.onScreenDisplay.setActionBar(tr(useLang, "hudCasting"));
    return;
  }

  // 2) クールタイムチェック
  const now = Date.now();
  const cdKey = player.id + ":" + item.typeId;
  const readyAt = cooldownMap.get(cdKey) ?? 0;
  if (now < readyAt) {
    const remain = ((readyAt - now) / 1000).toFixed(1);
    player.onScreenDisplay.setActionBar(tr(useLang, "hudCooldown", { name: cfg.displayName, s: remain }));
    return;
  }

  // クールタイム開始（完了通知用にキーを記録）
  cooldownMap.set(cdKey, now + cfg.cooldownSec * 1000);
  cooldownActiveKeys.add(cdKey);

  // 発動時の基準座標・プレイヤーの正確な水平向き（yaw）を取得
  // ※浮遊するウルトやジャンプ中でも技が地上から出て敵へ確実に当たるよう、地面のY座標を記録します！
  const dim = player.dimension;
  let groundY = findGroundY(dim, player.location.x, player.location.y, player.location.z, 14);
  let origin = {
    x: player.location.x,
    y: groundY,
    z: player.location.z,
  };
  let aim = getPlayerForwardAndYaw(player);
  let yawDeg = aim.yawDeg;
  let forward = aim.forward;
  let right = aim.right;

  // 紫電の槍など「最初から離れて出るウルト」は、待機中も術者の前方に固定出現させる
  const detachedStart = cfg.isUlt && !cfg.followCasterDuringCharge && cfg.chargeOffsetForward > 0;
  if (detachedStart) {
    const detX = origin.x + forward.x * cfg.chargeOffsetForward;
    const detZ = origin.z + forward.z * cfg.chargeOffsetForward;
    origin = {
      x: detX,
      y: findGroundY(dim, detX, groundY + 2.0, detZ, 14),
      z: detZ,
    };
  }

  // 3) 3Dモデルエンティティを初期向き付きで召喚し、正確なyawで「正面(-Z)」を自分の向きへ固定！
  const vfxEntity = spawnVfxEntity(dim, cfg.entityId, origin, yawDeg);

  // ウルトはPvPで逃げ切られにくいよう発動待ち時間を少し短縮（0.6〜1.3秒に最適化）
  // 通常スキルは1ティック待機で向きを完全同期してからアニメ＆当たり判定を同時に開始！
  const chargeTicks = cfg.isUlt
    ? Math.max(12, Math.min(Math.round(cfg.castTimeSec * 20 * 0.72), 26))
    : 1;
  const activeTicks = Math.max(1, Math.round(cfg.activeDurationSec * 20));

  // ウルトの発動準備中（chargeTicks）だけジャンプを無効化し、準備終了と同時に解除！
  // （通常スキルは準備時間がないためジャンプ禁止をかけません）
  const lockedForCharge = cfg.isUlt && chargeTicks > 1;
  let chargeJumpReleased = !lockedForCharge;
  if (lockedForCharge) {
    lockPlayerJump(player, true, chargeTicks + 4);
    system.runTimeout(() => {
      if (!chargeJumpReleased && player.isValid() && !castingPlayers.has(player.id)) {
        chargeJumpReleased = true;
        lockPlayerJump(player, false, 0);
      }
    }, chargeTicks + 4);
  }
  system.runTimeout(() => {
    if (player.isValid() && !castingPlayers.has(player.id)) {
      setThirdPersonCamera(player, false);
    }
  }, chargeTicks + activeTicks + 12);

  // 発動時の自分自身への反動（画面揺れ＆鈍足）を即適用！
  applySelfCastFeedback(player, cfg, false);

  // 自分自身の体術アニメーション＆属性効果音＆一部ウルト演出（浮遊／3人称カメラ）を再生！
  if (cfg.isUlt) {
    castingPlayers.add(player.id);
    playPlayerAnim(player, "animation.elemental_player." + cfg.element + "_ult_charge", 0.14);
    playElementSound(dim, cfg.element, "charge", origin, 1.0);
    const cine = ULT_CINEMATIC[cfg.element];
    if (cine) {
      if (cine.thirdPerson) {
        setThirdPersonCamera(player, true);
      }
      if (cine.levitateSec > 0) {
        applyEffectSafe(player, "levitation", cine.levitateSec, cine.levitateAmp);
        if (cine.safeFallSec > 0) {
          applyEffectSafe(player, "slow_falling", cine.safeFallSec, 0);
        }
      }
    }
    vfxEntity.triggerEvent("elemental:start_charge");
    broadcastUltAlert(player, cfg);
    setHeldActionBar(
      player,
      "§6§l≪ " + cfg.displayName + " ≫ §e" + cfg.mechanicLabel + " 準備中…",
      1400,
      3
    );
  } else {
    playPlayerAnim(player, "animation.elemental_player." + cfg.element + "_skill", 0.14);
    playElementSound(dim, cfg.element, "skillCast", origin, 1.0);
    const ssLv = getEquippedPassiveLevel(player, "swift_start");
    if (ssLv > 0) {
      applyEffectSafe(player, "speed", 0.6 + ssLv * 0.4, 0);
    }
    setHeldActionBar(
      player,
      "§f[" + cfg.displayName + "] §e" + cfg.mechanicLabel,
      900,
      1
    );
  }

  let tick = 0;
  let releaseEffectsDone = false;
  let finalBurstDone = false;
  let rangedState = null;
  let lastEruptStep = -1;
  let lastPulseStep = -1;

  // 各技の多段・往復・連鎖用トラッキング
  const hitEntityIds = new Set();
  const secondaryHitIds = new Set();
  const multiHitCounts = new Map();
  const lastHitTickMap = new Map();
  const stasisLockedPlayers = new Map();
  let lastDetBx = Math.floor(origin.x);
  let lastDetBz = Math.floor(origin.z);
  let lastDetGroundY = origin.y;
  let lastAlignedX = origin.x;
  let lastAlignedY = origin.y;
  let lastAlignedZ = origin.z;
  let lastAlignedYaw = yawDeg;

  // 4) 毎ティック(0.05秒ごと)の進行ループ
  const runId = system.runInterval(() => {
    tick++;

    // スポーン直後の1〜2ティック目にも向きを再同期して、クライアント側で南を向くズレを防止
    if ((tick === 1 || tick === 2) && vfxEntity.isValid()) {
      alignVfxEntity(vfxEntity, origin, yawDeg);
    }

    // --- フェーズA: 待機モーション中（当たり判定はまだ発生しない） ---
    if (tick <= chargeTicks) {
      if (vfxEntity.isValid() && player.isValid() && (cfg.followCasterDuringCharge || cfg.isUlt)) {
        const pLoc = player.location;
        const pAim = getPlayerForwardAndYaw(player);
        // 浮遊して上昇しても高さ(Y)は地面に固定し、段差から降りた場合のみ低い地面へ合わせる！
        if (pLoc.y < groundY - 0.5) {
          groundY = findGroundY(dim, pLoc.x, pLoc.y, pLoc.z, 14);
        }
        yawDeg = pAim.yawDeg;
        forward = pAim.forward;
        right = pAim.right;
        if (cfg.followCasterDuringCharge) {
          origin = { x: pLoc.x, y: groundY, z: pLoc.z };
        } else {
          // 前方固定出現のウルトも、発射直前までプレイヤーの向きへ追従（同じブロック列ではfindGroundYを再実行しない）
          const detX = pLoc.x + forward.x * cfg.chargeOffsetForward;
          const detZ = pLoc.z + forward.z * cfg.chargeOffsetForward;
          const detBx = Math.floor(detX);
          const detBz = Math.floor(detZ);
          if (detBx !== lastDetBx || detBz !== lastDetBz) {
            lastDetBx = detBx;
            lastDetBz = detBz;
            lastDetGroundY = findGroundY(dim, detX, Math.min(pLoc.y, groundY + 1.5) + 2.0, detZ, 14);
          }
          origin = { x: detX, y: lastDetGroundY, z: detZ };
        }
        if (
          Math.abs(origin.x - lastAlignedX) > 0.05 ||
          Math.abs(origin.y - lastAlignedY) > 0.05 ||
          Math.abs(origin.z - lastAlignedZ) > 0.05 ||
          Math.abs(yawDeg - lastAlignedYaw) > 0.8
        ) {
          lastAlignedX = origin.x;
          lastAlignedY = origin.y;
          lastAlignedZ = origin.z;
          lastAlignedYaw = yawDeg;
          alignVfxEntity(vfxEntity, origin, yawDeg);
        }
      }
      if (tick === chargeTicks) {
        castingPlayers.delete(player.id);
        // 発動準備が終わった瞬間に術者のジャンプ禁止を即解除！
        if (!chargeJumpReleased && player.isValid()) {
          chargeJumpReleased = true;
          lockPlayerJump(player, false, 0);
        }
        if (player.isValid()) {
          // 発射直前の向きと座標を必ず最新化して、正面方向と3Dモデルの向きを完全一致させる！
          const pLoc = player.location;
          groundY = findGroundY(dim, pLoc.x, Math.min(pLoc.y, groundY + 1.5), pLoc.z, 14);
          aim = getPlayerForwardAndYaw(player);
          yawDeg = aim.yawDeg;
          forward = aim.forward;
          right = aim.right;
          if (detachedStart) {
            const detX = pLoc.x + forward.x * cfg.chargeOffsetForward;
            const detZ = pLoc.z + forward.z * cfg.chargeOffsetForward;
            origin = {
              x: detX,
              y: findGroundY(dim, detX, groundY + 2.0, detZ, 14),
              z: detZ,
            };
          } else {
            origin = {
              x: pLoc.x,
              y: groundY,
              z: pLoc.z,
            };
          }
          if (cfg.isUlt) {
            playPlayerAnim(player, "animation.elemental_player." + cfg.element + "_ult_release", 0.16);
            playElementSound(dim, cfg.element, "ultRelease", origin, 1.0);
            spawnUltReleaseRing(dim, origin, cfg.particleId);
          }
          applySelfCastFeedback(player, cfg, true);
        }
        if (vfxEntity.isValid()) {
          alignVfxEntity(vfxEntity, origin, yawDeg);
          if (cfg.particleId && cfg.particleCount > 0) {
            for (let i = 0; i < cfg.particleCount; i++) {
              try {
                dim.spawnParticle(cfg.particleId, {
                  x: origin.x + forward.x * 1.4,
                  y: origin.y + 1.2,
                  z: origin.z + forward.z * 1.4,
                });
              } catch {
                // 無視
              }
            }
          }
          vfxEntity.triggerEvent("elemental:start_release");
        }
        setHeldActionBar(
          player,
          "§f§l" + cfg.displayName + "！ §7(" + cfg.mechanicLabel + ")",
          1100,
          cfg.isUlt ? 3 : 1
        );
      }
      return;
    }

    // --- フェーズB: 各技固有の個性的なメカニクス実行 ---
    const activeStep = tick - chargeTicks;
    const progress = Math.min(1, activeStep / activeTicks);
    const eased = easeOutCubic(progress);
    const mech = cfg.mechanic;

    // 発動中も位置・向きを固定（陽炎の双竜飛行の翼だけは飛行処理内で移動と一緒に1回だけ更新して負荷軽減！）
    if (vfxEntity.isValid() && mech !== "dragon_dance_flight") {
      if (activeStep === 1 || activeStep === 3 || (mech !== "eclipse_stasis" && activeStep % 4 === 0)) {
        alignVfxEntity(vfxEntity, origin, yawDeg);
      }
    }

    // 発動開始時の術者自身への移動・バフ（1回のみ）
    if (!releaseEffectsDone && player.isValid()) {
      releaseEffectsDone = true;
      if (mech === "dash_cross") {
        // 火スキル：前方へ鋭く踏み込む
        applyImpulseSafe(player, forward.x, forward.z, 1.35, 0.16);
      } else if (mech === "tsunami_push") {
        // 水ウルト：波と一緒に攻める加速バフ
        applyEffectSafe(player, "speed", 3.5, 1);
      } else if (mech === "shield_ram") {
        // 土スキル：耐性II＋吸収シールドで鉄壁突進
        applyEffectSafe(player, "resistance", 2.5, 1);
        applyEffectSafe(player, "absorption", 3.0, 0);
      } else if (mech === "boomerang_return") {
        // 風スキル：軽快な跳躍＋加速
        applyEffectSafe(player, "speed", 2.5, 1);
        applyEffectSafe(player, "jump_boost", 2.5, 1);
      } else if (mech === "sand_blind_retreat") {
        // 砂スキル：撃った瞬間に後方へバックステップ離脱！
        applyImpulseSafe(player, -forward.x, -forward.z, 1.45, 0.34);
        applyEffectSafe(player, "speed", 2.2, 0);
      } else if (mech === "iron_crush") {
        // 鋼鉄ウルト：挟み潰し中は耐性IIIアーマー
        applyEffectSafe(player, "resistance", 2.5, 2);
      } else if (mech === "dragon_dance_flight") {
        // 陽炎ウルト：最初は常に浮遊状態（テレポートなし）で滑空し、最後の急降下で地面へ叩きつける！
        applyEffectSafe(player, "fire_resistance", cfg.activeDurationSec + 1.0, 0);
        applyEffectSafe(player, "levitation", Math.max(0.8, cfg.activeDurationSec * 0.84), 0);
        applyEffectSafe(player, "speed", Math.max(0.8, cfg.activeDurationSec * 0.84), 1);
        try { player.removeEffect("slowness"); } catch {}
        try { player.removeEffect("slow_falling"); } catch {}
      } else if (mech === "eclipse_stasis") {
        // 星霜ウルト：発動開始時に術者へ超加速を1回だけ付与（毎秒再付与しない）
        applyEffectSafe(player, "speed", Math.max(1.5, cfg.activeDurationSec * 0.9), 2);
        applyEffectSafe(player, "jump_boost", Math.max(1.5, cfg.activeDurationSec * 0.9), 1);
      } else if (mech === "fog_of_lost_souls") {
        // 霧影ウルト：透明・暗視・加速を開始時に1回だけ付与
        applyEffectSafe(player, "invisibility", cfg.activeDurationSec, 0);
        applyEffectSafe(player, "night_vision", cfg.activeDurationSec + 1.5, 0);
        applyEffectSafe(player, "speed", cfg.activeDurationSec, 1);
      }
    }

    // 3Dモデルの現在の位置・スケール・アクティブ判定をhitboxTrackから1:1取得
    // ※Bedrockエンティティ座標系では model +X が術者の左手側(-right)に対応
    const tr = sampleHitboxTrack(cfg, progress);
    const left = { x: -right.x, y: 0, z: -right.z };
    const boxCenter = {
      x: origin.x + left.x * tr.x + forward.x * tr.z,
      y: origin.y + tr.y,
      z: origin.z + left.z * tr.x + forward.z * tr.z,
    };
    const activeHitbox =
      typeof tr.w === "number"
        ? {
            width: Math.max(0, tr.w),
            height: Math.max(0, tr.h),
            depth: Math.max(0, tr.d),
          }
        : {
            width: Math.max(0, cfg.hitbox.width * tr.scale),
            height: Math.max(0, cfg.hitbox.height * tr.scale),
            depth: Math.max(0, cfg.hitbox.depth * tr.scale),
          };

    const getTargetsInBox = (center, hitbox, radiusPad = 0.8) => {
      if (!hitbox || hitbox.width <= 0.05 || hitbox.height <= 0.05 || hitbox.depth <= 0.05) {
        return [];
      }
      const searchR = Math.max(hitbox.width, hitbox.depth, hitbox.height) * 0.75 + radiusPad;
      const resultMap = new Map();
      const list = dim.getEntities({
        location: center,
        maxDistance: searchR,
        excludeFamilies: ["elemental_vfx", "inanimate"],
        excludeTypes: ["minecraft:item", "minecraft:xp_orb", "minecraft:arrow"],
      });
      for (const target of list) {
        if (!isValidCombatTarget(target, player.id)) continue;
        const tc = { x: target.location.x, y: target.location.y + 0.9, z: target.location.z };
        if (isInsideOrientedHitbox(tc, center, forward, right, hitbox)) {
          resultMap.set(target.id, target);
        }
      }
      return Array.from(resultMap.values());
    };

    // ----- 1. 火・スキル：踏み込み突進＋2連X斬り・炎上 -----
    if (mech === "dash_cross") {
      if (tr.active) {
        const isCrossPhase = progress >= 0.38;
        const usedSet = isCrossPhase ? secondaryHitIds : hitEntityIds;
        for (const target of getTargetsInBox(boxCenter, activeHitbox)) {
          if (usedSet.has(target.id)) continue;
          usedSet.add(target.id);
          applyDamageSafe(target, isCrossPhase ? Math.ceil(cfg.damage * 1.2) : cfg.damage, player);
          applyBurnSafe(target, 4);
          applyImpulseSafe(target, forward.x, forward.z, cfg.knockbackH * (isCrossPhase ? 1.15 : 0.6), cfg.knockbackV);
          playElementSound(dim, cfg.element, "hit", target.location, isCrossPhase ? 1.1 : 0.85);
        }
      }
    }
    // ----- 2. 火・ウルト：螺旋3連続炎上＋終点爆発 -----
    else if (mech === "fire_helix_dragon") {
      if (tr.active) {
        for (const target of getTargetsInBox(boxCenter, activeHitbox)) {
          const hits = multiHitCounts.get(target.id) ?? 0;
          const lastTick = lastHitTickMap.get(target.id) ?? -99;
          if (hits >= 3 || activeStep - lastTick < 6) continue;
          multiHitCounts.set(target.id, hits + 1);
          lastHitTickMap.set(target.id, activeStep);
          applyDamageSafe(target, cfg.damage, player);
          applyBurnSafe(target, 6);
          applyImpulseSafe(target, forward.x, forward.z, cfg.knockbackH * 0.65, 0.32);
        }
      }
      if (!finalBurstDone && progress >= 0.85) {
        finalBurstDone = true;
        playSoundSafe(dim, "random.explode", boxCenter, 0.9, 1.0);
        const blastR = Math.max(activeHitbox.width, activeHitbox.depth) * 0.5 + 1.5;
        const blast = dim.getEntities({ location: boxCenter, maxDistance: blastR, excludeFamilies: ["elemental_vfx", "inanimate"], excludeTypes: ["minecraft:item", "minecraft:xp_orb", "minecraft:arrow"] });
        for (const t of blast) {
          if (!isValidCombatTarget(t, player.id)) continue;
          applyDamageSafe(t, Math.max(4, Math.round(cfg.damage * 0.85)), player);
          applyBurnSafe(t, 5);
          applyImpulseSafe(t, t.location.x - boxCenter.x, t.location.z - boxCenter.z, 1.85, 0.68);
        }
      }
    }
    // ----- 3. 水・スキル：周囲から渦の中心へ引き寄せて凍結足止め -----
    else if (mech === "pull_freeze") {
      if (tr.active && activeStep % 3 === 0) {
        const pullR = Math.max(activeHitbox.width, activeHitbox.depth) * 0.5 + 2.0;
        const pullList = dim.getEntities({ location: boxCenter, maxDistance: pullR, excludeFamilies: ["elemental_vfx", "inanimate"], excludeTypes: ["minecraft:item", "minecraft:xp_orb", "minecraft:arrow"] });
        for (const t of pullList) {
          if (!isValidCombatTarget(t, player.id)) continue;
          pullTowardPoint(t, boxCenter, 0.95, 0.1);
        }
      }
      if (tr.active) {
        for (const target of getTargetsInBox(boxCenter, activeHitbox)) {
          if (hitEntityIds.has(target.id)) continue;
          hitEntityIds.add(target.id);
          applyDamageSafe(target, cfg.damage, player);
          pullTowardPoint(target, boxCenter, 0.7, 0.45);
          applyEffectSafe(target, "slowness", 3.5, 3);
          applyEffectSafe(target, "mining_fatigue", 3.0, 1);
          playElementSound(dim, cfg.element, "hit", target.location, 1.0);
        }
      }
    }
    // ----- 4. 水・ウルト：津波壁で最大3回連続押し流し -----
    else if (mech === "tsunami_push") {
      if (tr.active) {
        for (const target of getTargetsInBox(boxCenter, activeHitbox)) {
          const hits = multiHitCounts.get(target.id) ?? 0;
          const lastTick = lastHitTickMap.get(target.id) ?? -99;
          if (hits >= 3 || activeStep - lastTick < 7) continue;
          multiHitCounts.set(target.id, hits + 1);
          lastHitTickMap.set(target.id, activeStep);
          applyDamageSafe(target, cfg.damage, player);
          applyImpulseSafe(target, forward.x, forward.z, cfg.knockbackH * 0.9, 0.35);
          applyEffectSafe(target, "slowness", cfg.effectDurationSec, cfg.effectAmplifier);
        }
      }
    }
    // ----- 5. 土・スキル：耐性シールド突進＋連続押し出し -----
    else if (mech === "shield_ram") {
      if (tr.active) {
        for (const target of getTargetsInBox(boxCenter, activeHitbox)) {
          if (hitEntityIds.has(target.id)) continue;
          hitEntityIds.add(target.id);
          applyDamageSafe(target, cfg.damage, player);
          applyImpulseSafe(target, forward.x, forward.z, cfg.knockbackH * 1.25, 0.42);
          applyEffectSafe(target, "slowness", 2.0, 2);
          playSoundSafe(dim, "mob.irongolem.hit", target.location, 0.9, 0.7);
        }
      }
    }
    // ----- 6. 土・ウルト：高高度打ち上げ＋全方位360°衝撃波 -----
    else if (mech === "meteor_slam") {
      if (tr.active) {
        for (const target of getTargetsInBox(boxCenter, activeHitbox)) {
          if (hitEntityIds.has(target.id)) continue;
          hitEntityIds.add(target.id);
          applyDamageSafe(target, cfg.damage, player);
          applyImpulseSafe(target, forward.x, forward.z, 1.2, 1.28);
          applyEffectSafe(target, "mining_fatigue", 4.0, 2);
          applyEffectSafe(target, "slowness", 3.0, 2);
        }
      }
      if (!finalBurstDone && progress >= 0.35) {
        finalBurstDone = true;
        playSoundSafe(dim, "random.explode", boxCenter, 1.0, 0.65);
        const shockR = Math.max(activeHitbox.width, activeHitbox.depth) * 0.5 + 2.2;
        const shock = dim.getEntities({ location: boxCenter, maxDistance: shockR, excludeFamilies: ["elemental_vfx", "inanimate"], excludeTypes: ["minecraft:item", "minecraft:xp_orb", "minecraft:arrow"] });
        for (const t of shock) {
          if (!isValidCombatTarget(t, player.id)) continue;
          const dx = t.location.x - boxCenter.x;
          const dz = t.location.z - boxCenter.z;
          applyImpulseSafe(t, dx, dz, 2.1, 0.88);
          if (!hitEntityIds.has(t.id)) {
            hitEntityIds.add(t.id);
            applyDamageSafe(t, Math.round(cfg.damage * 0.55), player);
            applyEffectSafe(t, "slowness", 2.5, 1);
          }
        }
      }
    }
    // ----- 7. 風・スキル：行きと帰りの2回ヒット・往復ブーメラン -----
    else if (mech === "boomerang_return") {
      if (tr.active) {
        const returning = progress > 0.5;
        const usedSet = returning ? secondaryHitIds : hitEntityIds;
        for (const target of getTargetsInBox(boxCenter, activeHitbox)) {
          if (usedSet.has(target.id)) continue;
          usedSet.add(target.id);
          applyDamageSafe(target, cfg.damage, player);
          if (returning) {
            // 復路は術者側へ引き戻す！
            pullTowardPoint(target, player.location, 1.35, 0.45);
          } else {
            applyImpulseSafe(target, forward.x, forward.z, cfg.knockbackH, cfg.knockbackV);
          }
          playElementSound(dim, cfg.element, "hit", target.location, returning ? 1.1 : 0.9);
        }
      }
    }
    // ----- 8. 風・ウルト：継続吸引＆空中浮遊ジャングル -----
    else if (mech === "cyclone_vortex") {
      if (tr.active && activeStep % 4 === 0) {
        const swirlR = Math.max(activeHitbox.width, activeHitbox.depth) * 0.5 + 2.5;
        const swirlList = dim.getEntities({ location: boxCenter, maxDistance: swirlR, excludeFamilies: ["elemental_vfx", "inanimate"], excludeTypes: ["minecraft:item", "minecraft:xp_orb", "minecraft:arrow"] });
        for (const t of swirlList) {
          if (!isValidCombatTarget(t, player.id)) continue;
          pullTowardPoint(t, boxCenter, 0.9, 0.42);
        }
      }
      if (tr.active) {
        for (const target of getTargetsInBox(boxCenter, activeHitbox)) {
          const hits = multiHitCounts.get(target.id) ?? 0;
          const lastTick = lastHitTickMap.get(target.id) ?? -99;
          if (hits >= 3 || activeStep - lastTick < 9) continue;
          multiHitCounts.set(target.id, hits + 1);
          lastHitTickMap.set(target.id, activeStep);
          applyDamageSafe(target, cfg.damage, player);
          applyEffectSafe(target, "levitation", 1.8, 1);
          pullTowardPoint(target, boxCenter, 0.6, 0.55);
        }
      }
    }
    // ----- 9. 雷・スキル：連鎖チェインライトニング（周囲2体へ跳躍） -----
    else if (mech === "chain_tesla") {
      if (tr.active) {
        for (const target of getTargetsInBox(boxCenter, activeHitbox)) {
          if (hitEntityIds.has(target.id)) continue;
          hitEntityIds.add(target.id);
          applyDamageSafe(target, cfg.damage, player);
          applyEffectSafe(target, "slowness", 1.6, 3);
          applyEffectSafe(target, "weakness", 2.0, 0);
          playSoundSafe(dim, "ambient.weather.thunder", target.location, 0.6, 1.5);
          // 周囲5.5m以内の敵へ最大2体チェイン連鎖！
          const chainTargets = dim.getEntities({ location: target.location, maxDistance: 5.5, excludeFamilies: ["elemental_vfx", "inanimate"], excludeTypes: ["minecraft:item", "minecraft:xp_orb", "minecraft:arrow"] });
          let jumps = 0;
          for (const chained of chainTargets) {
            if (jumps >= 2) break;
            if (!isValidCombatTarget(chained, player.id) || chained.id === target.id || hitEntityIds.has(chained.id)) continue;
            jumps++;
            hitEntityIds.add(chained.id);
            applyDamageSafe(chained, Math.max(3, Math.round(cfg.damage * 0.7)), player);
            applyEffectSafe(chained, "slowness", 1.4, 3);
            applyEffectSafe(chained, "weakness", 1.6, 0);
            playSoundSafe(dim, "ambient.weather.thunder", chained.location, 0.55, 1.8);
          }
        }
      }
    }
    // ----- 10. 雷・ウルト：3Dモデル軌道と1:1で一致する直線レールガン雷槍 -----
    else if (mech === "railgun_beam") {
      if (tr.active) {
        if (!secondaryHitIds.has("__railgun_sfx")) {
          secondaryHitIds.add("__railgun_sfx");
          playSoundSafe(dim, "ambient.weather.thunder", boxCenter, 1.0, 0.9);
        }
        for (const target of getTargetsInBox(boxCenter, activeHitbox)) {
          if (hitEntityIds.has(target.id)) continue;
          hitEntityIds.add(target.id);
          applyDamageSafe(target, cfg.damage, player);
          applyImpulseSafe(target, forward.x, forward.z, cfg.knockbackH * 1.15, 0.45);
          applyEffectSafe(target, "slowness", 2.0, 3);
        }
      }
    }
    // ----- 11. 溶岩・スキル：4段階の時間差連鎖噴火＋炎上 -----
    else if (mech === "erupt_line") {
      if (tr.active) {
        const stepIdx = Math.min(3, Math.floor(progress * 4));
        if (stepIdx > lastEruptStep) {
          lastEruptStep = stepIdx;
          playSoundSafe(dim, "random.fizz", boxCenter, 0.85, 0.7);
          for (const target of getTargetsInBox(boxCenter, activeHitbox)) {
            applyDamageSafe(target, cfg.damage, player);
            applyBurnSafe(target, 3);
            applyImpulseSafe(target, forward.x, forward.z, 0.65, 0.68);
          }
        }
      }
    }
    // ----- 12. 溶岩・ウルト：火口持続4回脈動＋最後の大噴火 -----
    else if (mech === "caldera_zone") {
      if (tr.active) {
        const pulseIdx = Math.min(3, Math.floor(progress * 4));
        if (pulseIdx > lastPulseStep) {
          lastPulseStep = pulseIdx;
          playSoundSafe(dim, "random.fizz", boxCenter, 0.9, 0.6);
          for (const target of getTargetsInBox(boxCenter, activeHitbox)) {
            applyDamageSafe(target, cfg.damage, player);
            applyBurnSafe(target, 4);
            applyImpulseSafe(target, 0, 0, 0, 0.35);
          }
        }
      }
      if (!finalBurstDone && progress >= 0.82) {
        finalBurstDone = true;
        playSoundSafe(dim, "random.explode", boxCenter, 1.0, 0.75);
        for (const target of getTargetsInBox(boxCenter, activeHitbox)) {
          applyDamageSafe(target, Math.max(4, cfg.damage), player);
          applyBurnSafe(target, 5);
          applyImpulseSafe(target, target.location.x - boxCenter.x, target.location.z - boxCenter.z, 2.2, 0.92);
        }
      }
    }
    // ----- 13. 鋼鉄・スキル：ワイヤーで術者の目の前へ引き戻し -----
    else if (mech === "grapple_pull") {
      if (tr.active) {
        for (const target of getTargetsInBox(boxCenter, activeHitbox)) {
          if (hitEntityIds.has(target.id)) continue;
          hitEntityIds.add(target.id);
          applyDamageSafe(target, cfg.damage, player);
          const pullSpot = {
            x: player.location.x + forward.x * 1.6,
            y: player.location.y,
            z: player.location.z + forward.z * 1.6,
          };
          pullTowardPoint(target, pullSpot, 2.2, 0.32);
          applyEffectSafe(target, "slowness", 2.2, 2);
          playSoundSafe(dim, "random.anvil_use", target.location, 0.7, 1.4);
        }
      }
    }
    // ----- 14. 鋼鉄・ウルト：左右の巨壁で中央へ挟み潰し＋重拘束 -----
    else if (mech === "iron_crush") {
      if (tr.active) {
        if (progress >= 0.15 && progress <= 0.6 && activeStep % 4 === 0) {
          for (const target of getTargetsInBox(boxCenter, activeHitbox)) {
            // 中央ライン（forward軸）へ向かって横方向に挟み潰す
            const dx = target.location.x - boxCenter.x;
            const dz = target.location.z - boxCenter.z;
            const sideOffset = dx * right.x + dz * right.z;
            if (Math.abs(sideOffset) > 0.25) {
              const sign = sideOffset > 0 ? -1 : 1;
              applyImpulseSafe(target, right.x * sign, right.z * sign, 1.15, 0.12);
            }
          }
        }
        for (const target of getTargetsInBox(boxCenter, activeHitbox)) {
          if (hitEntityIds.has(target.id)) continue;
          hitEntityIds.add(target.id);
          applyDamageSafe(target, cfg.damage, player);
          applyEffectSafe(target, "slowness", 3.5, 3);
          applyEffectSafe(target, "weakness", 3.5, 1);
          playSoundSafe(dim, "random.anvil_land", boxCenter, 0.9, 0.8);
        }
      }
    }
    // ----- 15. 血潮・スキル：吸血ドレイン（+3HP回復）＋衰弱 -----
    else if (mech === "lifesteal_tendril") {
      if (tr.active) {
        for (const target of getTargetsInBox(boxCenter, activeHitbox)) {
          if (hitEntityIds.has(target.id)) continue;
          hitEntityIds.add(target.id);
          applyDamageSafe(target, cfg.damage, player);
          applyEffectSafe(target, "wither", 3.0, 0);
          applyEffectSafe(target, "weakness", 3.0, 0);
          applyImpulseSafe(target, forward.x, forward.z, cfg.knockbackH * 0.65, 0.25);
          healEntityHp(player, 3);
          playSoundSafe(dim, "random.drink", player.location, 0.65, 1.4);
        }
      }
    }
    // ----- 16. 血潮・ウルト：傀儡引き寄せ浮かせ＋大量吸血（+4HP/体） -----
    else if (mech === "blood_puppet") {
      if (tr.active) {
        for (const target of getTargetsInBox(boxCenter, activeHitbox)) {
          if (hitEntityIds.has(target.id)) continue;
          hitEntityIds.add(target.id);
          applyDamageSafe(target, cfg.damage, player);
          pullTowardPoint(target, boxCenter, 1.25, 0.72);
          applyEffectSafe(target, "wither", 4.0, 1);
          applyEffectSafe(target, "weakness", 4.0, 1);
          applyEffectSafe(target, "blindness", 0.8, 0);
          healEntityHp(player, 4);
          playSoundSafe(dim, "mob.wither.shoot", target.location, 0.7, 0.9);
        }
      }
    }
    // ----- 17. 砂塵・スキル：後方離脱しながら盲目煙幕 -----
    else if (mech === "sand_blind_retreat") {
      if (tr.active) {
        for (const target of getTargetsInBox(boxCenter, activeHitbox)) {
          if (hitEntityIds.has(target.id)) continue;
          hitEntityIds.add(target.id);
          applyDamageSafe(target, cfg.damage, player);
          applyEffectSafe(target, "blindness", 1.2, 0);
          applyEffectSafe(target, "slowness", 2.0, 0);
          applyImpulseSafe(target, forward.x, forward.z, cfg.knockbackH, cfg.knockbackV);
          playElementSound(dim, cfg.element, "hit", target.location, 1.0);
        }
      }
    }
    // ----- 18. 砂塵・ウルト：旋回砂嵐（接線方向へ振り回す＋控えめな盲目） -----
    else if (mech === "sandstorm_disorient") {
      if (tr.active) {
        for (const target of getTargetsInBox(boxCenter, activeHitbox)) {
          const hits = multiHitCounts.get(target.id) ?? 0;
          const lastTick = lastHitTickMap.get(target.id) ?? -99;
          if (hits >= 3 || activeStep - lastTick < 8) continue;
          multiHitCounts.set(target.id, hits + 1);
          lastHitTickMap.set(target.id, activeStep);
          applyDamageSafe(target, cfg.damage, player);
          if (hits === 0) {
            applyEffectSafe(target, "blindness", 1.2, 0);
          }
          applyEffectSafe(target, "slowness", 1.5, 0);
          // 中心からの接線方向へぐるぐる振り回す！
          const dx = target.location.x - boxCenter.x;
          const dz = target.location.z - boxCenter.z;
          applyImpulseSafe(target, -dz, dx, 1.35, 0.42);
        }
      }
    }
    // ----- 19. 翠蔦・スキル：完全足止め（根縛＆ジャンプ封じ）＋毒＋自分再生 -----
    else if (mech === "root_snare") {
      if (tr.active) {
        for (const target of getTargetsInBox(boxCenter, activeHitbox)) {
          if (hitEntityIds.has(target.id)) continue;
          hitEntityIds.add(target.id);
          applyDamageSafe(target, cfg.damage, player);
          applyEffectSafe(target, "poison", 2.0, 0);
          applyEffectSafe(target, "slowness", 1.5, 2);
          if (target.typeId === "minecraft:player") {
            lockPlayerJump(target, true, 16);
            system.runTimeout(() => {
              if (target.isValid() && !castingPlayers.has(target.id)) {
                lockPlayerJump(target, false, 0);
              }
            }, 16);
          }
          applyEffectSafe(player, "regeneration", 2.0, 0);
          playElementSound(dim, cfg.element, "hit", target.location, 1.0);
        }
      }
    }
    // ----- 20. 翠蔦・ウルト：逃走阻止の巨根檻＋聖域再生 -----
    else if (mech === "sanctuary_cage") {
      if (tr.active) {
        if (activeStep % 4 === 0) {
          const cageRadius = Math.max(2.0, activeHitbox.width * 0.5);
          const insideList = dim.getEntities({ location: boxCenter, maxDistance: cageRadius + 0.8, excludeFamilies: ["elemental_vfx", "inanimate"], excludeTypes: ["minecraft:item", "minecraft:xp_orb", "minecraft:arrow"] });
          for (const t of insideList) {
            if (!isValidCombatTarget(t, player.id)) continue;
            const dist = Math.hypot(t.location.x - boxCenter.x, t.location.z - boxCenter.z);
            if (dist >= cageRadius * 0.65) {
              pullTowardPoint(t, boxCenter, 0.8, 0.1);
            }
          }
          if (player.isValid()) {
            const pDist = Math.hypot(player.location.x - boxCenter.x, player.location.z - boxCenter.z);
            if (pDist <= cageRadius + 2.5) {
              applyEffectSafe(player, "regeneration", 1.2, 0);
              applyEffectSafe(player, "resistance", 1.2, 0);
            }
          }
        }
        const pulseIdx = Math.min(3, Math.floor(progress * 4));
        if (pulseIdx > lastPulseStep) {
          lastPulseStep = pulseIdx;
          for (const target of getTargetsInBox(boxCenter, activeHitbox)) {
            applyDamageSafe(target, cfg.damage, player);
            applyEffectSafe(target, "poison", 2.5, 0);
            applyEffectSafe(target, "slowness", 1.4, 1);
          }
        }
      }
    }
    // ----- 21. 霧影・スキル：HP・位置・目線を3秒前に戻す時間逆行 -----
    else if (mech === "phantom_blink") {
      if (!secondaryHitIds.has("__mist_blink")) {
        secondaryHitIds.add("__mist_blink");
        const nowRewind = Date.now();
        const snap = getMistRewindSnapshot(player, nowRewind);
        if (!snap) {
          setHeldActionBar(player, "§7✦ 3秒前の記録を準備中…", 1000, 2);
          try { player.playSound("note.bass", { volume: 0.5, pitch: 0.9 }); } catch {}
        } else {
          const departLoc = { x: player.location.x, y: player.location.y, z: player.location.z };
          let curHpText = "?";
          let nextHpText = "?";
          let curHpComp = null;
          try {
            curHpComp = player.getComponent("minecraft:health");
            if (curHpComp && typeof curHpComp.currentValue === "number") {
              curHpText = (Math.round(curHpComp.currentValue * 2) / 2).toFixed(1).replace(/\\.0$/, "");
            }
          } catch {}
          spawnCircleParticles(dim, departLoc, 1.3, 10, "minecraft:basic_smoke_particle", 0.55);
          spawnCircleParticles(dim, departLoc, 0.9, 6, "minecraft:endrod", 0.9);
          playSoundSafe(dim, "mob.endermen.portal", departLoc, 0.85, 0.9);
          let destDim = dim;
          const sameDim = !snap.dimId || snap.dimId === dim.id;
          if (!sameDim) {
            try { destDim = world.getDimension(snap.dimId); } catch { destDim = dim; }
          }
          if (sameDim) {
            spawnLineParticles(dim, departLoc, snap.loc, 8, "minecraft:endrod");
          }
          const tpOpts = {
            checkForBlocks: false,
            keepVelocity: false,
            dimension: destDim,
            ...(snap.rot
              ? { rotation: snap.rot }
              : snap.facingLoc
                ? { facingLocation: snap.facingLoc }
                : {}),
          };
          try {
            player.teleport(snap.loc, tpOpts);
          } catch {
            try {
              player.tryTeleport(
                snap.loc,
                snap.rot
                  ? { checkForBlocks: false, rotation: snap.rot }
                  : { checkForBlocks: false }
              );
            } catch {
              try { player.tryTeleport(snap.loc, { checkForBlocks: false }); } catch {}
            }
          }
          if (snap.rot && typeof player.setRotation === "function") {
            try { player.setRotation(snap.rot); } catch {}
          }
          try {
            if (!curHpComp) curHpComp = player.getComponent("minecraft:health");
            if (curHpComp && typeof curHpComp.effectiveMax === "number") {
              const targetHp = Math.max(1, Math.min(curHpComp.effectiveMax, snap.hp));
              curHpComp.setCurrentValue(targetHp);
              nextHpText = (Math.round(targetHp * 2) / 2).toFixed(1).replace(/\\.0$/, "");
            }
          } catch {}
          spawnCircleParticles(destDim, snap.loc, 1.4, 10, "minecraft:endrod", 0.7);
          spawnCircleParticles(destDim, snap.loc, 1.2, 8, "minecraft:basic_smoke_particle", 0.45);
          playSoundSafe(destDim, "mob.endermen.portal", snap.loc, 0.95, 1.4);
          playSoundSafe(destDim, "note.chime", snap.loc, 0.85, 1.65);
          try {
            const nearFoes = destDim.getEntities({ location: snap.loc, maxDistance: 6.0, excludeFamilies: ["elemental_vfx", "inanimate"], excludeTypes: ["minecraft:item", "minecraft:xp_orb", "minecraft:arrow"] });
            for (const f of nearFoes) {
              if (!isValidCombatTarget(f, player.id)) continue;
              playTargetCue(f, "mob.endermen.portal", 0.8, 1.45);
            }
          } catch {}
          const secAgo = Math.max(0.1, (nowRewind - snap.at) / 1000).toFixed(1);
          setHeldActionBar(
            player,
            "§b§l✦ " + secAgo + "秒前へ逆行！ §fHP " + curHpText + " → §a" + nextHpText,
            1800,
            3
          );
          mistHistoryMap.delete(player.id);
        }
      }
    }
    // ----- 22. 霧影・ウルト：迷魂の濃霧（境界リング表示＋透明領域＋短時間撹乱） -----
    else if (mech === "fog_of_lost_souls") {
      if (tr.active) {
        const remSec = Math.max(0, ((activeTicks - activeStep) / 20)).toFixed(1);
        if (activeStep % 10 === 1) {
          spawnCircleParticles(dim, boxCenter, 4.4, 6, "minecraft:dragon_breath_trail", 0.45);
          spawnCircleParticles(dim, boxCenter, 3.0, 4, "minecraft:basic_smoke_particle", 1.3);
        }
        if (player.isValid() && activeStep % 16 === 1) {
          setHeldActionBar(player, "§3§l☁ 迷魂の濃霧 §f(透明＆高速中) §7残り " + remSec + "s", 900, 2);
        }
        if (activeStep % 18 === 1 && progress < 0.9) {
          for (const target of getTargetsInBox(boxCenter, activeHitbox, 1.2)) {
            applyDamageSafe(target, cfg.damage, player);
            applyEffectSafe(target, "darkness", 0.9, 0);
            applyEffectSafe(target, "nausea", 1.2, 0);
            const randAng = Math.random() * Math.PI * 2;
            applyImpulseSafe(target, Math.cos(randAng), Math.sin(randAng), cfg.knockbackH, cfg.knockbackV);
            spawnCircleParticles(dim, target.location, 1.0, 6, "minecraft:basic_smoke_particle", 0.8);
            playSoundSafe(dim, "mob.endermen.portal", target.location, 0.75, 0.85);
            playTargetCue(target, "mob.phantom.ambient", 0.85, 0.65);
            playTargetCue(target, "mob.endermen.portal", 0.75, 0.75);
          }
        }
        if (!finalBurstDone && progress >= 0.92) {
          finalBurstDone = true;
          playSoundSafe(dim, "mob.phantom.swoop", boxCenter, 0.95, 0.65);
          for (const target of getTargetsInBox(boxCenter, activeHitbox, 1.4)) {
            applyImpulseSafe(target, target.location.x - boxCenter.x, target.location.z - boxCenter.z, cfg.knockbackH * 1.15, 0.42);
          }
        }
      }
    }
    // ----- 23. 鏡反・スキル：パリィ結界＋デバフ全解除＋2.2倍カウンター＆HP回復 -----
    else if (mech === "chi_parry") {
      if (!secondaryHitIds.has("__parry_cleanse")) {
        secondaryHitIds.add("__parry_cleanse");
        const debuffs = ["poison", "wither", "slowness", "weakness", "blindness", "mining_fatigue", "nausea", "darkness"];
        let cleansed = 0;
        for (const eff of debuffs) {
          try {
            const act = player.getEffect(eff);
            if (act && act.duration > 0) cleansed++;
            player.removeEffect(eff);
          } catch {}
        }
        try { player.extinguishFire(false); } catch {}
        applyEffectSafe(player, "resistance", cfg.activeDurationSec + 0.5, 3);
        applyEffectSafe(player, "absorption", 5.0, 1);
        setHeldActionBar(
          player,
          "§e§l◇ 鏡の構え！ §f攻撃を受けると2.2倍反撃" + (cleansed > 0 ? " §a(浄化" + cleansed + "個)" : ""),
          1400,
          2
        );
      }
      if (tr.active) {
        if (activeStep % 4 === 1 && player.isValid()) {
          spawnCircleParticles(dim, player.location, 1.45, 8, "minecraft:endrod", 1.05);
        }
        for (const target of getTargetsInBox(boxCenter, activeHitbox, 1.1)) {
          if (hitEntityIds.has(target.id)) continue;
          hitEntityIds.add(target.id);
          const recent = lastAttackerMap.get(player.id);
          const isCounter = recent && recent.attackerId === target.id && Date.now() - recent.at < 2800;
          const mult = isCounter ? 2.2 : 1.5;
          const finalDmg = Math.round(cfg.damage * mult);
          applyDamageSafe(target, finalDmg, player);
          applyImpulseSafe(target, target.location.x - player.location.x, target.location.z - player.location.z, cfg.knockbackH, cfg.knockbackV);
          applyEffectSafe(target, "weakness", 0.8, 1);
          spawnCircleParticles(dim, target.location, isCounter ? 2.0 : 1.2, isCounter ? 10 : 6, "minecraft:endrod", 1.1);
          playSoundSafe(dim, "random.anvil_land", target.location, isCounter ? 1.0 : 0.85, isCounter ? 1.65 : 1.45);
          if (isCounter) {
            healEntityHp(player, 3);
            applyEffectSafe(player, "speed", 2.0, 0);
            try { player.playSound("note.chime", { volume: 0.9, pitch: 1.55 }); } catch {}
            notifyPlayerStatus(
              player,
              "§6§l受け流し成功！",
              "§6§l★ PERFECT PARRY! §e2.2倍反撃 (" + finalDmg + "dmg)＋HP回復！",
              1600,
              3
            );
            playTargetCue(target, "random.anvil_land", 1.0, 1.65);
            playTargetCue(target, "random.glass", 0.9, 1.45);
            playTargetCue(target, "note.chime", 0.85, 1.8);
          } else {
            setHeldActionBar(player, "§e§l◇ 鏡弾き HIT! §f1.5倍反撃 (" + finalDmg + "dmg)", 1100, 2);
            playTargetCue(target, "random.anvil_land", 0.85, 1.45);
            playTargetCue(target, "random.glass", 0.75, 1.2);
          }
        }
      }
      if (activeStep >= activeTicks - 2 && hitEntityIds.size === 0 && player.isValid()) {
        playSoundSafe(dim, "random.glass", player.location, 0.55, 1.35);
      }
    }
    // ----- 24. 鏡反・ウルト：状態異常を敵へ転写＋減少HP比例の逆転砲 -----
    else if (mech === "redirect_judgment") {
      if (!secondaryHitIds.has("__mirror_transfer")) {
        secondaryHitIds.add("__mirror_transfer");
        const transferList = [];
        const debuffs = ["poison", "wither", "slowness", "weakness", "blindness", "mining_fatigue", "nausea", "darkness"];
        for (const eff of debuffs) {
          try {
            const active = player.getEffect(eff);
            if (active && active.duration > 0) {
              transferList.push([eff, Math.min(1.5, Math.max(0.6, active.duration / 20)), active.amplifier ?? 0]);
              player.removeEffect(eff);
            }
          } catch {}
        }
        try { player.extinguishFire(false); } catch {}
        applyEffectSafe(player, "resistance", 2.0, 3);
        const hpComp = (() => { try { return player.getComponent("minecraft:health"); } catch { return null; } })();
        const missingHp = hpComp ? Math.max(0, hpComp.effectiveMax - hpComp.currentValue) : 0;
        const bonusDmg = Math.round(missingHp * 0.8);
        mirrorTransferMap.set(player.id, { list: transferList, bonus: bonusDmg });
        setHeldActionBar(
          player,
          "§e§l☀ 雷光反転！ §f逆転ボーナス +" + bonusDmg + "dmg" + (transferList.length > 0 ? " / 転写" + transferList.length + "種" : ""),
          1500,
          3
        );
      }
      if (tr.active) {
        if (activeStep % 3 === 1) {
          spawnLineParticles(dim, origin, boxCenter, 6, "minecraft:endrod");
        }
        const stored = mirrorTransferMap.get(player.id) || { list: [], bonus: 0 };
        const tList = stored.list;
        const bDmg = stored.bonus;
        for (const target of getTargetsInBox(boxCenter, activeHitbox, 1.0)) {
          if (hitEntityIds.has(target.id)) continue;
          hitEntityIds.add(target.id);
          const totalDmg = cfg.damage + bDmg;
          applyDamageSafe(target, totalDmg, player);
          applyEffectSafe(target, "weakness", 1.0, 1);
          for (const [effId, durSec, amp] of tList) {
            applyEffectSafe(target, effId, durSec, amp);
          }
          applyImpulseSafe(target, forward.x, forward.z, cfg.knockbackH, cfg.knockbackV);
          spawnCircleParticles(dim, target.location, 1.8, 10, "minecraft:endrod", 1.0);
          playSoundSafe(dim, "ambient.weather.thunder", target.location, 0.9, 1.35);
          playTargetCue(target, "ambient.weather.thunder", 0.95, 1.3);
          playTargetCue(target, "block.beacon.deactivate", 0.85, 1.45);
          if (tList.length > 0) {
            playTargetCue(target, "mob.evocation_illager.cast_spell", 0.9, 1.4);
          }
        }
      }
    }
    // ----- 25. 音響・スキル：慣性停止＋詠唱妨害＋発動中CTを+2.5秒延長 -----
    else if (mech === "echo_disarm") {
      if (tr.active) {
        if (activeStep % 2 === 1) {
          spawnCircleParticles(dim, boxCenter, 2.4, 8, "minecraft:note_particle", 0.35);
        }
        for (const target of getTargetsInBox(boxCenter, activeHitbox, 0.9)) {
          if (hitEntityIds.has(target.id)) continue;
          hitEntityIds.add(target.id);
          const interrupted = castingPlayers.has(target.id);
          applyDamageSafe(target, cfg.damage + (interrupted ? 3 : 0), player);
          try { target.applyKnockback(0, 0, 0, 0); } catch {}
          applyEffectSafe(target, "mining_fatigue", 1.0, 3);
          applyEffectSafe(target, "slowness", 0.5, 2);
          let extendedCount = 0;
          if (target.typeId === "minecraft:player") {
            const prefix = target.id + ":";
            for (const cdKey of Array.from(cooldownActiveKeys)) {
              if (cdKey.startsWith(prefix)) {
                const curReady = cooldownMap.get(cdKey) ?? 0;
                if (curReady > Date.now()) {
                  cooldownMap.set(cdKey, curReady + 2500);
                  extendedCount++;
                }
              }
            }
          }
          spawnCircleParticles(dim, target.location, 1.4, 8, "minecraft:note_particle", 1.1);
          playSoundSafe(dim, "note.chime", target.location, 0.95, 1.0);
          system.runTimeout(() => { if (target.isValid()) playSoundSafe(dim, "note.chime", target.location, 0.85, 1.35); }, 3);
          system.runTimeout(() => { if (target.isValid()) playSoundSafe(dim, "note.chime", target.location, 0.8, 1.7); }, 6);
          if (interrupted) {
            setHeldActionBar(player, "§a§l♪ 詠唱妨害 HIT！ §e+3dmg" + (extendedCount > 0 ? "＆CT +2.5秒" : ""), 1400, 3);
            playTargetCue(target, "random.anvil_land", 0.9, 0.9);
            playTargetCue(target, "note.bass", 0.95, 0.55);
          } else if (extendedCount > 0) {
            setHeldActionBar(player, "§3§l♪ 破音 HIT！ §b相手の技CTを +2.5秒延長！", 1400, 2);
            playTargetCue(target, "note.hat", 0.95, 1.8);
            system.runTimeout(() => {
              if (target.isValid()) playTargetCue(target, "note.chime", 0.95, 0.75);
            }, 3);
          } else {
            setHeldActionBar(player, "§3§l♪ 破音 HIT！ §f移動停止！", 1100, 2);
            playTargetCue(target, "note.chime", 0.9, 1.0);
          }
        }
      }
    }
    // ----- 26. 音響・ウルト：矢全消滅＋術者滑空＋3拍子バウンス（①打上→②吹飛→③叩落） -----
    else if (mech === "sky_bison_roar") {
      if (tr.active) {
        if (activeStep % 4 === 1) {
          applyEffectSafe(player, "slow_falling", 1.6, 0);
          const arrows = dim.getEntities({ location: boxCenter, maxDistance: 12.0, type: "minecraft:arrow" });
          let blocked = 0;
          for (const ar of arrows) {
            try {
              dim.spawnParticle("minecraft:endrod", ar.location);
              ar.remove();
              blocked++;
            } catch {}
          }
          if (blocked > 0) {
            playSoundSafe(dim, "note.pling", boxCenter, 0.85, 1.8);
            setHeldActionBar(player, "§a§l♪ 矢を音波で " + blocked + "本 弾いた！", 900, 2);
          }
        }
        const beatIdx = Math.min(5, Math.floor(progress * 6));
        if (beatIdx > lastPulseStep) {
          lastPulseStep = beatIdx;
          const phase3 = beatIdx % 3;
          const beatCasterLabel =
            phase3 === 0 ? "§e♪ 轟咆 ① 打上！ (UP)" : phase3 === 1 ? "§b♪ 轟咆 ② 吹飛！ (OUT)" : "§c♪ 轟咆 ③ 叩落！ (SLAM)";
          playSoundSafe(dim, phase3 === 0 ? "note.bass" : phase3 === 1 ? "note.pling" : "mob.ravager.roar", boxCenter, 0.9, phase3 === 0 ? 0.8 : phase3 === 1 ? 1.2 : 0.65);
          spawnCircleParticles(dim, boxCenter, phase3 === 1 ? 7.0 : 4.8, 10, "minecraft:note_particle", phase3 === 0 ? 0.35 : phase3 === 2 ? 2.1 : 1.1);
          setHeldActionBar(player, beatCasterLabel, 900, 2);
          for (const target of getTargetsInBox(boxCenter, activeHitbox, 1.0)) {
            applyDamageSafe(target, cfg.damage, player);
            applyEffectSafe(target, "mining_fatigue", 0.8, 2);
            if (phase3 === 0) applyImpulseSafe(target, 0, 0, 0, 1.05);
            else if (phase3 === 1) applyImpulseSafe(target, forward.x, forward.z, cfg.knockbackH, 0.25);
            else applyImpulseSafe(target, 0, 0, 0, -1.1);
            playTargetCue(target, phase3 === 0 ? "note.bass" : phase3 === 1 ? "note.pling" : "mob.ravager.roar", 0.95, phase3 === 0 ? 0.8 : phase3 === 1 ? 1.25 : 0.65);
          }
        }
      }
    }
    // ----- 27. 星霜・スキル：敵と術者の位置を入替＋軌道表示（自動帰還なし・超軽量） -----
    else if (mech === "meteor_tether") {
      if (tr.active && !secondaryHitIds.has("__swapped")) {
        const hitList = getTargetsInBox(boxCenter, activeHitbox, 1.0);
        if (hitList.length > 0) {
          secondaryHitIds.add("__swapped");
          const foe = hitList[0];
          const pLoc = { x: player.location.x, y: player.location.y, z: player.location.z };
          const fLoc = { x: foe.location.x, y: foe.location.y, z: foe.location.z };
          spawnLineParticles(dim, pLoc, fLoc, 6, "minecraft:endrod");
          spawnCircleParticles(dim, pLoc, 1.2, 6, "minecraft:endrod", 0.5);
          spawnCircleParticles(dim, fLoc, 1.2, 6, "minecraft:endrod", 0.5);
          try { player.tryTeleport(fLoc, { checkForBlocks: true }); } catch {}
          try { foe.tryTeleport(pLoc, { checkForBlocks: true }); } catch {}
          applyDamageSafe(foe, cfg.damage, player);
          applyEffectSafe(foe, "slowness", 0.6, 2);
          applyImpulseSafe(foe, 0, 0, 0, -0.95);
          applyEffectSafe(player, "jump_boost", 3.0, 1);
          applyEffectSafe(player, "slow_falling", 3.0, 0);
          playSoundSafe(dim, "mob.endermen.portal", pLoc, 1.0, 1.4);
          playSoundSafe(dim, "mob.endermen.portal", fLoc, 1.0, 1.1);
          setHeldActionBar(player, "§d§l⇄ 位置入替成功！", 1100, 2);
          playTargetCue(foe, "mob.endermen.portal", 1.0, 1.45);
          playTargetCue(foe, "block.beacon.power", 0.85, 1.7);
        }
      }
    }
    // ----- 28. 星霜・ウルト：黒太陽の日食（超軽量版：単一スキャン・endrod最小演出・コマンド連打ゼロ） -----
    else if (mech === "eclipse_stasis") {
      if (tr.active) {
        const collapseTick = Math.floor(activeTicks * 0.86);
        const remToCollapse = Math.max(0, (collapseTick - activeStep) / 20).toFixed(1);
        // ボーダー（境界）パーティクルは非表示
        if (progress < 0.86) {
          if (activeStep % 10 === 1) {
            if (player.isValid()) {
              setHeldActionBar(player, "§6§l◉ 日食の時停 §e(超加速中) §7→ 崩壊まで " + remToCollapse + "s", 900, 2);
            }
            if (progress >= 0.62) {
              playSoundSafe(dim, "note.hat", boxCenter, 0.85, 0.9 + (progress - 0.62) * 3.0);
            }
            // 矢の停止と敵の凍結を1回のgetEntitiesスキャンに統合（負荷を大幅削減・コマンド連打なし）
            const nearEntities = dim.getEntities({
              location: boxCenter,
              maxDistance: 10.2,
              excludeFamilies: ["elemental_vfx", "inanimate"],
              excludeTypes: ["minecraft:item", "minecraft:xp_orb"],
            });
            let stoppedArrows = 0;
            for (const ent of nearEntities) {
              if (!ent || !ent.isValid()) continue;
              if (ent.typeId === "minecraft:arrow") {
                try {
                  ent.remove();
                  stoppedArrows++;
                } catch {}
                continue;
              }
              if (!isValidCombatTarget(ent, player.id)) continue;
              const tc = { x: ent.location.x, y: ent.location.y + 0.9, z: ent.location.z };
              if (!isInsideOrientedHitbox(tc, boxCenter, forward, right, activeHitbox)) continue;
              try { ent.applyKnockback(0, 0, 0, 0); } catch {}
              applyEffectSafe(ent, "slowness", 1.1, 10);
              applyEffectSafe(ent, "mining_fatigue", 1.1, 4);
              if (ent.typeId === "minecraft:player" && activeStep % 20 === 1) {
                playTargetCue(ent, "block.beacon.deactivate", 0.65, 0.55);
              }
            }
            if (stoppedArrows > 0 && player.isValid()) {
              setHeldActionBar(player, "§e§l◉ 矢 " + stoppedArrows + "本 を時停で停止！", 800, 2);
            }
          }
        } else if (!finalBurstDone) {
          finalBurstDone = true;
          playSoundSafe(dim, "random.explode", boxCenter, 1.0, 0.5);
          playSoundSafe(dim, "ambient.weather.thunder", boxCenter, 0.9, 1.15);
          spawnCircleParticles(dim, boxCenter, 6.7, 10, "minecraft:endrod", 1.0);
          spawnCircleParticles(dim, boxCenter, 4.8, 8, "minecraft:critical_hit_emitter", 1.4);
          let burstHits = 0;
          for (const target of getTargetsInBox(boxCenter, activeHitbox, 1.5)) {
            burstHits++;
            applyDamageSafe(target, cfg.damage, player);
            applyImpulseSafe(target, target.location.x - boxCenter.x, target.location.z - boxCenter.z, cfg.knockbackH, cfg.knockbackV);
          }
          if (player.isValid()) {
            setHeldActionBar(player, "§6§l★ 日食崩壊！" + (burstHits > 0 ? " §e" + burstHits + "体 HIT!" : ""), 1400, 3);
          }
        }
      }
    }
    // ----- 29. 陽炎・スキル：7秒間フィールドに残る接近起爆・誘爆連鎖式の炎機雷×3 -----
    else if (mech === "ember_mines") {
      if (!secondaryHitIds.has("__mines_planted") && progress >= 0.22) {
        secondaryHitIds.add("__mines_planted");
        const offsets = [
          { x: -right.x * 2.1 + forward.x * 2.4, z: -right.z * 2.1 + forward.z * 2.4 },
          { x: forward.x * 3.8, z: forward.z * 3.8 },
          { x: right.x * 2.1 + forward.x * 2.4, z: right.z * 2.1 + forward.z * 2.4 },
        ];
        const expiresAt = Date.now() + 5500;
        for (const off of offsets) {
          const mineLoc = { x: origin.x + off.x, y: origin.y + 0.35, z: origin.z + off.z };
          activeEmberMines.push({
            dim,
            ownerId: player.id,
            owner: player,
            loc: mineLoc,
            damage: cfg.damage,
            kbH: cfg.knockbackH,
            kbV: cfg.knockbackV,
            expiresAt,
            fuseUntil: 0,
            pulseTick: 0,
          });
          spawnCircleParticles(dim, mineLoc, 1.5, 6, "minecraft:basic_flame_particle", 0.2);
        }
        playSoundSafe(dim, "random.fizz", origin, 0.85, 1.2);
        setHeldActionBar(player, "§c§l● 陽炎の機雷×3 設置！ §7(5.5秒間・近づいた敵が起爆＆誘爆)", 1400, 2);
      }
    }
    // ----- 30. 陽炎・ウルト：最初は常に浮遊（テレポートなし）＆炎跡＋終着急降下爆撃 -----
    else if (mech === "dragon_dance_flight") {
      if (progress < 0.84) {
        const diveTick = Math.floor(activeTicks * 0.84);
        const remToDive = Math.max(0, (diveTick - activeStep) / 20).toFixed(1);
        if (player.isValid()) {
          const flyAim = getPlayerForwardAndYaw(player);
          yawDeg = flyAim.yawDeg;
          forward = flyAim.forward;
          right = flyAim.right;
          const cur = player.location;
          const look = player.getViewDirection ? player.getViewDirection() : forward;
          const hLen = Math.hypot(look.x, look.z);
          const hx = hLen > 0.05 ? look.x / hLen : forward.x;
          const hz = hLen > 0.05 ? look.z / hLen : forward.z;
          // プレイヤー自身はテレポートさせず、常に浮遊エフェクトで浮かせて移動キーで自然に滑空させる
          origin = { x: cur.x - hx * 0.18, y: cur.y, z: cur.z - hz * 0.18 };
          if (vfxEntity.isValid() && (activeStep === 1 || activeStep % 2 === 1)) {
            alignVfxEntity(vfxEntity, origin, yawDeg);
          }
          // 急降下直前まで途切れず浮遊を維持
          if (activeStep % 10 === 1) {
            const remFloatSec = Math.max(0.45, Math.min(1.0, (diveTick - activeStep) / 20 + 0.15));
            applyEffectSafe(player, "levitation", remFloatSec, 0);
          }
          if (activeStep % 6 === 1) {
            spawnParticleBudgeted(dim, "minecraft:basic_flame_particle", cur);
            spawnParticleBudgeted(dim, "minecraft:endrod", {
              x: cur.x - hx * 0.9,
              y: cur.y + 0.8,
              z: cur.z - hz * 0.9,
            });
          }
        }
        if (activeStep % 8 === 1 && player.isValid()) {
          if (progress >= 0.68) {
            setHeldActionBar(player, "§e§l⬇ 急降下爆撃チャージ！ §cまもなく叩きつけ (" + remToDive + "s)", 850, 2);
            playSoundSafe(dim, "note.pling", player.location, 0.65, 1.3 + (progress - 0.68) * 3.0);
          } else {
            setHeldActionBar(player, "§c§l❖ 双竜浮遊中！ §e移動キーで滑空 §7(急降下まで " + remToDive + "s)", 850, 2);
          }
        }
        if (tr.active && activeStep % 4 === 1) {
          for (const target of getTargetsInBox(player.location, activeHitbox, 0.8)) {
            const hits = multiHitCounts.get(target.id) ?? 0;
            const lastTick = lastHitTickMap.get(target.id) ?? -99;
            if (hits >= 3 || activeStep - lastTick < 12) continue;
            multiHitCounts.set(target.id, hits + 1);
            lastHitTickMap.set(target.id, activeStep);
            applyDamageSafe(target, cfg.damage, player);
            applyBurnSafe(target, 2);
            applyImpulseSafe(target, forward.x, forward.z, cfg.knockbackH * 0.65, 0.48);
            playTargetCue(target, "mob.blaze.shoot", 0.9, 1.35);
            playTargetCue(target, "mob.enderdragon.flap", 0.85, 1.3);
          }
        }
      } else if (!finalBurstDone) {
        // 急降下開始：浮遊・低速落下・加速を即解除して落下ダメージ軽減を付与し、地面まで一気に落下！
        if (player.isValid()) {
          if (!secondaryHitIds.has("__dive_started")) {
            secondaryHitIds.add("__dive_started");
            try { player.removeEffect("levitation"); } catch {}
            try { player.removeEffect("slow_falling"); } catch {}
            try { player.removeEffect("speed"); } catch {}
            applyEffectSafe(player, "resistance", 1.5, 4);
            playSoundSafe(dim, "mob.enderdragon.flap", player.location, 0.95, 0.65);
          }
          const pLoc = player.location;
          const gY = findGroundY(dim, pLoc.x, pLoc.y + 0.5, pLoc.z, 40);
          const dropGap = pLoc.y - gY;
          if (dropGap > 1.1 && activeStep < activeTicks - 2) {
            const stepDown = Math.min(dropGap, 2.4);
            const nextLoc = { x: pLoc.x, y: pLoc.y - stepDown, z: pLoc.z };
            movePlayerFlightStep(player, nextLoc);
            if (vfxEntity.isValid()) {
              alignVfxEntity(vfxEntity, nextLoc, yawDeg);
            }
            spawnParticleBudgeted(dim, "minecraft:basic_flame_particle", { x: nextLoc.x, y: nextLoc.y + 0.4, z: nextLoc.z });
            spawnParticleBudgeted(dim, "minecraft:endrod", { x: nextLoc.x, y: nextLoc.y + 0.6, z: nextLoc.z });
            return;
          }
        }
        finalBurstDone = true;
        try { if (player.isValid()) { player.removeEffect("levitation"); player.removeEffect("slow_falling"); } } catch {}
        if (vfxEntity.isValid() && player.isValid()) {
          alignVfxEntity(vfxEntity, player.location, yawDeg);
        }
        playSoundSafe(dim, "random.explode", player.location, 1.0, 0.7);
        spawnCircleParticles(dim, player.location, 4.6, 12, "minecraft:basic_flame_particle", 0.35);
        spawnCircleParticles(dim, player.location, 3.0, 8, "minecraft:critical_hit_emitter", 0.9);
        const diveHits = dim.getEntities({ location: player.location, maxDistance: 5.0, excludeFamilies: ["elemental_vfx", "inanimate"], excludeTypes: ["minecraft:item", "minecraft:xp_orb", "minecraft:arrow"] });
        let diveCount = 0;
        for (const t of diveHits) {
          if (!isValidCombatTarget(t, player.id)) continue;
          diveCount++;
          applyDamageSafe(t, 20, player);
          applyBurnSafe(t, 2);
          applyImpulseSafe(t, t.location.x - player.location.x, t.location.z - player.location.z, cfg.knockbackH, 0.75);
          playTargetCue(t, "mob.enderdragon.growl", 0.95, 1.1);
          playTargetCue(t, "random.explode", 1.0, 0.7);
        }
        if (player.isValid()) {
          setHeldActionBar(player, "§6§l★ 急降下爆轟！" + (diveCount > 0 ? " §e" + diveCount + "体 HIT!" : ""), 1400, 3);
        }
      }
    }
    // ----- 31. 爆炎・スキル：照準方向へ13.5m飛ぶ燃焼光球（着弾爆破） -----
    else if (mech === "spark_shot") {
      if (!rangedState && player.isValid()) {
        const raw = player.getViewDirection ? player.getViewDirection() : forward;
        const len = Math.hypot(raw.x, raw.y, raw.z) || 1;
        rangedState = {
          dir: { x: raw.x / len, y: raw.y / len, z: raw.z / len },
          start: { x: player.location.x, y: player.location.y + 1.45, z: player.location.z },
          pos: { x: player.location.x, y: player.location.y + 1.45, z: player.location.z },
          detonated: false,
        };
      }
      if (rangedState && !rangedState.detonated) {
        const dist = cfg.travelDistance * eased;
        const nextPos = {
          x: rangedState.start.x + rangedState.dir.x * dist,
          y: rangedState.start.y + rangedState.dir.y * dist,
          z: rangedState.start.z + rangedState.dir.z * dist,
        };
        spawnLineParticles(dim, rangedState.pos, nextPos, 3, "minecraft:basic_flame_particle");
        rangedState.pos = nextPos;
        let hitTrigger = isSolidBlockAt(dim, nextPos) || progress >= 0.94;
        if (!hitTrigger) {
          const near = dim.getEntities({ location: nextPos, maxDistance: 2.1, excludeFamilies: ["elemental_vfx", "inanimate"], excludeTypes: ["minecraft:item", "minecraft:xp_orb", "minecraft:arrow"] });
          for (const e of near) {
            if (isValidCombatTarget(e, player.id)) {
              hitTrigger = true;
              break;
            }
          }
        }
        if (hitTrigger) {
          rangedState.detonated = true;
          playSoundSafe(dim, "random.explode", nextPos, 0.95, 1.25);
          spawnCircleParticles(dim, nextPos, 2.8, 10, "minecraft:basic_flame_particle", 0.1);
          spawnCircleParticles(dim, nextPos, 1.8, 8, "minecraft:critical_hit_emitter", 0.35);
          const blast = dim.getEntities({ location: nextPos, maxDistance: 3.3, excludeFamilies: ["elemental_vfx", "inanimate"], excludeTypes: ["minecraft:item", "minecraft:xp_orb", "minecraft:arrow"] });
          let count = 0;
          for (const t of blast) {
            if (!isValidCombatTarget(t, player.id)) continue;
            count++;
            applyDamageSafe(t, cfg.damage, player);
            applyBurnSafe(t, 3);
            applyImpulseSafe(t, t.location.x - nextPos.x, t.location.z - nextPos.z, cfg.knockbackH, cfg.knockbackV);
            playTargetCue(t, "random.explode", 0.85, 1.3);
            playTargetCue(t, "fire.ignite", 0.8, 1.2);
          }
          if (count > 0 && player.isValid()) {
            setHeldActionBar(player, "§c§l✦ 焦熱脈動 HIT! §e" + count + "体", 1000, 2);
          }
        }
      }
    }
    // ----- 32. 爆炎・ウルト：第三の眼・破滅光（24m超遠距離・着弾大爆発） -----
    else if (mech === "third_eye_blast") {
      if (!rangedState && player.isValid()) {
        const raw = player.getViewDirection ? player.getViewDirection() : forward;
        const len = Math.hypot(raw.x, raw.y, raw.z) || 1;
        rangedState = {
          dir: { x: raw.x / len, y: raw.y / len, z: raw.z / len },
          start: { x: player.location.x, y: player.location.y + 1.85, z: player.location.z },
          pos: { x: player.location.x, y: player.location.y + 1.85, z: player.location.z },
          detonated: false,
        };
      }
      if (rangedState && !rangedState.detonated) {
        const dist = cfg.travelDistance * easeOutCubic(Math.min(1, progress * 1.08));
        const nextPos = {
          x: rangedState.start.x + rangedState.dir.x * dist,
          y: rangedState.start.y + rangedState.dir.y * dist,
          z: rangedState.start.z + rangedState.dir.z * dist,
        };
        spawnLineParticles(dim, rangedState.pos, nextPos, 4, "minecraft:basic_flame_particle");
        if (activeStep % 2 === 0) {
          spawnCircleParticles(dim, nextPos, 1.6, 8, "minecraft:endrod", 0);
        }
        rangedState.pos = nextPos;
        let hitTrigger = isSolidBlockAt(dim, nextPos) || progress >= 0.92;
        if (!hitTrigger && activeStep >= 2) {
          const near = dim.getEntities({ location: nextPos, maxDistance: 2.8, excludeFamilies: ["elemental_vfx", "inanimate"], excludeTypes: ["minecraft:item", "minecraft:xp_orb", "minecraft:arrow"] });
          for (const e of near) {
            if (isValidCombatTarget(e, player.id)) {
              hitTrigger = true;
              break;
            }
          }
        }
        if (hitTrigger) {
          rangedState.detonated = true;
          playSoundSafe(dim, "random.explode", nextPos, 1.0, 0.55);
          playSoundSafe(dim, "ambient.weather.thunder", nextPos, 0.9, 0.95);
          spawnCircleParticles(dim, nextPos, 4.8, 16, "minecraft:basic_flame_particle", 0.2);
          spawnCircleParticles(dim, nextPos, 3.6, 12, "minecraft:endrod", 0.5);
          spawnCircleParticles(dim, nextPos, 2.5, 10, "minecraft:critical_hit_emitter", 0.8);
          const blast = dim.getEntities({ location: nextPos, maxDistance: 5.2, excludeFamilies: ["elemental_vfx", "inanimate"], excludeTypes: ["minecraft:item", "minecraft:xp_orb", "minecraft:arrow"] });
          let count = 0;
          for (const t of blast) {
            if (!isValidCombatTarget(t, player.id)) continue;
            count++;
            applyDamageSafe(t, cfg.damage, player);
            applyBurnSafe(t, 3);
            applyImpulseSafe(t, t.location.x - nextPos.x, t.location.z - nextPos.z, cfg.knockbackH, cfg.knockbackV);
            playTargetCue(t, "random.explode", 1.0, 0.55);
            playTargetCue(t, "ambient.weather.thunder", 0.95, 0.9);
          }
          if (player.isValid()) {
            const dMeters = Math.round(Math.hypot(nextPos.x - rangedState.start.x, nextPos.y - rangedState.start.y, nextPos.z - rangedState.start.z));
            setHeldActionBar(player, "§4§l★ 第三の眼・爆閃！ §e" + dMeters + "m先" + (count > 0 ? " / " + count + "体 HIT!" : ""), 1600, 3);
          }
        }
      }
    }
    // ----- 33. 輪廻・スキル：照準方向へ16m飛ぶ火→水→風の3連元素弾 -----
    else if (mech === "element_triad") {
      if (!rangedState && player.isValid()) {
        const raw = player.getViewDirection ? player.getViewDirection() : forward;
        const len = Math.hypot(raw.x, raw.y, raw.z) || 1;
        rangedState = {
          dir: { x: raw.x / len, y: raw.y / len, z: raw.z / len },
          start: { x: player.location.x, y: player.location.y + 1.45, z: player.location.z },
          fired: [false, false, false],
          bolts: [],
        };
      }
      if (rangedState) {
        const fireAt = [0.02, 0.24, 0.46];
        const boltTypes = [
          { id: "fire", particle: "minecraft:basic_flame_particle", sound: "mob.blaze.shoot", pitch: 1.25 },
          { id: "water", particle: "minecraft:water_splash_particle", sound: "random.splash", pitch: 1.15 },
          { id: "air", particle: "minecraft:endrod", sound: "mob.phantom.flap", pitch: 1.6 },
        ];
        for (let b = 0; b < 3; b++) {
          if (!rangedState.fired[b] && progress >= fireAt[b]) {
            rangedState.fired[b] = true;
            rangedState.bolts.push({
              idx: b,
              type: boltTypes[b],
              pos: { ...rangedState.start },
              step: 0,
              alive: true,
            });
            playSoundSafe(dim, boltTypes[b].sound, rangedState.start, 0.85, boltTypes[b].pitch);
          }
        }
        for (const bolt of rangedState.bolts) {
          if (!bolt.alive) continue;
          bolt.step++;
          const dist = Math.min(cfg.travelDistance, bolt.step * 2.1);
          const nextPos = {
            x: rangedState.start.x + rangedState.dir.x * dist,
            y: rangedState.start.y + rangedState.dir.y * dist,
            z: rangedState.start.z + rangedState.dir.z * dist,
          };
          spawnLineParticles(dim, bolt.pos, nextPos, 2, bolt.type.particle);
          bolt.pos = nextPos;
          if (isSolidBlockAt(dim, nextPos) || dist >= cfg.travelDistance) {
            bolt.alive = false;
            continue;
          }
          const near = dim.getEntities({ location: nextPos, maxDistance: 2.3, excludeFamilies: ["elemental_vfx", "inanimate"], excludeTypes: ["minecraft:item", "minecraft:xp_orb", "minecraft:arrow"] });
          for (const t of near) {
            if (!isValidCombatTarget(t, player.id)) continue;
            applyDamageSafe(t, cfg.damage, player);
            if (bolt.type.id === "fire") {
              applyBurnSafe(t, 2);
              applyImpulseSafe(t, rangedState.dir.x, rangedState.dir.z, cfg.knockbackH * 0.65, 0.25);
            } else if (bolt.type.id === "water") {
              applyImpulseSafe(t, rangedState.dir.x, rangedState.dir.z, cfg.knockbackH * 1.15, 0.3);
            } else {
              applyImpulseSafe(t, rangedState.dir.x, rangedState.dir.z, cfg.knockbackH * 0.7, cfg.knockbackV + 0.32);
            }
            playTargetCue(t, bolt.type.sound, 0.85, bolt.type.pitch);
            bolt.alive = false;
            break;
          }
        }
      }
    }
    // ----- 34. 輪廻・ウルト：四元素浮遊＋28m貫通神光ランス＆終点聖爆発 -----
    else if (mech === "avatar_state_lance") {
      if (!rangedState && player.isValid()) {
        const raw = player.getViewDirection ? player.getViewDirection() : forward;
        const len = Math.hypot(raw.x, raw.y, raw.z) || 1;
        rangedState = {
          dir: { x: raw.x / len, y: raw.y / len, z: raw.z / len },
          start: { x: player.location.x, y: player.location.y + 1.85, z: player.location.z },
          pos: { x: player.location.x, y: player.location.y + 1.85, z: player.location.z },
          ended: false,
          hitCount: 0,
        };
        applyEffectSafe(player, "resistance", 2.6, 0);
        applyEffectSafe(player, "speed", 2.6, 0);
        applyEffectSafe(player, "slow_falling", 3.5, 0);
      }
      if (rangedState && !rangedState.ended) {
        const dist = cfg.travelDistance * easeOutCubic(Math.min(1, progress * 1.1));
        const nextPos = {
          x: rangedState.start.x + rangedState.dir.x * dist,
          y: rangedState.start.y + rangedState.dir.y * dist,
          z: rangedState.start.z + rangedState.dir.z * dist,
        };
        // 四元素の輝く軌跡（神光＋炎＋水滴）
        spawnLineParticles(dim, rangedState.pos, nextPos, 4, "minecraft:endrod");
        if (activeStep % 2 === 0) {
          spawnCircleParticles(dim, nextPos, 2.2, 8, activeStep % 4 === 0 ? "minecraft:basic_flame_particle" : "minecraft:water_splash_particle", 0);
        }
        rangedState.pos = nextPos;
        // 軌道上のすべての敵を貫通ヒット！
        const near = dim.getEntities({ location: nextPos, maxDistance: 3.1, excludeFamilies: ["elemental_vfx", "inanimate"], excludeTypes: ["minecraft:item", "minecraft:xp_orb", "minecraft:arrow"] });
        for (const t of near) {
          if (!isValidCombatTarget(t, player.id) || hitEntityIds.has(t.id)) continue;
          hitEntityIds.add(t.id);
          rangedState.hitCount++;
          applyDamageSafe(t, cfg.damage, player);
          applyImpulseSafe(t, rangedState.dir.x, rangedState.dir.z, cfg.knockbackH * 0.9, cfg.knockbackV);
          spawnCircleParticles(dim, t.location, 1.8, 8, "minecraft:endrod", 1.0);
          playTargetCue(t, "block.beacon.activate", 0.9, 1.4);
          playTargetCue(t, "random.orb", 0.85, 1.6);
        }
        // 壁着弾 or 終点で四元素の神光爆発（12dmg）
        if (isSolidBlockAt(dim, nextPos) || progress >= 0.88) {
          rangedState.ended = true;
          playSoundSafe(dim, "random.explode", nextPos, 1.0, 0.75);
          playSoundSafe(dim, "block.beacon.activate", nextPos, 1.0, 1.0);
          playSoundSafe(dim, "ambient.weather.thunder", nextPos, 0.95, 1.15);
          spawnCircleParticles(dim, nextPos, 5.2, 16, "minecraft:endrod", 0.25);
          spawnCircleParticles(dim, nextPos, 4.0, 12, "minecraft:basic_flame_particle", 0.6);
          spawnCircleParticles(dim, nextPos, 3.0, 10, "minecraft:critical_hit_emitter", 1.0);
          const novaHits = dim.getEntities({ location: nextPos, maxDistance: 5.5, excludeFamilies: ["elemental_vfx", "inanimate"], excludeTypes: ["minecraft:item", "minecraft:xp_orb", "minecraft:arrow"] });
          let novaCount = 0;
          for (const t of novaHits) {
            if (!isValidCombatTarget(t, player.id)) continue;
            novaCount++;
            applyDamageSafe(t, 12, player);
            applyImpulseSafe(t, t.location.x - nextPos.x, t.location.z - nextPos.z, cfg.knockbackH, 0.95);
            playTargetCue(t, "random.explode", 0.95, 0.75);
            playTargetCue(t, "ambient.weather.thunder", 0.95, 1.2);
          }
          if (player.isValid()) {
            const dMeters = Math.round(Math.hypot(nextPos.x - rangedState.start.x, nextPos.y - rangedState.start.y, nextPos.z - rangedState.start.z));
            setHeldActionBar(player, "§b§l★ 神域・四元素破！ §e" + dMeters + "m貫通 / 爆発" + novaCount + "体 HIT!", 1700, 3);
          }
        }
      }
    }
    // ----- 35. 霊界・スキル：遠距離霊波パルス＋鈍化＆自己回復(17m) -----
    else if (mech === "spirit_purify") {
      if (!rangedState && player.isValid()) {
        const raw = player.getViewDirection ? player.getViewDirection() : forward;
        const len = Math.hypot(raw.x, raw.y, raw.z) || 1;
        rangedState = {
          dir: { x: raw.x / len, y: raw.y / len, z: raw.z / len },
          start: { x: player.location.x, y: player.location.y + 1.45, z: player.location.z },
          pos: { x: player.location.x, y: player.location.y + 1.45, z: player.location.z },
          ended: false,
          healed: false,
        };
        healEntityHp(player, 3);
        applyEffectSafe(player, "regeneration", 3.0, 0);
        rangedState.healed = true;
        spawnCircleParticles(dim, player.location, 1.8, 10, "minecraft:endrod", 0.9);
      }
      if (rangedState && !rangedState.ended) {
        const dist = cfg.travelDistance * easeOutCubic(progress);
        const nextPos = {
          x: rangedState.start.x + rangedState.dir.x * dist,
          y: rangedState.start.y + rangedState.dir.y * dist,
          z: rangedState.start.z + rangedState.dir.z * dist,
        };
        spawnLineParticles(dim, rangedState.pos, nextPos, 3, "minecraft:endrod");
        if (activeStep % 2 === 0) {
          spawnCircleParticles(dim, nextPos, 1.9, 8, "minecraft:portal_reverse_particle", 0);
        }
        rangedState.pos = nextPos;
        const near = dim.getEntities({ location: nextPos, maxDistance: 2.8, excludeFamilies: ["elemental_vfx", "inanimate"], excludeTypes: ["minecraft:item", "minecraft:xp_orb", "minecraft:arrow"] });
        for (const t of near) {
          if (!isValidCombatTarget(t, player.id) || hitEntityIds.has(t.id)) continue;
          hitEntityIds.add(t.id);
          applyDamageSafe(t, cfg.damage, player);
          applyEffectSafe(t, cfg.effectId, cfg.effectDurationSec, cfg.effectAmplifier);
          applyImpulseSafe(t, rangedState.dir.x, rangedState.dir.z, cfg.knockbackH, cfg.knockbackV);
          playTargetCue(t, "note.chime", 0.85, 1.5);
        }
        if (isSolidBlockAt(dim, nextPos) || dist >= cfg.travelDistance) {
          rangedState.ended = true;
        }
      }
    }
    // ----- 36. 霊界・ウルト：双霊環浮遊＋30m貫通調和ビーム＆終点霊爆 -----
    else if (mech === "harmonic_convergence") {
      if (!rangedState && player.isValid()) {
        const raw = player.getViewDirection ? player.getViewDirection() : forward;
        const len = Math.hypot(raw.x, raw.y, raw.z) || 1;
        rangedState = {
          dir: { x: raw.x / len, y: raw.y / len, z: raw.z / len },
          start: { x: player.location.x, y: player.location.y + 1.9, z: player.location.z },
          pos: { x: player.location.x, y: player.location.y + 1.9, z: player.location.z },
          ended: false,
          hitCount: 0,
        };
        applyEffectSafe(player, "regeneration", 5.0, 1);
        applyEffectSafe(player, "resistance", 2.8, 0);
        applyEffectSafe(player, "slow_falling", 4.0, 0);
      }
      if (rangedState && !rangedState.ended) {
        const dist = cfg.travelDistance * easeOutCubic(Math.min(1, progress * 1.1));
        const nextPos = {
          x: rangedState.start.x + rangedState.dir.x * dist,
          y: rangedState.start.y + rangedState.dir.y * dist,
          z: rangedState.start.z + rangedState.dir.z * dist,
        };
        spawnLineParticles(dim, rangedState.pos, nextPos, 4, "minecraft:endrod");
        if (activeStep % 2 === 0) {
          spawnCircleParticles(dim, nextPos, 2.5, 10, "minecraft:portal_reverse_particle", 0);
        }
        rangedState.pos = nextPos;
        const near = dim.getEntities({ location: nextPos, maxDistance: 3.4, excludeFamilies: ["elemental_vfx", "inanimate"], excludeTypes: ["minecraft:item", "minecraft:xp_orb", "minecraft:arrow"] });
        for (const t of near) {
          if (!isValidCombatTarget(t, player.id) || hitEntityIds.has(t.id)) continue;
          hitEntityIds.add(t.id);
          rangedState.hitCount++;
          applyDamageSafe(t, cfg.damage, player);
          applyEffectSafe(t, cfg.effectId, cfg.effectDurationSec, cfg.effectAmplifier);
          applyImpulseSafe(t, rangedState.dir.x, rangedState.dir.z, cfg.knockbackH * 0.9, cfg.knockbackV);
          spawnCircleParticles(dim, t.location, 2.0, 8, "minecraft:endrod", 1.0);
          playTargetCue(t, "block.beacon.activate", 0.9, 1.35);
        }
        if (isSolidBlockAt(dim, nextPos) || progress >= 0.88) {
          rangedState.ended = true;
          playSoundSafe(dim, "block.beacon.activate", nextPos, 1.0, 1.2);
          playSoundSafe(dim, "random.explode", nextPos, 0.95, 0.9);
          spawnCircleParticles(dim, nextPos, 5.6, 18, "minecraft:endrod", 0.3);
          spawnCircleParticles(dim, nextPos, 4.4, 14, "minecraft:portal_reverse_particle", 0.8);
          const novaHits = dim.getEntities({ location: nextPos, maxDistance: 6.0, excludeFamilies: ["elemental_vfx", "inanimate"], excludeTypes: ["minecraft:item", "minecraft:xp_orb", "minecraft:arrow"] });
          let novaCount = 0;
          for (const t of novaHits) {
            if (!isValidCombatTarget(t, player.id)) continue;
            novaCount++;
            applyDamageSafe(t, 13, player);
            applyEffectSafe(t, "slowness", 3.5, 1);
            applyImpulseSafe(t, t.location.x - nextPos.x, t.location.z - nextPos.z, cfg.knockbackH, 1.0);
            playTargetCue(t, "mob.endermen.portal", 0.9, 0.85);
          }
          if (player.isValid()) {
            const dMeters = Math.round(Math.hypot(nextPos.x - rangedState.start.x, nextPos.y - rangedState.start.y, nextPos.z - rangedState.start.z));
            setHeldActionBar(player, "§d§l✦ 調和の収束！ §e" + dMeters + "m貫通 / 爆発" + novaCount + "体 HIT!", 1700, 3);
          }
        }
      }
    }
    // ----- 37. 宇宙・スキル：貫通7輪レーザー(20m)＋加速 -----
    else if (mech === "chakra_beam") {
      if (!rangedState && player.isValid()) {
        const raw = player.getViewDirection ? player.getViewDirection() : forward;
        const len = Math.hypot(raw.x, raw.y, raw.z) || 1;
        rangedState = {
          dir: { x: raw.x / len, y: raw.y / len, z: raw.z / len },
          start: { x: player.location.x, y: player.location.y + 1.5, z: player.location.z },
          pos: { x: player.location.x, y: player.location.y + 1.5, z: player.location.z },
          ended: false,
        };
        applyEffectSafe(player, cfg.effectId, cfg.effectDurationSec, cfg.effectAmplifier);
      }
      if (rangedState && !rangedState.ended) {
        const dist = cfg.travelDistance * easeOutCubic(progress);
        const nextPos = {
          x: rangedState.start.x + rangedState.dir.x * dist,
          y: rangedState.start.y + rangedState.dir.y * dist,
          z: rangedState.start.z + rangedState.dir.z * dist,
        };
        spawnLineParticles(dim, rangedState.pos, nextPos, 4, "minecraft:endrod");
        if (activeStep % 2 === 0) {
          spawnCircleParticles(dim, nextPos, 1.8, 8, "minecraft:totem_particle", 0);
        }
        rangedState.pos = nextPos;
        const near = dim.getEntities({ location: nextPos, maxDistance: 2.7, excludeFamilies: ["elemental_vfx", "inanimate"], excludeTypes: ["minecraft:item", "minecraft:xp_orb", "minecraft:arrow"] });
        for (const t of near) {
          if (!isValidCombatTarget(t, player.id) || hitEntityIds.has(t.id)) continue;
          hitEntityIds.add(t.id);
          applyDamageSafe(t, cfg.damage, player);
          applyImpulseSafe(t, rangedState.dir.x, rangedState.dir.z, cfg.knockbackH, cfg.knockbackV);
          playTargetCue(t, "ambient.weather.thunder", 0.75, 1.6);
        }
        if (isSolidBlockAt(dim, nextPos) || dist >= cfg.travelDistance) {
          rangedState.ended = true;
        }
      }
    }
    // ----- 38. 宇宙・ウルト：星神浮遊＋34m破滅光柱＆吸収II・再生 -----
    else if (mech === "cosmic_avatar") {
      if (!rangedState && player.isValid()) {
        const raw = player.getViewDirection ? player.getViewDirection() : forward;
        const len = Math.hypot(raw.x, raw.y, raw.z) || 1;
        rangedState = {
          dir: { x: raw.x / len, y: raw.y / len, z: raw.z / len },
          start: { x: player.location.x, y: player.location.y + 2.05, z: player.location.z },
          pos: { x: player.location.x, y: player.location.y + 2.05, z: player.location.z },
          ended: false,
          hitCount: 0,
        };
        applyEffectSafe(player, "absorption", 8.0, 1);
        applyEffectSafe(player, "regeneration", 5.0, 1);
        applyEffectSafe(player, "resistance", 3.0, 1);
        applyEffectSafe(player, "slow_falling", 4.5, 0);
      }
      if (rangedState && !rangedState.ended) {
        const dist = cfg.travelDistance * easeOutCubic(Math.min(1, progress * 1.1));
        const nextPos = {
          x: rangedState.start.x + rangedState.dir.x * dist,
          y: rangedState.start.y + rangedState.dir.y * dist,
          z: rangedState.start.z + rangedState.dir.z * dist,
        };
        spawnLineParticles(dim, rangedState.pos, nextPos, 5, "minecraft:endrod");
        if (activeStep % 2 === 0) {
          spawnCircleParticles(dim, nextPos, 2.8, 10, "minecraft:totem_particle", 0);
        }
        rangedState.pos = nextPos;
        const near = dim.getEntities({ location: nextPos, maxDistance: 3.8, excludeFamilies: ["elemental_vfx", "inanimate"], excludeTypes: ["minecraft:item", "minecraft:xp_orb", "minecraft:arrow"] });
        for (const t of near) {
          if (!isValidCombatTarget(t, player.id) || hitEntityIds.has(t.id)) continue;
          hitEntityIds.add(t.id);
          rangedState.hitCount++;
          applyDamageSafe(t, cfg.damage, player);
          applyEffectSafe(t, "blindness", 2.0, 0);
          applyEffectSafe(t, "slowness", 3.0, 1);
          applyImpulseSafe(t, rangedState.dir.x, rangedState.dir.z, cfg.knockbackH, cfg.knockbackV);
          spawnCircleParticles(dim, t.location, 2.2, 10, "minecraft:totem_particle", 1.0);
          playTargetCue(t, "block.beacon.activate", 1.0, 0.85);
          playTargetCue(t, "random.orb", 0.9, 1.8);
        }
        if (isSolidBlockAt(dim, nextPos) || progress >= 0.86) {
          rangedState.ended = true;
          playSoundSafe(dim, "random.explode", nextPos, 1.0, 0.65);
          playSoundSafe(dim, "block.beacon.activate", nextPos, 1.0, 0.8);
          playSoundSafe(dim, "ambient.weather.thunder", nextPos, 1.0, 1.0);
          spawnCircleParticles(dim, nextPos, 6.2, 20, "minecraft:totem_particle", 0.3);
          spawnCircleParticles(dim, nextPos, 4.8, 16, "minecraft:endrod", 0.9);
          const novaHits = dim.getEntities({ location: nextPos, maxDistance: 6.5, excludeFamilies: ["elemental_vfx", "inanimate"], excludeTypes: ["minecraft:item", "minecraft:xp_orb", "minecraft:arrow"] });
          let novaCount = 0;
          for (const t of novaHits) {
            if (!isValidCombatTarget(t, player.id)) continue;
            novaCount++;
            applyDamageSafe(t, 15, player);
            applyEffectSafe(t, "blindness", 2.5, 0);
            applyImpulseSafe(t, t.location.x - nextPos.x, t.location.z - nextPos.z, cfg.knockbackH, 1.15);
            playTargetCue(t, "random.explode", 1.0, 0.65);
            playTargetCue(t, "ambient.weather.thunder", 0.95, 1.0);
          }
          if (player.isValid()) {
            const dMeters = Math.round(Math.hypot(nextPos.x - rangedState.start.x, nextPos.y - rangedState.start.y, nextPos.z - rangedState.start.z));
            setHeldActionBar(player, "§6§l★ 星神の覚醒！ §e" + dMeters + "m貫通 / 超新星" + novaCount + "体 HIT!", 1800, 3);
          }
        }
      }
    }
    // ----- フォールバック（将来の追加技用） -----
    else if (tr.active) {
      for (const target of getTargetsInBox(boxCenter, activeHitbox)) {
        if (hitEntityIds.has(target.id)) continue;
        hitEntityIds.add(target.id);
        applyDamageSafe(target, cfg.damage, player);
        applyImpulseSafe(target, forward.x, forward.z, cfg.knockbackH, cfg.knockbackV);
        applyEffectSafe(target, cfg.effectId, cfg.effectDurationSec, cfg.effectAmplifier);
      }
    }

    // 終了1ティック前からinstant_despawnで即消去し、最初のポーズが一瞬映り込むのを完全防止！
    if (activeStep >= activeTicks - 1) {
      system.clearRun(runId);
      castingPlayers.delete(player.id);
      if (stasisLockedPlayers.size > 0) {
        for (const tPlayer of stasisLockedPlayers.values()) {
          if (tPlayer && tPlayer.isValid()) {
            lockPlayerJump(tPlayer, false, 0);
          }
        }
        stasisLockedPlayers.clear();
      }
      if (mech === "dragon_dance_flight" && player.isValid()) {
        try { player.removeEffect("levitation"); } catch {}
      }
      setThirdPersonCamera(player, false);
      removeVfxEntitySafe(vfxEntity);
    }
  }, 1);
});

// ワールド再開・チャンク再読込時に残っていた透明な3D技エンティティを即消去
try {
  if (world.afterEvents.entityLoad) {
    world.afterEvents.entityLoad.subscribe((ev) => {
      const entity = ev.entity;
      if (!entity || !entity.isValid()) return;
      if (isElementalVfxModelEntity(entity) && !activeVfxIds.has(entity.id)) {
        removeVfxEntitySafe(entity);
      }
    });
  }
} catch {
  // 非対応環境ではタイマー＋定期スイープで自動消去
}

// .mcfunction 経由で呼べるガチャ・戦績・パッシブ・演出コマンド
system.afterEvents.scriptEventReceive.subscribe((ev) => {
  const player = ev.sourceEntity;
  if (!player || player.typeId !== "minecraft:player" || !player.isValid()) return;
  if (ev.id === "elemental:gacha_menu") {
    openGachaMenu(player);
  } else if (ev.id === "elemental:gacha") {
    runGachaPull(player, 1);
  } else if (ev.id === "elemental:gacha10") {
    runGachaPull(player, 10);
  } else if (ev.id === "elemental:profile") {
    showPlayerProfile(player);
  } else if (ev.id === "elemental:passive_next") {
    cycleEquippedPassive(player);
  } else if (ev.id === "elemental:cosmetic_menu") {
    openCosmeticMenu(player);
  } else if (ev.id === "elemental:cosmetic_next") {
    cycleCosmeticTier(player);
  } else if (ev.id === "elemental:coins_add") {
    addScore(player, "ec_coins", 500);
    const cLang = getPlayerLang(player);
    try {
      player.playSound("random.orb", { volume: 0.65, pitch: 1.5 });
      player.sendMessage(tr(cLang, "coinsAdded", { total: getScore(player, "ec_coins") }));
    } catch {
      // 無視
    }
  } else if (ev.id === "elemental:unlock_all") {
    unlockAllElementsForPlayer(player);
  } else if (ev.id === "elemental:dummy_spawn") {
    spawnTrainingDummy(player);
  } else if (ev.id === "elemental:dummy_clear") {
    clearTrainingDummies(player);
  } else if (ev.id === "elemental:ranking_spawn") {
    spawnKillRankingEntity(player);
  } else if (ev.id === "elemental:ranking_clear") {
    clearKillRankingEntities(player);
  } else if (ev.id === "elemental:dash_30") {
    launchPlayerForward30(player);
  }
});

// ワールド開始時のお知らせログ＆スコアボード初期化
world.afterEvents.worldInitialize.subscribe(() => {
  ensureScoreboards();
  system.runTimeout(() => cleanupAllDimensionsOrphanVfx(), 20);
  console.warn("[Elemental Craft PvP] ${ABILITIES.length}属性・${ABILITIES.length * 2}技＋コイン＆ガチャ＆ランク解放システムを読み込みました！");
});
`;
}

export function buildLangFile(lang: SupportedLang = 'ja'): string {
  return buildLocalizedLangFile(lang);
}

export function buildReadmeGuide(): string {
  return `================================================================
Elemental Craft PvP（統合版アドオン） 改造ガイド
================================================================

【導入方法】
1. ダウンロードした .mcaddon ファイルをダブルクリック（またはスマホで開く）
2. マインクラフト統合版が起動し、自動でビヘイビアー＆リソースパックがインポートされます
3. 実験的機能（ホリデークリエイター機能など）は基本オン不要です（安定版 @minecraft/server 1.14.0 で動作します）。もし古いバージョンでスクリプトが動かない場合のみ「ベータ API（Beta APIs）」をオンにしてください
4. ワールド内でチャット欄に次のタグコマンドを入力すると役職に就けます：
${ABILITIES.map((ab) => `   /tag @s add ${ab.roleTag}   → ${ab.styleJa}・${ab.nameJa}（武器: ${ab.weapon.nameJa} / HP+${ab.bonusHpHearts * 2}）`).join('\n')}
   ※タグを付けるだけで武器・スキル・ウルトが自動配布され、HPが増加し、
     画面下にスキルとウルトのクールタイムが常時表示されます！

【全アイテム一括取得コマンド】
   /function give_all

【役職切り替えコマンド】
${ABILITIES.map((ab) => `   /function role_${ab.roleTag}`).join('\n')}

【改造しやすいファイル構成】
■ ElementalPvP_BP（ビヘイビアーパック / 能力と当たり判定）
  - scripts/main.js
      → ROLE_CONFIG（役職タグ・HP増加・専用武器効果）と
        ABILITY_CONFIG（技威力・画面揺れ・自分への鈍足・当たり判定）を日本語コメント付きで集約。
  - items/*.json
      → 専用武器${ABILITIES.length}種＋技アイテム（巻物）${ABILITIES.length * 2}種の定義。
  - entities/*.json
      → 技の3Dモデルエンティティのcollision_box定義。

■ ElementalPvP_RP（リソースパック / 3Dモデルとテクスチャ）
  - models/entity/*.geo.json
      → 技＆専用3D武器モデルの立方体（Cube）とボーン座標。Blockbenchでそのまま開いて編集可能！
  - attachables/*.json
      → プレイヤーの右手に持たせる専用3D武器のアタッチャブル定義。
  - animations/*.animation.json
      → スキル・ウルト待機・ウルト発動・専用武器の振りかぶりスイングアニメーション。
  - textures/entity/*.png
      → 64x64ドットのテクスチャ画像（左上:メイン / 右上:サブ / 左下:発光芯 / 右下:暗部）。
   - texts/ja_JP.lang (en_US / zh_CN / ko_KR / es_ES も同梱)
       → ゲーム内の技名・アイテム名・練習用ダミー名。

【このアドオンの設計ポイント】
・全${ABILITIES.length}属性・${ABILITIES.length * 2}技に固有の挙動と役職ごとの出現時間（瞬発0.60秒〜長時間領域2.95秒）を実装
・パーティクルを大量に使わず、滑らかな3Dモデルのアニメーションで派手さを演出
・専用武器は左クリック＝通常攻撃、右クリック＝固有モーションの振り攻撃（スキル・奥義は各巻物アイテムで発動）
・技終了時は scale:[0,0,0] 保持と instant_despawn で残像・初期モデルの一瞬表示を完全防止
・すべてのウルトに1.4〜2.3秒の個性的な待機モーションがあり、何の技か事前に視認可能
・3Dモデルとスクリプト側のOBB当たり判定を完全同期
・PvPがもっと熱くなる演出：連続ヒットコンボ（音程上昇＆5ヒットで短時間加速）、ジャンプ落下／3連撃の会心ヒット（CRIT +2 dmg）、キル時のスキルCT即回復＆奥義CT30%短縮＆連勝演出、奥義構え時の周囲警告＆解放リング、スキル／奥義の解禁チャイム通知
・コイン経済＆ガチャ＆ランク解放：
   排出率：SSR 5%（うち60%で特殊5属性解放）/ SR 20%（うち60%で追加5属性解放）/ R 75%（25回天井SSR確定）
   元素ガチャの巻物を右クリック → ガチャ（1回/10連）・パッシブ装備/解除・解放属性の確認・練習用ダミー・キル演出・言語切替UIが開きます！
   /function gacha_menu    → 同じ管理UIを開く
   /function gacha         → 300コインで1回ガチャ
   /function gacha_10      → 2900コインで10連ガチャ（100コインお得）
   /function profile       → 所持コイン・累計キル・ランク・解放属性・装備パッシブ・天井を確認
   /function passive_next  → 解放済みパッシブを切り替え装備
   /function cosmetic_menu → 称号（名前の左側）・キル演出・自身パーティクルを自由変更/OFF
   /function cosmetic_next → キル演出を順番に切り替え（OFF含む）
   /function dummy_spawn   → 目の前にDPS計測用の練習用ダミーを設置
   /function dummy_clear   → すべての練習用ダミーを撤去
   /function ranking_spawn → 目の前にキル数ランキングの浮き文字を設置（自動更新）
   /function ranking_clear → すべてのキル数ランキング表示を撤去
   /function coins_add     → テスト用 +500 コイン付与
   /function unlock_all    → テスト用 追加14属性（SR5＋SSR5＋キル解放4: 50/100/500/1000）を全解放
`;
}

export function buildManifestBp(uuids: PackUuids = createFreshPackUuids()): string {
  return JSON.stringify(
    {
      format_version: 2,
      header: {
        name: 'Elemental Craft PvP [BP]',
        description: `アバター元素モチーフの${ABILITIES.length}属性PvP能力（日本語コメント付き・改造しやすい設計）`,
        uuid: uuids.bpHeader,
        version: [1, 0, 0],
        min_engine_version: [1, 20, 80],
      },
      modules: [
        {
          type: 'data',
          uuid: uuids.bpDataModule,
          version: [1, 0, 0],
        },
        {
          type: 'script',
          language: 'javascript',
          uuid: uuids.bpScriptModule,
          version: [1, 0, 0],
          entry: 'scripts/main.js',
        },
      ],
      dependencies: [
        {
          uuid: uuids.rpHeader,
          version: [1, 0, 0],
        },
        {
          module_name: '@minecraft/server',
          version: '1.14.0',
        },
        {
          module_name: '@minecraft/server-ui',
          version: '1.3.0',
        },
      ],
    },
    null,
    2
  );
}

export function buildManifestRp(uuids: PackUuids = createFreshPackUuids()): string {
  return JSON.stringify(
    {
      format_version: 2,
      header: {
        name: 'Elemental Craft PvP [RP / テクスチャ]',
        description: `${ABILITIES.length}属性の3Dモデル・滑らかなアニメーション・独自ピクセルテクスチャパック`,
        uuid: uuids.rpHeader,
        version: [1, 0, 0],
        min_engine_version: [1, 20, 80],
      },
      modules: [
        {
          type: 'resources',
          uuid: uuids.rpModule,
          version: [1, 0, 0],
        },
      ],
    },
    null,
    2
  );
}

function populateBehaviorPack(
  folder: JSZip,
  paramsMap: AbilityParamsMap,
  iconBytes: Uint8Array,
  uuids: PackUuids
) {
  folder.file('manifest.json', buildManifestBp(uuids));
  folder.file('pack_icon.png', iconBytes);
  folder.file('scripts/main.js', buildMainScriptJs(paramsMap));
  folder.file('README_改造ガイド.txt', buildReadmeGuide());

  const giveLines: string[] = [];

  for (const ab of ABILITIES) {
    const p = paramsMap[ab.id];
    const skillIcon = `elemental_${ab.id}_skill`;
    const ultIcon = `elemental_${ab.id}_ult`;

    folder.file(
      `items/${ab.id}_weapon.json`,
      buildWeaponItemJson(
        ab.weapon.itemId,
        ab.weapon.iconName,
        `[${ab.styleJa}・武器] ${ab.weapon.nameJa}`,
        p.weaponDamage,
        p.weaponSwingCooldownSec
      )
    );
    folder.file(
      `items/${ab.id}_skill.json`,
      buildBehaviorItemJson(ab.itemSkillId, skillIcon, `[${ab.styleJa}] ${ab.skill.nameJa}`)
    );
    folder.file(
      `items/${ab.id}_ult.json`,
      buildBehaviorItemJson(ab.itemUltId, ultIcon, `[${ab.styleJa}・奥義] ${ab.ult.nameJa}`)
    );

    folder.file(
      `entities/${ab.id}_skill.json`,
      buildBehaviorEntityJson(
        ab.entitySkillId,
        p.skill.hitboxWidth,
        p.skill.hitboxHeight,
        false,
        Math.max(10, (p.skill.castTimeSec + p.skill.activeDurationSec) * 2 + 4)
      )
    );
    folder.file(
      `entities/${ab.id}_ult.json`,
      buildBehaviorEntityJson(
        ab.entityUltId,
        p.ult.hitboxWidth * ULT_MODEL_SCALE,
        p.ult.hitboxHeight * ULT_MODEL_SCALE,
        true,
        Math.max(10, (p.ult.castTimeSec + p.ult.activeDurationSec) * 2 + 4)
      )
    );

    // Role switch helper function (strips other role tags & adds this role tag)
    const removeLines = ABILITIES.filter((other) => other.id !== ab.id).map(
      (other) => `tag @s remove ${other.roleTag}`
    );
    folder.file(
      `functions/role_${ab.roleTag}.mcfunction`,
      [...removeLines, `tag @s add ${ab.roleTag}`].join('\n') + '\n'
    );

    giveLines.push(`give @s ${ab.weapon.itemId}`);
    giveLines.push(`give @s ${ab.itemSkillId}`);
    giveLines.push(`give @s ${ab.itemUltId}`);
  }

  giveLines.push('give @s elemental:gacha_scroll');
  folder.file(
    'items/gacha_scroll.json',
    buildBehaviorItemJson('elemental:gacha_scroll', 'elemental_gacha_scroll', '§6元素ガチャの巻物')
  );
  folder.file('functions/gacha_menu.mcfunction', 'scriptevent elemental:gacha_menu open\n');
  folder.file('functions/gacha.mcfunction', 'scriptevent elemental:gacha pull\n');
  folder.file('functions/gacha_10.mcfunction', 'scriptevent elemental:gacha10 pull\n');
  folder.file('functions/profile.mcfunction', 'scriptevent elemental:profile show\n');
  folder.file('functions/passive_next.mcfunction', 'scriptevent elemental:passive_next next\n');
  folder.file('functions/cosmetic_menu.mcfunction', 'scriptevent elemental:cosmetic_menu open\n');
  folder.file('functions/cosmetic_next.mcfunction', 'scriptevent elemental:cosmetic_next next\n');
  folder.file('entities/training_dummy.json', buildTrainingDummyBehaviorEntityJson());
  folder.file('functions/dummy_spawn.mcfunction', 'scriptevent elemental:dummy_spawn spawn\n');
  folder.file('functions/dummy_clear.mcfunction', 'scriptevent elemental:dummy_clear clear\n');
  folder.file('entities/ranking_text.json', buildRankingTextBehaviorEntityJson());
  folder.file('functions/ranking_spawn.mcfunction', 'scriptevent elemental:ranking_spawn spawn\n');
  folder.file('functions/ranking_clear.mcfunction', 'scriptevent elemental:ranking_clear clear\n');
  folder.file('entities/label_pvp.json', buildFloatingLabelBehaviorEntityJson('pvp'));
  folder.file('entities/label_1v1.json', buildFloatingLabelBehaviorEntityJson('1v1'));
  folder.file('functions/dash_30.mcfunction', 'scriptevent elemental:dash_30 go\n');
  folder.file('functions/coins_add.mcfunction', 'scriptevent elemental:coins_add add\n');
  folder.file('functions/unlock_all.mcfunction', 'scriptevent elemental:unlock_all all\n');
  folder.file('functions/give_all.mcfunction', giveLines.join('\n') + '\n');
}

async function populateResourcePack(
  folder: JSZip,
  paramsMap: AbilityParamsMap,
  iconBytes: Uint8Array,
  uuids: PackUuids,
  weaponMode: WeaponExportMode = '3d'
) {
  folder.file('manifest.json', buildManifestRp(uuids));
  folder.file('pack_icon.png', iconBytes);
  for (const lang of SUPPORTED_LANGS) {
    const code = BEDROCK_LANG_CODES[lang];
    folder.file(`texts/${code}.lang`, buildLangFile(lang));
  }
  folder.file(
    'texts/languages.json',
    JSON.stringify(
      SUPPORTED_LANGS.map((l) => BEDROCK_LANG_CODES[l]),
      null,
      2
    )
  );

  const itemTextureData: Record<string, { textures: string }> = {};

  for (const ab of ABILITIES) {
    const p = paramsMap[ab.id];

    // 3D Geometry files (.geo.json)
    folder.file(
      `models/entity/elemental_${ab.id}_skill.geo.json`,
      buildGeometryJson(`geometry.elemental_${ab.id}_skill`, ab.skillBones)
    );
    folder.file(
      `models/entity/elemental_${ab.id}_ult.geo.json`,
      buildGeometryJson(`geometry.elemental_${ab.id}_ult`, ab.ultBones)
    );

    // Smooth Animations (.animation.json)
    folder.file(
      `animations/elemental_${ab.id}.animation.json`,
      buildAnimationJson(ab, p)
    );

    // Animation Controllers
    folder.file(
      `animation_controllers/elemental_${ab.id}_skill.animation_controller.json`,
      buildAnimationControllerJson(ab, false)
    );
    folder.file(
      `animation_controllers/elemental_${ab.id}_ult.animation_controller.json`,
      buildAnimationControllerJson(ab, true)
    );

    // Render Controllers
    folder.file(
      `render_controllers/elemental_${ab.id}_skill.render_controller.json`,
      buildRenderControllerJson(ab, false)
    );
    folder.file(
      `render_controllers/elemental_${ab.id}_ult.render_controller.json`,
      buildRenderControllerJson(ab, true)
    );

    // Client Entity JSONs
    folder.file(
      `entity/${ab.id}_skill.entity.json`,
      buildClientEntityJson(ab, false)
    );
    folder.file(
      `entity/${ab.id}_ult.entity.json`,
      buildClientEntityJson(ab, true)
    );

    // 3D Signature Weapon Attachable (always exported for every role in enlarged 3D)
    void weaponMode;
    folder.file(
      `models/entity/elemental_${ab.id}_weapon.geo.json`,
      buildWeaponGeometryJson(ab)
    );
    folder.file(
      `animations/elemental_${ab.id}_weapon.animation.json`,
      buildWeaponAnimationJson(ab, p)
    );
    folder.file(
      `animation_controllers/elemental_${ab.id}_weapon.animation_controller.json`,
      buildWeaponAnimationControllerJson(ab)
    );
    folder.file(
      `render_controllers/elemental_${ab.id}_weapon.render_controller.json`,
      buildWeaponRenderControllerJson(ab)
    );
    folder.file(
      `attachables/${ab.id}_weapon.json`,
      buildWeaponAttachableJson(ab)
    );

    // Procedural Minecraft PNG entity atlas texture (64x64)
    const entityBytes = await canvasToPngBytes(createEntityTextureCanvas(ab));
    folder.file(`textures/entity/elemental_${ab.id}.png`, entityBytes);

    // Procedural 16x16 weapon & item scroll textures
    const weaponIconBytes = await canvasToPngBytes(createWeaponIconCanvas(ab));
    const skillIconBytes = await canvasToPngBytes(createItemIconCanvas(ab, false));
    const ultIconBytes = await canvasToPngBytes(createItemIconCanvas(ab, true));
    folder.file(`textures/items/${ab.weapon.iconName}.png`, weaponIconBytes);
    folder.file(`textures/items/elemental_${ab.id}_skill.png`, skillIconBytes);
    folder.file(`textures/items/elemental_${ab.id}_ult.png`, ultIconBytes);

    itemTextureData[ab.weapon.iconName] = {
      textures: `textures/items/${ab.weapon.iconName}`,
    };
    itemTextureData[`elemental_${ab.id}_skill`] = {
      textures: `textures/items/elemental_${ab.id}_skill`,
    };
    itemTextureData[`elemental_${ab.id}_ult`] = {
      textures: `textures/items/elemental_${ab.id}_ult`,
    };
  }

  const gachaIconBytes = await canvasToPngBytes(createGachaIconCanvas());
  folder.file('textures/items/elemental_gacha_scroll.png', gachaIconBytes);
  itemTextureData['elemental_gacha_scroll'] = {
    textures: 'textures/items/elemental_gacha_scroll',
  };

  // Training dummy RP assets
  folder.file(
    'models/entity/elemental_training_dummy.geo.json',
    buildTrainingDummyGeometryJson()
  );
  folder.file(
    'render_controllers/elemental_training_dummy.render_controller.json',
    buildTrainingDummyRenderControllerJson()
  );
  folder.file(
    'entity/training_dummy.entity.json',
    buildTrainingDummyClientEntityJson()
  );
  const dummyBytes = await canvasToPngBytes(createTrainingDummyTextureCanvas());
  folder.file('textures/entity/elemental_training_dummy.png', dummyBytes);

  // Floating kill ranking hologram RP assets
  folder.file(
    'models/entity/elemental_ranking_text.geo.json',
    buildRankingTextGeometryJson()
  );
  folder.file(
    'render_controllers/elemental_ranking_text.render_controller.json',
    buildRankingTextRenderControllerJson()
  );
  folder.file(
    'entity/ranking_text.entity.json',
    buildRankingTextClientEntityJson()
  );
  const rankingTexBytes = await canvasToPngBytes(createRankingTextTextureCanvas());
  folder.file('textures/entity/elemental_ranking_text.png', rankingTexBytes);

  // Hide vanilla yellow/red item-lock borders for locked (undroppable) items
  folder.file('textures/ui/item_lock_yellow.png', rankingTexBytes);
  folder.file('textures/ui/item_lock_red.png', rankingTexBytes);

  // 3D voxel emissive floating labels for pvp / 1v1 armor stands (same pipeline as ult 3D models)
  folder.file(
    'animations/elemental_label.animation.json',
    buildFloatingLabelAnimationJson()
  );
  for (const kind of ['pvp', '1v1'] as const) {
    folder.file(
      `models/entity/elemental_label_${kind}.geo.json`,
      buildFloatingLabelGeometryJson(kind)
    );
    folder.file(
      `render_controllers/elemental_label_${kind}.render_controller.json`,
      buildFloatingLabelRenderControllerJson(kind)
    );
    folder.file(
      `entity/label_${kind}.entity.json`,
      buildFloatingLabelClientEntityJson(kind)
    );
    const labelTexBytes = await canvasToPngBytes(createFloatingLabelTextureCanvas(kind));
    folder.file(`textures/entity/elemental_label_${kind}.png`, labelTexBytes);
  }

  folder.file(
    'animations/elemental_player.animation.json',
    buildPlayerAnimationsJson(paramsMap)
  );

  folder.file(
    'textures/item_texture.json',
    JSON.stringify(
      {
        resource_pack_name: 'Elemental Craft PvP',
        texture_name: 'atlas.items',
        texture_data: itemTextureData,
      },
      null,
      2
    )
  );
}

function triggerBlobDownload(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(url), 2500);
}

export async function downloadMcAddon(
  paramsMap: AbilityParamsMap,
  weaponMode: WeaponExportMode = '3d'
): Promise<void> {
  const uuids = createFreshPackUuids();
  const iconBytes = await canvasToPngBytes(createPackIconCanvas());
  const root = new JSZip();
  const bpFolder = root.folder('ElementalPvP_BP')!;
  const rpFolder = root.folder('ElementalPvP_RP')!;

  populateBehaviorPack(bpFolder, paramsMap, iconBytes, uuids);
  await populateResourcePack(rpFolder, paramsMap, iconBytes, uuids, weaponMode);

  const blob = await root.generateAsync({ type: 'blob' });
  triggerBlobDownload(blob, 'ElementalCraft_PvP.mcaddon');
}

export async function downloadBehaviorPack(paramsMap: AbilityParamsMap): Promise<void> {
  const uuids = createFreshPackUuids();
  const iconBytes = await canvasToPngBytes(createPackIconCanvas());
  const bpZip = new JSZip();
  populateBehaviorPack(bpZip, paramsMap, iconBytes, uuids);
  const blob = await bpZip.generateAsync({ type: 'blob' });
  triggerBlobDownload(blob, 'ElementalCraft_BP.mcpack');
}

export async function downloadResourcePack(
  paramsMap: AbilityParamsMap,
  weaponMode: WeaponExportMode = '3d'
): Promise<void> {
  const uuids = createFreshPackUuids();
  const iconBytes = await canvasToPngBytes(createPackIconCanvas());
  const rpZip = new JSZip();
  await populateResourcePack(rpZip, paramsMap, iconBytes, uuids, weaponMode);
  const blob = await rpZip.generateAsync({ type: 'blob' });
  triggerBlobDownload(blob, 'ElementalCraft_RP_Texture.mcpack');
}

export function downloadTextFile(filename: string, content: string): void {
  const blob = new Blob([content], { type: 'text/plain;charset=utf-8' });
  triggerBlobDownload(blob, filename);
}
