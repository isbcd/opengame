import { V2_HOOK_IDS, V2_SIGNIN_METHODS } from './enums.ts';
import { V2_AUTH_JOURNEY_STAGES, type V2AuthJourneyStage } from './auth-journey-enums.ts';
import type { V2HookId, V2SigninMethod } from './enums.ts';

export interface V2AuthJourneyStageProps {
  journey_id: string;
  stage: V2AuthJourneyStage;
  method: V2SigninMethod;
  hook_id?: V2HookId;
  entry_id?: string;
  attempt_id?: string;
}

const ID_FIELD = { type: 'string', maxLength: 128, pattern: /^[A-Za-z0-9._:@/-]+$/ } as const;

export const AUTH_JOURNEY_STAGE_EVENT_SPEC = {
  name: 'auth_journey_stage_reached',
  priority: 'P0',
  emitter: 'server',
  owner: 'opendesign_server',
  requireTraceId: false,
  fields: {
    journey_id: { type: 'uuid', required: true },
    stage: { type: 'enum', required: true, enumValues: V2_AUTH_JOURNEY_STAGES, enumGroup: 'auth_journey_stage_reached' },
    method: { type: 'enum', required: true, enumValues: V2_SIGNIN_METHODS, enumGroup: 'signin_method' },
    hook_id: { type: 'enum', enumValues: V2_HOOK_IDS, enumGroup: 'hook_id' },
    entry_id: ID_FIELD,
    attempt_id: ID_FIELD,
  },
} as const;
