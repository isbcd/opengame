import type { VisualReviewGuidance } from './visual-verification.ts';

export class GameError extends Error {
  status: number;
  code?: string;
  applied?: boolean;
  visualVerification?: 'degraded';
  visualVerificationReason?: string;
  visualReview?: VisualReviewGuidance;
  constructor(message: string, status = 400, code?: string, applied?: boolean) {
    super(message);
    this.status = status;
    if (code) this.code = code;
    if (applied !== undefined) this.applied = applied;
  }
}
