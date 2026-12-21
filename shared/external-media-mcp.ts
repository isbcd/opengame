/** Tools offered to external clients of hosted OpenGame. Pilot uses its own turn-scoped contract. */
export const externalMediaTools = [
  {
    name: 'openmotion_media_use',
    description: 'Inspect media providers and discover image, video and audio models. Use reference for provider guidance and models for model IDs and input schemas.',
    actions: ['inspect', 'reference', 'models'],
    fields: ['provider', 'refresh', 'query', 'modality', 'mode', 'offset', 'limit'],
  },
  {
    name: 'openmotion_assets_use',
    description: 'Generate media in workspace Assets with a model ID and a stable requestId. Poll status using the original jobId. Use get for metadata and read for the saved version’s file URL. Download from this server using the same bearer token.',
    actions: ['generate', 'jobs', 'status', 'get', 'read', 'cancel', 'retry_save', 'resume'],
    fields: ['requestId', 'assetId', 'versionId', 'parentVersionId', 'jobId', 'model', 'modality',
      'mode', 'audioKind', 'prompt', 'name', 'parameters', 'references', 'requireSignupGrant', 'offset', 'limit'],
  },
];

export const signupCreditLimit = 'Signup limits also apply when requireSignupGrant is omitted.';

function signupCreditFlow(request: string) {
  return `Check ${externalMediaTools[0].name} action=inspect for an active grant and an eligible model. ${request} via ${externalMediaTools[1].name} action=generate with requireSignupGrant=true and a unique requestId. Poll action=status with the same jobId. Show signupImageCredit if present. If credit runs out, show pricing and stop. If action=generate returns signup_grant_restricted before enqueue, no job exists. Do not poll. retryable=false means never repeat the unchanged request. Show the allowed choices and defaultValue from the message. After confirmation, change quality or size to an allowed value or its default and submit with a new requestId.`;
}

export const signupCreditInstruction = signupCreditFlow('Generate one yellow flower');
export const signupCreditPolicy = signupCreditFlow("Submit the user's requested image once");
