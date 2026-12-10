import type * as SentryTypes from '@sentry/react';
import type { ErrorInfo } from 'react';
import {
  sentryPlugin,
  type SentryBrowserSdkLike as LensSentrySdkLike,
  type SentryPluginOptions,
} from '@powerformer/lens/plugins/sentry';
import {
  readBrowserObservabilityConfig,
  type BrowserObservabilityConfig,
} from './config.ts';
import {
  sanitizeText,
  shouldDropBrowserEvent,
  type SentryLikeEvent,
} from './sanitize.ts';

const MAX_QUEUED_BOOT_OPERATIONS = 50;
const FIRST_PARTY_CDN_ORIGIN = 'https://r.open-design.ai';
// These API families can redirect to presigned storage. Trace headers attached
// on the first hop travel to the bucket and turn a simple GET into a preflight.
const storageRoutes = [
  /projects\/[^/?#]+\/(?:preview|sprite-sheet|image-thumbnail|thumbnail|renders\/file)/,
  /assets\/[^/?#]+\/versions\/[^/?#]+\/(?:file|thumbnail)/,
  // `file` serves the same presigned redirect as `view` and `download`.
  /(?:render|exports)\/[^/?#]+\/(?:view|download|file)/,
  /project-archives\/[^/?#]+\/file/,
  /templates\/[^/?#]+\/(?:source|poster|preview)/,
  /template-source/,
].map(route => route.source).join('|');
// `/cloud-api/` carries Super Agent and other migrated API groups (OPEND-6849).
const apiPrefix = '/(?:api|motion-api|cloud-api)/';
const storagePath = `${apiPrefix}(?:${storageRoutes})(?=[/?#]|$)`;
/** Shared RegExp matching API paths that redirect to presigned object storage (must not receive custom trace/session headers). */
export const PRESIGNED_STORAGE_REDIRECT_PATH_PATTERN = new RegExp(
  `^(?:https?://[^/?#]+)?${storagePath}`,
  'i',
);

export interface SentryBrowserSdkLike {
  init: typeof SentryTypes.init;
  browserTracingIntegration: typeof SentryTypes.browserTracingIntegration;
  captureException: typeof SentryTypes.captureException;
  captureReactException: typeof SentryTypes.captureReactException;
  reactErrorHandler: typeof SentryTypes.reactErrorHandler;
  setUser: typeof SentryTypes.setUser;
  setTag: typeof SentryTypes.setTag;
  setContext: typeof SentryTypes.setContext;
  addBreadcrumb: typeof SentryTypes.addBreadcrumb;
  flush: typeof SentryTypes.flush;
  metrics: typeof SentryTypes.metrics;
  withScope?: typeof SentryTypes.withScope;
}

export interface InitBrowserObservabilityOptions {
  readonly config?: BrowserObservabilityConfig | null;
  readonly sdk?: SentryBrowserSdkLike;
  readonly loader?: () => Promise<SentryBrowserSdkLike>;
}

export interface ObservabilityContextPatch {
  readonly userId?: string | null;
  readonly workspaceId?: string | null;
  readonly workspaceRole?: string | null;
  readonly projectId?: string | null;
  readonly sessionId?: string | null;
  readonly tracertSessionId?: string | null;
  readonly scopeId?: string | null;
  readonly page?: string | null;
  readonly authMode?: string | null;
  readonly hostKind?: 'desktop' | 'connect-script' | 'web' | null;
  readonly shellVersion?: string | null;
  readonly hostPlatform?: string | null;
  readonly releaseChannel?: string | null;
}

export interface CaptureExceptionContext {
  readonly area?: string;
  readonly tags?: Record<string, string>;
  readonly extra?: Record<string, unknown>;
  /** Event severity; Sentry defaults to `error`. */
  readonly level?: 'error' | 'warning';
  /** Groups events by a stable key instead of the stack trace of the reporting call. */
  readonly fingerprint?: readonly string[];
  /**
   * The error text may quote what the person typed or a credential (OPEND-6849). The event keeps known error types
   * (others become `Error`), stack frames, the given tags and extras, and the route pattern of the page. It drops the
   * error message (well-known engine messages keep their wording without names), the page path and query, the
   * Referer, breadcrumb text, and every request URL segment that is not a fixed route word. A thrown value that is
   * not an `Error` is reported as an `Error` naming only its kind.
   */
  readonly strictPrivacy?: boolean;
}

export interface PerformanceMetricOptions {
  readonly unit?: 'millisecond' | 'second' | 'none' | 'ratio';
  readonly attributes?: Record<string, string | number | boolean>;
}

export interface ObservabilityBreadcrumbInput {
  readonly category: string;
  readonly message?: string;
  readonly level?: 'info' | 'warning' | 'error';
  readonly data?: Record<string, string | number | boolean>;
}

type LensBeforeSend = NonNullable<SentryPluginOptions['beforeSend']>;
type SentryEvent = Parameters<LensBeforeSend>[0];
type SentryEventHint = Parameters<LensBeforeSend>[1];
type SentryBreadcrumb = NonNullable<SentryEvent['breadcrumbs']>[number];

type QueuedOperation =
  | { readonly kind: 'exception'; readonly error: unknown; readonly context: CaptureExceptionContext }
  | {
      readonly kind: 'react_boundary';
      readonly error: Error;
      readonly componentStack?: string;
      readonly boundaryName: string;
      readonly context?: CaptureExceptionContext;
    }
  | { readonly kind: 'metric'; readonly name: string; readonly value: number; readonly options: PerformanceMetricOptions }
  | { readonly kind: 'breadcrumb'; readonly breadcrumb: ObservabilityBreadcrumbInput };

let activeSdk: SentryBrowserSdkLike | null = null;
let activeMonitorReset: (() => void) | null = null;
let activeConfig: BrowserObservabilityConfig | null = null;
let enabled = false;
let loadPromise: Promise<boolean> | null = null;
let pendingContext: ObservabilityContextPatch = {};
let queuedOperations: QueuedOperation[] = [];
let removeEarlyBootListeners: (() => void) | null = null;
let bootEpoch = 0;
let liveIdentityProvider: (() => { userId: string | null; sessionId: string | null; anonymousId: string | null }) | null = null;
/** Errors reported with `strictPrivacy`; their events are redacted in `beforeSend`. */
let strictPrivacyErrors = new WeakSet<object>();
let routeResolver: ((pathname: string) => string | null) | null = null;

export function registerObservabilityIdentityProvider(
  provider: (() => { userId: string | null; sessionId: string | null; anonymousId: string | null }) | null,
): void {
  liveIdentityProvider = provider;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function resolveTracePropagationTargets(
  config: BrowserObservabilityConfig,
): Array<string | RegExp> {
  if (config.tracePropagationTargets && config.tracePropagationTargets.length > 0) {
    // Sentry tests custom strings as substrings, against the full URL and,
    // for same-origin requests, the pathname. Exclude redirects in both forms.
    return config.tracePropagationTargets.map(target => new RegExp(
      `^(?!(?:https?://[^/?#]+)?${storagePath}).*${escapeRegExp(target)}`, 'i',
    ));
  }
  // A pathname target matches only same-origin requests in the browser SDK.
  return [new RegExp(`^(?!${storagePath})${apiPrefix}`)];
}

function resolveBrowserAppName(): string {
  const rawProduct =
    typeof globalThis !== 'undefined'
      ? (globalThis as { __OM_SOURCE_PRODUCT__?: unknown }).__OM_SOURCE_PRODUCT__
      : undefined;
  const sourceProduct = typeof rawProduct === 'string' ? rawProduct.trim() : '';
  const product = sourceProduct === 'openmotion' || sourceProduct === 'opengame' ? sourceProduct : 'opengame';
  return `${product}-cloud-web`;
}

function isEmbeddedPresentation(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    return new URLSearchParams(window.location.search).get('embed') === '1';
  } catch {
    return false;
  }
}

function enqueueOperation(op: QueuedOperation): void {
  if (queuedOperations.length >= MAX_QUEUED_BOOT_OPERATIONS) return;
  queuedOperations.push(op);
}

function applyContextToSdk(sdk: SentryBrowserSdkLike, patch: ObservabilityContextPatch): void {
  if ('userId' in patch) {
    const id = patch.userId?.trim();
    sdk.setUser(id ? { id } : null);
  }
  if ('workspaceId' in patch) {
    sdk.setTag('workspace_id', patch.workspaceId?.trim() || undefined);
  }
  if ('workspaceRole' in patch) {
    sdk.setTag('workspace_role', patch.workspaceRole?.trim() || undefined);
  }
  if ('projectId' in patch) {
    sdk.setTag('project_id', patch.projectId?.trim() || undefined);
  }
  if ('authMode' in patch) {
    sdk.setTag('auth_mode', patch.authMode?.trim() || undefined);
  }
  if ('page' in patch) {
    sdk.setTag('studio_page', patch.page?.trim() || undefined);
  }
  if ('hostKind' in patch) {
    sdk.setTag('host_kind', patch.hostKind?.trim() || undefined);
  }
  if ('shellVersion' in patch) {
    sdk.setTag('shell_version', patch.shellVersion?.trim() || undefined);
  }
  if ('hostPlatform' in patch) {
    sdk.setTag('host_platform', patch.hostPlatform?.trim() || undefined);
  }
  if ('releaseChannel' in patch) {
    sdk.setTag('release_channel', patch.releaseChannel?.trim() || undefined);
  }
  if ('sessionId' in patch) {
    sdk.setContext(
      'studio_session',
      patch.sessionId?.trim() ? { session_id: patch.sessionId.trim() } : null,
    );
  }
  if ('tracertSessionId' in patch) {
    sdk.setTag('session_id', patch.tracertSessionId?.trim() || undefined);
  }
  if ('scopeId' in patch) {
    sdk.setTag('scope_id', patch.scopeId?.trim() || undefined);
  }
}

function replayQueuedOperations(sdk: SentryBrowserSdkLike): void {
  const contextSnapshot = pendingContext;
  pendingContext = {};
  if (Object.keys(contextSnapshot).length > 0) {
    applyContextToSdk(sdk, contextSnapshot);
  }

  const pending = queuedOperations;
  queuedOperations = [];
  for (const op of pending) {
    try {
      if (op.kind === 'breadcrumb') {
        sdk.addBreadcrumb({
          category: op.breadcrumb.category,
          ...(op.breadcrumb.message ? { message: sanitizeText(op.breadcrumb.message) } : {}),
          ...(op.breadcrumb.level ? { level: op.breadcrumb.level } : {}),
          ...(op.breadcrumb.data ? { data: op.breadcrumb.data } : {}),
        });
      } else if (op.kind === 'metric') {
        sdk.metrics.distribution(op.name, op.value, {
          ...(op.options.unit ? { unit: op.options.unit } : {}),
          ...(op.options.attributes ? { attributes: op.options.attributes } : {}),
        });
      } else if (op.kind === 'react_boundary') {
        captureBoundaryWithSdk(sdk, op.error, op.componentStack, op.boundaryName, op.context);
      } else if (op.kind === 'exception') {
        sdk.captureException(op.error, toCaptureContext(op.context));
      }
    } catch {
      // Never allow buffered telemetry replay to throw.
    }
  }
}

function installEarlyBootListeners(): () => void {
  if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') {
    return () => {};
  }
  const onError = (event: ErrorEvent) => {
    const err = event.error instanceof Error ? event.error : new Error(event.message || 'Unhandled error');
    enqueueOperation({ kind: 'exception', error: err, context: { area: 'early_boot_error' } });
  };
  const onRejection = (event: PromiseRejectionEvent) => {
    const err = event.reason instanceof Error ? event.reason : new Error(String(event.reason));
    enqueueOperation({ kind: 'exception', error: err, context: { area: 'early_boot_rejection' } });
  };
  window.addEventListener('error', onError);
  window.addEventListener('unhandledrejection', onRejection);
  return () => {
    window.removeEventListener('error', onError);
    window.removeEventListener('unhandledrejection', onRejection);
  };
}

function initializeSdkInstance(
  sdk: SentryBrowserSdkLike,
  config: BrowserObservabilityConfig,
): boolean {
  try {
    // Delegate Sentry initialization to Lens `sentryPlugin` so `propagateTraceparent: true`,
    // `/t/events` anti-loop filtering, PII scrubbing, session error quota, and live `session_id`
    // linkage are enabled uniformly by default, while also preserving OpenGame's preview-path
    // suppression on transactions (`beforeSendTransaction`).
    const wrappedSdk: SentryBrowserSdkLike = {
      ...sdk,
      init(initOptions) {
        const prevBeforeSendTransaction = initOptions.beforeSendTransaction;
        return sdk.init({
          ...initOptions,
          beforeSendTransaction(event, hint) {
            if (shouldDropBrowserEvent(event as unknown as SentryLikeEvent, { previewOrigin: config.previewOrigin })) {
              return null;
            }
            return typeof prevBeforeSendTransaction === 'function'
              ? prevBeforeSendTransaction(event, hint)
              : event;
          },
        });
      },
    };
    const previewExcludeUrls: Array<string | RegExp> = config.previewOrigin
      ? [config.previewOrigin]
      : [];
    const resourceErrorTargets: Array<string | RegExp> =
      typeof window !== 'undefined' && window.location?.origin && window.location.origin !== 'null'
        ? [window.location.origin, /^\//, FIRST_PARTY_CDN_ORIGIN]
        : [/^\//, FIRST_PARTY_CDN_ORIGIN];
    const monitor = sentryPlugin({
      sdk: wrappedSdk as unknown as LensSentrySdkLike,
      dsn: config.dsn,
      tracesSampleRate: config.tracesSampleRate,
      tracePropagationTargets: resolveTracePropagationTargets(config),
      storageRedirectPaths: [PRESIGNED_STORAGE_REDIRECT_PATH_PATTERN],
      previewOrigin: config.previewOrigin ?? null,
      replay: false,
      captureHttpErrors: {
        enabled: true,
        ...(previewExcludeUrls.length > 0 ? { excludeUrls: previewExcludeUrls } : {}),
      },
      captureResourceErrors: {
        enabled: true,
        targets: resourceErrorTargets,
        ...(previewExcludeUrls.length > 0 ? { excludeUrls: previewExcludeUrls } : {}),
      },
      // Runs after Lens has sanitized the event and applied the session error quota.
      beforeSend: redactStrictPrivacyEvent,
    });

    monitor.init({
      app: resolveBrowserAppName(),
      environment: config.environment,
      ...(config.release ? { release: config.release } : {}),
      consent: 'granted',
      getIdentity: () =>
        liveIdentityProvider?.() ?? { userId: null, sessionId: null, anonymousId: null },
    });

    sdk.setTag('app_surface', 'studio-web');
    sdk.setTag('deployment_mode', config.deploymentMode ?? 'cloud-container');
    if (config.appVersion) sdk.setTag('app_version', config.appVersion);
    sdk.setTag('embedded', isEmbeddedPresentation() ? 'true' : 'false');

    activeSdk = sdk;
    activeMonitorReset = () => monitor.setConsent('denied');
    removeEarlyBootListeners?.();
    removeEarlyBootListeners = null;
    replayQueuedOperations(sdk);
    return true;
  } catch {
    removeEarlyBootListeners?.();
    removeEarlyBootListeners = null;
    enabled = false;
    activeConfig = null;
    activeSdk = null;
    activeMonitorReset = null;
    pendingContext = {};
    queuedOperations = [];
    return false;
  }
}

/**
 * Initializes Web Sentry from runtime-injected config (`window.__OPENMOTION_OBSERVABILITY__`)
 * or an explicitly supplied config object.
 *
 * When unconfigured (no DSN), returns `false` synchronously and never imports `@sentry/react`,
 * guaranteeing zero bundle download and zero network overhead for local/self-hosted users.
 * When configured, lazily code-splits and loads `@sentry/react` while buffering any early
 * errors, context tags, or metrics until initialization finishes.
 */
export function initBrowserObservability(
  options: InitBrowserObservabilityOptions = {},
): boolean {
  if (enabled) return true;

  const config =
    options.config !== undefined ? options.config : readBrowserObservabilityConfig();
  if (!config) return false;

  enabled = true;
  activeConfig = config;
  const currentEpoch = ++bootEpoch;

  if (options.sdk) {
    const ok = initializeSdkInstance(options.sdk, config);
    loadPromise = Promise.resolve(ok);
    return ok;
  }

  removeEarlyBootListeners = installEarlyBootListeners();
  const loadSdk = options.loader ?? (() => import('@sentry/react'));
  let sdkPromise: Promise<SentryBrowserSdkLike>;
  try {
    sdkPromise = Promise.resolve(loadSdk());
  } catch (error) {
    sdkPromise = Promise.reject(error);
  }
  loadPromise = sdkPromise
    .then((sdk) => {
      if (currentEpoch !== bootEpoch || !enabled) return false;
      return initializeSdkInstance(sdk, config);
    })
    .catch(() => {
      if (currentEpoch !== bootEpoch) return false;
      removeEarlyBootListeners?.();
      removeEarlyBootListeners = null;
      enabled = false;
      activeConfig = null;
      activeSdk = null;
      pendingContext = {};
      queuedOperations = [];
      return false;
    });

  return true;
}

export function isBrowserObservabilityEnabled(): boolean {
  return enabled;
}

export function getActiveBrowserObservabilityConfig(): BrowserObservabilityConfig | null {
  return activeConfig;
}

export async function waitForBrowserObservabilityReady(): Promise<boolean> {
  if (!loadPromise) return activeSdk !== null;
  return loadPromise;
}

function toCaptureContext(context: CaptureExceptionContext): {
  tags?: Record<string, string>;
  extra?: Record<string, unknown>;
  level?: 'error' | 'warning';
  fingerprint?: string[];
} {
  const tags: Record<string, string> = { ...(context.tags ?? {}) };
  if (context.area) tags.area = context.area;
  return {
    ...(Object.keys(tags).length > 0 ? { tags } : {}),
    ...(context.extra ? { extra: context.extra } : {}),
    ...(context.level ? { level: context.level } : {}),
    ...(context.fingerprint?.length ? { fingerprint: [...context.fingerprint] } : {}),
  };
}

function captureBoundaryWithSdk(
  sdk: SentryBrowserSdkLike,
  error: Error,
  componentStack: string | undefined,
  boundaryName: string,
  context?: CaptureExceptionContext,
): string {
  if (!context) {
    // Unchanged call for boundaries without per-event context: the boundary name stays a scope tag.
    sdk.setTag('error_boundary', boundaryName);
    return sdk.captureReactException(error, { componentStack });
  }
  // A recoverable boundary tags only its own event, so later events are not attributed to it.
  const hint = toCaptureContext({ ...context, tags: { ...(context.tags ?? {}), error_boundary: boundaryName } });
  return sdk.captureReactException(error, { componentStack }, hint);
}

export function captureBrowserException(
  error: unknown,
  context: CaptureExceptionContext = {},
): string | undefined {
  if (!enabled) return undefined;
  const prepared = prepareStrictPrivacy(error, context);
  if (!activeSdk) {
    enqueueOperation({ kind: 'exception', error: prepared.error, context: prepared.context });
    return undefined;
  }
  try {
    return activeSdk.captureException(prepared.error, toCaptureContext(prepared.context));
  } catch {
    return undefined;
  }
}

/**
 * Reports an error caught by a React error boundary. With `context`, the boundary name and the given
 * tags or extras apply to this event only, not to later events; `strictPrivacy` also tags the route pattern.
 */
export function captureReactBoundaryError(
  error: Error,
  info: Pick<ErrorInfo, 'componentStack'>,
  boundaryName = 'StudioErrorBoundary',
  context?: CaptureExceptionContext,
): string | undefined {
  if (!enabled) return undefined;
  // React passes on whatever was thrown, which may be a string or a plain object despite the parameter type.
  const prepared = context ? prepareStrictPrivacy(error, context) : undefined;
  const reported = (prepared ? prepared.error : error) as Error;
  const strictContext = prepared?.context;
  if (!activeSdk) {
    enqueueOperation({
      kind: 'react_boundary',
      error: reported,
      componentStack: info.componentStack ?? undefined,
      boundaryName,
      ...(strictContext ? { context: strictContext } : {}),
    });
    return undefined;
  }
  try {
    return captureBoundaryWithSdk(activeSdk, reported, info.componentStack ?? undefined, boundaryName, strictContext);
  } catch {
    return undefined;
  }
}

/** Route reported when no resolver is registered or the page matches no route. */
export const UNRESOLVED_BROWSER_ROUTE = '(unresolved)';
const ROUTE_PATTERN = /^\/[A-Za-z0-9_.:*/-]{0,127}$/;

/**
 * Registers how a pathname maps to its route pattern, such as `/agent/:chatId`. Events reported with
 * `strictPrivacy` name the page by this pattern only.
 */
export function setBrowserRouteResolver(resolver: ((pathname: string) => string | null) | null): void {
  routeResolver = resolver;
}

function resolveRoutePattern(pathname: string): string {
  try {
    const route = routeResolver?.(pathname.split(/[?#]/, 1)[0] || '/');
    return typeof route === 'string' && ROUTE_PATTERN.test(route) ? route : UNRESOLVED_BROWSER_ROUTE;
  } catch {
    return UNRESOLVED_BROWSER_ROUTE;
  }
}

function currentRoutePattern(): string {
  try {
    return resolveRoutePattern(typeof window === 'undefined' ? '/' : window.location.pathname);
  } catch {
    return UNRESOLVED_BROWSER_ROUTE;
  }
}

/** Message of the `Error` reported in place of a thrown string, number or plain object. */
export const NON_ERROR_THROWN_MESSAGE = 'Non-Error value thrown';

function isErrorObject(value: unknown): value is Error {
  return value instanceof Error || Object.prototype.toString.call(value) === '[object Error]';
}

function thrownValueKind(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  return typeof value;
}

/**
 * Marks a strict-privacy error for `beforeSend` and records the route pattern of the page it happened on. A thrown
 * value that is not an `Error` is replaced by an `Error` that names only its kind: Sentry would otherwise send a
 * thrown string as the message and a plain object's keys and values as extras.
 */
function prepareStrictPrivacy(
  error: unknown,
  context: CaptureExceptionContext,
): { readonly error: unknown; readonly context: CaptureExceptionContext } {
  if (!context.strictPrivacy) return { error, context };
  const target = isErrorObject(error) ? error : new Error(`${NON_ERROR_THROWN_MESSAGE} (${thrownValueKind(error)})`);
  strictPrivacyErrors.add(target);
  return { error: target, context: { ...context, tags: { ...(context.tags ?? {}), route: currentRoutePattern() } } };
}

/**
 * Error class names reported as they are. `Error.name` can be set to anything, including what a person typed, so
 * any other name is reported as `Error`.
 */
const KNOWN_ERROR_TYPES: ReadonlySet<string> = new Set([
  // ECMAScript
  'Error', 'AggregateError', 'EvalError', 'InternalError', 'RangeError', 'ReferenceError', 'SyntaxError', 'TypeError',
  'URIError',
  // DOM
  'DOMException', 'AbortError', 'DataCloneError', 'DataError', 'EncodingError', 'HierarchyRequestError',
  'IndexSizeError', 'InvalidAccessError', 'InvalidCharacterError', 'InvalidStateError', 'NetworkError',
  'NotAllowedError', 'NotFoundError', 'NotReadableError', 'NotSupportedError', 'OperationError', 'QuotaExceededError',
  'SecurityError', 'TimeoutError', 'UnknownError',
  // Fixed names set by bundlers, Sentry and this app
  'ChunkLoadError', 'UnhandledRejection', 'SuperAgentFailure',
]);
/** Prefix of the error Sentry adds for the component stack of a React error boundary. */
const REACT_BOUNDARY_ERROR_TYPE = 'React ErrorBoundary ';

/** The error class name when it is a known one, else `Error`. Never returns free text. */
export function safeBrowserErrorType(name: unknown): string {
  return typeof name === 'string' && KNOWN_ERROR_TYPES.has(name) ? name : 'Error';
}

function strictErrorType(type: string): string {
  return type.startsWith(REACT_BOUNDARY_ERROR_TYPE)
    ? `${REACT_BOUNDARY_ERROR_TYPE}${safeBrowserErrorType(type.slice(REACT_BOUNDARY_ERROR_TYPE.length))}`
    : safeBrowserErrorType(type);
}

/**
 * Engine messages reduced to their fixed wording. Property, variable and expression names are replaced, because a
 * property name can be data: reading a missing key that a person typed names that key in the message.
 */
const ENGINE_MESSAGES: ReadonlyArray<readonly [RegExp, (match: RegExpExecArray) => string]> = [
  [
    /^Cannot (read|set) propert(?:y|ies) of (undefined|null)(?: \((reading|setting) [\s\S]*\))?$/,
    match => `Cannot ${match[1]} properties of ${match[2]}${match[3] ? ` (${match[3]} [property])` : ''}`,
  ],
  [/^(undefined|null) is not an object \(evaluating [\s\S]*\)$/, match => `${match[1]} is not an object (evaluating [expression])`],
  [/^can't access property [\s\S]*, [\s\S]* is (undefined|null)$/, match => `can't access property [property], [expression] is ${match[1]}`],
  [/^[\s\S]+ is not (a function|a constructor|iterable|defined)$/, match => `[expression] is not ${match[1]}`],
  [/^[\s\S]+ is (undefined|null)$/, match => `[expression] is ${match[1]}`],
  [/^Can't find variable: [\s\S]*$/, () => "Can't find variable: [name]"],
  [/^Cannot access [\s\S]* before initialization$/, () => 'Cannot access [name] before initialization'],
  [/^Assignment to constant variable\.$/, () => 'Assignment to constant variable.'],
  [/^(Maximum call stack size exceeded|too much recursion)\.?$/, match => match[1]!],
  [
    new RegExp(`^${escapeRegExp(NON_ERROR_THROWN_MESSAGE)} \\((string|number|bigint|boolean|symbol|undefined|null|object|array|function)\\)$`),
    match => `${NON_ERROR_THROWN_MESSAGE} (${match[1]})`,
  ],
];
const MINIFIED_REACT_ERROR = /^Minified React error #(\d{1,4})\b/;
/** Lazy chunk failures keep their fixed wording; the asset URL after it is dropped. */
const CHUNK_LOAD_ERROR =
  /^(Failed to fetch dynamically imported module|error loading dynamically imported module|Importing a module script failed|Unable to preload CSS)\b/i;
export const REDACTED_ERROR_MESSAGE = '[redacted]';

/** Longer messages are not matched against the engine wordings, so matching stays cheap. */
const MAX_MATCHED_MESSAGE_LENGTH = 2000;

function strictErrorMessage(value: string): string {
  if (value.length > MAX_MATCHED_MESSAGE_LENGTH) return REDACTED_ERROR_MESSAGE;
  const react = MINIFIED_REACT_ERROR.exec(value);
  if (react) return `Minified React error #${react[1]}`;
  const chunk = CHUNK_LOAD_ERROR.exec(value);
  if (chunk) return chunk[1] ?? REDACTED_ERROR_MESSAGE;
  for (const [pattern, format] of ENGINE_MESSAGES) {
    const match = pattern.exec(value);
    if (match) return format(match);
  }
  return REDACTED_ERROR_MESSAGE;
}

function stripQuery(url: string): string {
  return url.split(/[?#]/, 1)[0] ?? '';
}

/**
 * Fixed path segments of this app's own API, page and asset URLs (collected from the client and server route
 * strings). In request URLs of strict events every other segment, such as an ID or a file name, becomes `*`.
 * Add a word here when a new route segment should stay readable; leaving one out only hides it.
 */
const REQUEST_PATH_WORDS: ReadonlySet<string> = new Set((
  'account agent agent-runtimes agents annotations api approve archive artifacts asset-names assets auth '
  + 'authorizations batch billing blob blocks brand-kits browser bundles call cancel catalog challenge chats '
  + 'checkpoint claim clone close cloud-api commit community-feed community-follows comp compact complete-multipart '
  + 'composition-filmstrip confirm connections content conversation conversations cover csp-report cutover-status '
  + 'design diagnostics download draft duplicate duplicate-element duplicate-file edits embedded environment events '
  + 'exchange export exports favicon feedback ffmpeg file file-content file-mutations file-source files fonts '
  + 'freeze-frame game games generate generations global google grants gsap gsap-animations gsap-mutation '
  + 'gsap-mutation-batch gsap-mutation-capabilities gsap-mutation-rollback gsap-mutations gsap-mutations-batch '
  + 'handoff-ticket health history identity image-thumbnail import info insert-composition install integration '
  + 'internal launch-host lint live loudness market-trends mcp media media-jobs messages metadata model models modes '
  + 'motion motion-api normalize onboarding one-tap open open-in-desktop opengame parts patch-element '
  + 'patch-element-batches patch-elements-batch peaks peek phase1 pilot pin play plugins poster preferences prepare '
  + 'preview preview-annotations preview-bridge preview-display preview-snapshot preview-token probe-element '
  + 'probe-elements progress project project-archives projects publish queue raw ready registry relink-split-halves '
  + 'remove-background remove-element remove-elements render renders renew reset resolve-identity restore '
  + 'review-comments reviews runtime scenarios security selection send sessions settings signature skills snapshot '
  + 'split-batch split-element sprite sprite-sheet status step step-guarded stop summary super-agent t tasks '
  + 'template-source templates text-edits thumbnail tickets timeline tokens tracking trailer transcripts trash '
  + 'trend-board tuning turn undo unwrap-elements upload uploads v1 v2 vendor versions videos view waveform '
  + 'web-publish webmcp wechat window work-rounds workspace workspaces wrap-elements'
).split(' '));
const MAX_REQUEST_PATH_SEGMENTS = 12;

function pageOrigin(): string {
  try {
    const origin = typeof window === 'undefined' ? '' : window.location.origin;
    return origin === 'null' ? '' : origin;
  } catch {
    return '';
  }
}

function parseSameOriginUrl(url: string): URL | null {
  const origin = pageOrigin();
  if (!origin) return null;
  try {
    const parsed = new URL(url, `${origin}/`);
    return parsed.origin === origin ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * A same-origin request URL as a path template: fixed words stay, every other segment becomes `*`, and the query and
 * fragment are dropped. Requests to other origins get no URL.
 */
function strictRequestUrl(url: string): string | undefined {
  const parsed = parseSameOriginUrl(url);
  if (!parsed) return undefined;
  const segments = parsed.pathname.split('/').filter(Boolean);
  const template: string[] = [];
  for (const segment of segments.slice(0, MAX_REQUEST_PATH_SEGMENTS)) {
    const kept = REQUEST_PATH_WORDS.has(segment) ? segment : '*';
    if (kept === '*' && template[template.length - 1] === '*') continue;
    template.push(kept);
  }
  if (segments.length > MAX_REQUEST_PATH_SEGMENTS && template[template.length - 1] !== '*') template.push('*');
  return `/${template.join('/')}`;
}

const SCRIPT_FILE = /\.(?:[cm]?js|jsx|tsx?|css)$/i;

/**
 * A stack frame file without its query. A same-origin file that is not a script, such as the page itself for an
 * inline script, is named by the route pattern; source maps need the other file paths as they are.
 */
function strictFrameUrl(url: string, route: string): string {
  const stripped = stripQuery(url);
  if (!/^(?:https?:)?\/\//i.test(stripped) && !stripped.startsWith('/')) return stripped;
  const parsed = parseSameOriginUrl(stripped);
  if (!parsed || !/^https?:$/.test(parsed.protocol) || SCRIPT_FILE.test(parsed.pathname)) return stripped;
  return `${parsed.origin}${route.startsWith('/') ? route : '/'}`;
}

function strictBreadcrumb(crumb: SentryBreadcrumb): SentryBreadcrumb {
  const next: Record<string, unknown> = {};
  for (const key of ['type', 'category', 'level', 'timestamp', 'event_id']) {
    if (crumb[key] !== undefined) next[key] = crumb[key];
  }
  const data = crumb.data;
  if (data && typeof data === 'object') {
    const kept: Record<string, unknown> = {};
    if (typeof data.method === 'string' && /^[A-Z]{3,7}$/.test(data.method)) kept.method = data.method;
    if (typeof data.status_code === 'number') kept.status_code = data.status_code;
    const url = typeof data.url === 'string' ? strictRequestUrl(data.url) : undefined;
    if (url) kept.url = url;
    if (typeof data.from === 'string') kept.from = resolveRoutePattern(data.from);
    if (typeof data.to === 'string') kept.to = resolveRoutePattern(data.to);
    if (Object.keys(kept).length > 0) next.data = kept;
  }
  return next as SentryBreadcrumb;
}

/**
 * `beforeSend` for errors reported with `strictPrivacy`: keeps the known error type, stack frames, tags and extras;
 * replaces the message, page URL, transaction name and breadcrumbs with their text-free forms.
 */
function redactStrictPrivacyEvent(event: SentryEvent, hint?: SentryEventHint): SentryEvent | null {
  const original = hint?.originalException;
  if (typeof original !== 'object' || original === null || !strictPrivacyErrors.has(original)) return event;
  const route = typeof event.tags?.route === 'string' && ROUTE_PATTERN.test(event.tags.route)
    ? event.tags.route
    : UNRESOLVED_BROWSER_ROUTE;
  const next: SentryEvent = { ...event, transaction: route };
  delete next.message;
  delete next.culprit;
  if (next.exception?.values) {
    next.exception = {
      ...next.exception,
      values: next.exception.values.map(value => ({
        ...value,
        ...(typeof value.type === 'string' ? { type: strictErrorType(value.type) } : {}),
        ...(typeof value.value === 'string' ? { value: strictErrorMessage(value.value) } : {}),
        ...(value.stacktrace?.frames
          ? {
              stacktrace: {
                ...value.stacktrace,
                frames: value.stacktrace.frames.map(frame => ({
                  ...frame,
                  ...(typeof frame.filename === 'string' ? { filename: strictFrameUrl(frame.filename, route) } : {}),
                  ...(typeof frame.abs_path === 'string' ? { abs_path: strictFrameUrl(frame.abs_path, route) } : {}),
                })),
              },
            }
          : {}),
      })),
    };
  }
  if (next.request) {
    const userAgent = next.request.headers?.['User-Agent'];
    next.request = {
      url: `${pageOrigin()}${route.startsWith('/') ? route : '/'}`,
      ...(userAgent ? { headers: { 'User-Agent': userAgent } } : {}),
    };
  }
  if (Array.isArray(next.breadcrumbs)) next.breadcrumbs = next.breadcrumbs.map(strictBreadcrumb);
  return next;
}

/**
 * Returns React 19 `createRoot` callbacks for uncaught/recoverable errors.
 * Intentionally omits `onCaughtError` so errors already handled by `StudioErrorBoundary`
 * are reported once via `captureReactBoundaryError`.
 */
export function createReactRootErrorHandlers(): {
  onUncaughtError?: (error: unknown, errorInfo: ErrorInfo) => void;
  onRecoverableError?: (error: unknown, errorInfo: ErrorInfo) => void;
} {
  if (!enabled) return {};
  return {
    onUncaughtError(error: unknown, errorInfo: ErrorInfo) {
      const normalized = error instanceof Error ? error : new Error(String(error));
      captureReactBoundaryError(normalized, errorInfo, 'ReactRootUncaught');
    },
    onRecoverableError(error: unknown, errorInfo: ErrorInfo) {
      const normalized = error instanceof Error ? error : new Error(String(error));
      captureReactBoundaryError(normalized, errorInfo, 'ReactRootRecoverable');
    },
  };
}

/**
 * Updates non-PII contextual tags (never email, display name, or tokens).
 */
export function setObservabilityContext(patch: ObservabilityContextPatch): void {
  if (!enabled) return;
  if (!activeSdk) {
    pendingContext = { ...pendingContext, ...patch };
    return;
  }
  try {
    applyContextToSdk(activeSdk, patch);
  } catch {
    // Observability context updates must never disrupt editor execution.
  }
}

export function recordPerformanceMetric(
  name: string,
  value: number,
  options: PerformanceMetricOptions = {},
): void {
  if (!enabled || !Number.isFinite(value) || value < 0) return;
  if (!activeSdk) {
    enqueueOperation({ kind: 'metric', name, value, options });
    return;
  }
  try {
    activeSdk.metrics.distribution(name, value, {
      ...(options.unit ? { unit: options.unit } : {}),
      ...(options.attributes ? { attributes: options.attributes } : {}),
    });
  } catch {
    // Performance measurement must never break the caller.
  }
}

export function addObservabilityBreadcrumb(breadcrumb: ObservabilityBreadcrumbInput): void {
  if (!enabled) return;
  if (!activeSdk) {
    enqueueOperation({ kind: 'breadcrumb', breadcrumb });
    return;
  }
  try {
    activeSdk.addBreadcrumb({
      category: breadcrumb.category,
      ...(breadcrumb.message ? { message: sanitizeText(breadcrumb.message) } : {}),
      ...(breadcrumb.level ? { level: breadcrumb.level } : {}),
      ...(breadcrumb.data ? { data: breadcrumb.data } : {}),
    });
  } catch {
    // Breadcrumbs are best effort.
  }
}

export async function flushBrowserObservability(timeoutMs = 2000): Promise<boolean> {
  if (!enabled) return false;
  try {
    if (loadPromise && !activeSdk) {
      await Promise.race([
        loadPromise,
        new Promise<void>((resolve) => {
          setTimeout(resolve, timeoutMs);
        }),
      ]);
    }
    if (!activeSdk) return false;
    return await activeSdk.flush(timeoutMs);
  } catch {
    return false;
  }
}

export function resetBrowserObservabilityForTests(): void {
  bootEpoch += 1;
  activeMonitorReset?.();
  activeMonitorReset = null;
  removeEarlyBootListeners?.();
  removeEarlyBootListeners = null;
  activeSdk = null;
  activeConfig = null;
  enabled = false;
  loadPromise = null;
  pendingContext = {};
  queuedOperations = [];
  liveIdentityProvider = null;
  strictPrivacyErrors = new WeakSet<object>();
}
