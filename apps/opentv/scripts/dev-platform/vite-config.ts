import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { brandViteDefine } from '../../shared/brand.ts';
import {
  DEV_AUTH_PREFIX,
  DEV_SHELL_PREFIX,
  handleLocalShellService,
  isAllowedLoopbackRequest,
  isCloudApiPath,
  isDocumentShellPath,
  isolateSession,
  type LocalShellState,
} from './shell-middleware.ts';

export interface PlatformViteOptions {
  repoRoot: string;
  origin: URL;
  tvApiOrigin: string;
  browserCookie: string;
  backendCookie: string;
  shellState: LocalShellState;
  onWorkspaceSwitch?: (workspaceId: string) => Promise<void>;
}

interface DevRuntimeViteModule {
  odDevShell: (options: {
    manifestPath?: string;
    entry: string;
    home?: string;
    serviceUrl?: string;
    services?: Record<string, string>;
  }) => unknown;
}

interface Vite8Module {
  createServer: (config: Record<string, unknown>) => Promise<{
    listen: () => Promise<unknown>;
    close: () => Promise<void>;
    printUrls?: () => void;
  }>;
}

export function createOpentvLocalPlatformPlugin(options: PlatformViteOptions) {
  const { origin, browserCookie, backendCookie, shellState, onWorkspaceSwitch } = options;

  return {
    name: 'opentv:local-platform-shell',
    configureServer(server: {
      middlewares: {
        use: (
          fn: (
            req: import('node:http').IncomingMessage,
            res: import('node:http').ServerResponse,
            next: (err?: unknown) => void,
          ) => void,
        ) => void;
      };
    }) {
      server.middlewares.use((req, res, next) => {
        if (!isAllowedLoopbackRequest(req, origin)) {
          res.writeHead(403).end();
          return;
        }

        const rawPath = (req.url ?? '/').split('?', 1)[0] ?? '/';

        // Issue the loopback browser session cookie on document navigation to / or /opentv/*.
        if (
          req.method === 'GET' &&
          req.headers['sec-fetch-dest'] === 'document' &&
          isDocumentShellPath(rawPath)
        ) {
          res.setHeader('Set-Cookie', `${browserCookie}; HttpOnly; SameSite=Strict; Path=/`);
        }

        if (isCloudApiPath(rawPath)) {
          isolateSession(req, browserCookie, backendCookie);
          next();
          return;
        }

        if (
          rawPath === DEV_SHELL_PREFIX ||
          rawPath.startsWith(`${DEV_SHELL_PREFIX}/`) ||
          rawPath === `${DEV_AUTH_PREFIX}/logout` ||
          rawPath === '/od-notifications-sw.js'
        ) {
          void handleLocalShellService(req, res, shellState, onWorkspaceSwitch)
            .then(handled => {
              if (!handled) next();
            })
            .catch(next);
          return;
        }

        next();
      });
    },
    handleHotUpdate(ctx: {
      file: string;
      server: {
        moduleGraph: {
          invalidateModule: (
            mod: unknown,
            invalidated?: Set<unknown>,
            timestamp?: number,
            isHmr?: boolean,
          ) => void;
        };
        ws: { send: (payload: { type: string; path: string }) => void };
      };
      modules: unknown[];
      timestamp: number;
    }) {
      // packages/opentv/src/App.tsx guards single-mount state; force a clean shell remount on entry edits.
      if (!ctx.file.replaceAll('\\', '/').endsWith('packages/opentv/src/App.tsx')) return;
      for (const mod of ctx.modules) {
        ctx.server.moduleGraph.invalidateModule(mod, new Set(), ctx.timestamp, true);
      }
      ctx.server.ws.send({ type: 'full-reload', path: '*' });
      return [];
    },
  };
}

export async function startPlatformViteServer(options: PlatformViteOptions) {
  const pkgRoot = resolve(options.repoRoot, 'packages/opentv');
  const viteEntry = pathToFileURL(resolve(pkgRoot, 'node_modules/vite/dist/node/index.js')).href;
  const devRuntimeEntry = pathToFileURL(
    resolve(pkgRoot, 'node_modules/@opendesignai/dev-runtime/dist/vite.js'),
  ).href;
  const postcssEntry = pathToFileURL(resolve(pkgRoot, 'postcss.config.mjs')).href;

  const [{ createServer }, { odDevShell }, postcssMod] = (await Promise.all([
    import(viteEntry),
    import(devRuntimeEntry),
    import(postcssEntry),
  ])) as [
    Vite8Module,
    DevRuntimeViteModule,
    {
      default: {
        plugins?: Array<{
          postcssPlugin: string;
          Once?: (root: { source?: { input?: { file?: string } } }, helpers: unknown) => void;
        }>;
      };
    },
  ];

  // Scope mounted OpenTV CSS only; leave the od-platform shell's inline HTML styles untouched.
  const scopedPostcssPlugins = (postcssMod.default.plugins ?? []).map(plugin => ({
    postcssPlugin: plugin.postcssPlugin,
    Once(root: { source?: { input?: { file?: string } } }, helpers: unknown) {
      const file = root.source?.input?.file ?? '';
      if (!file || file.includes('?html-proxy')) return;
      plugin.Once?.(root, helpers);
    },
  }));

  const webSrc = resolve(options.repoRoot, 'web/src');
  const sharedDir = resolve(options.repoRoot, 'shared');

  const config: Record<string, unknown> = {
    root: options.repoRoot,
    configFile: false,
    envDir: false,
    server: {
      host: options.origin.hostname,
      port: Number(options.origin.port),
      strictPort: true,
      cors: false,
    },
    define: {
      ...brandViteDefine({}),
      __OPENTV_MOUNTED__: 'true',
    },
    resolve: {
      dedupe: [
        'react',
        'react-dom',
        'react-router',
        '@opendesignai/shell-sdk',
        '@opendesignai/contracts',
      ],
      alias: {
        '@/components/settings/settingsStyles':
          resolve(webSrc, 'components/settings/settings-center.css') + '?inline',
        '@/components/voice/voiceStyles':
          resolve(webSrc, 'components/voice/voice-companion.css') + '?inline',
        '@/components/home/homeToastStyles':
          resolve(webSrc, 'components/home/home-toast.css') + '?inline',
        '@/components/home/homeMotionStyles':
          resolve(webSrc, 'components/home/home-motion.css') + '?inline',
        '@shared': sharedDir,
        '@': webSrc,
      },
    },
    css: {
      postcss: { plugins: scopedPostcssPlugins },
    },
    optimizeDeps: {
      entries: ['packages/opentv/src/App.tsx'],
      exclude: ['open-design-ui'],
      include: [
        'react',
        'react-dom',
        'react-dom/client',
        'react/jsx-runtime',
        'react/jsx-dev-runtime',
        'use-sync-external-store/shim',
        'use-sync-external-store/shim/with-selector',
        'open-design-ui > @base-ui/react/menu',
        'open-design-ui > @base-ui/react/popover',
        'open-design-ui > @base-ui/react/slider',
        'open-design-ui > @base-ui/react/tabs',
      ],
    },
    plugins: [
      createOpentvLocalPlatformPlugin(options),
      odDevShell({
        manifestPath: 'packages/opentv/open-design.json',
        entry: '/packages/opentv/src/App.tsx',
        home: '/opentv',
        serviceUrl: options.tvApiOrigin,
        services: {
          product: DEV_SHELL_PREFIX,
          auth: DEV_AUTH_PREFIX,
        },
      }),
    ],
  };

  const server = await createServer(config);
  await server.listen();
  return server;
}
