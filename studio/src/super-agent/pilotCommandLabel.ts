import type { Translate } from '../i18n/I18n';

// Only promote recognizable inputs to the collapsed row. Shell output, inline
// scripts, arbitrary argument values and URL credentials stay out of the title.
function hostsIn(command: string): string {
  const hosts = new Set<string>();
  for (const [url] of command.matchAll(/https?:\/\/[^\s"'\x60<>]+/gi)) {
    if (!URL.canParse(url)) continue;
    const { hostname } = new URL(url);
    if (/^[a-z0-9.-]+$/i.test(hostname)) hosts.add(hostname);
    if (hosts.size === 2) break;
  }
  return [...hosts].join(', ');
}

export function pilotCommandLabel(raw: string, t: Translate): string | undefined {
  const command = raw.trim().slice(0, 2048)
    .replace(/^cd\s+(?:"[^"]+"|'[^']+'|[^\s;&]+)\s*(?:&&|;)\s*/, '')
    .replace(/^\/(?:usr\/(?:local\/)?)?bin\//, '');
  const head = command.split(/[;&|\n<>]/, 1)[0].trim();
  const [bin, arg, next] = head.split(/\s+/);
  if (!/^[\w.-]{1,32}$/.test(bin)) return;
  const run = (value: string) => t('Run {command}', { command: value });
  if (arg === '--version' || (arg === '-v' && /^(node|npm|pnpm|bun|deno|ruby|php)$/.test(bin))) {
    return t('Check {tool} version', { tool: bin === 'node' ? 'Node.js' : bin });
  }
  if (bin === 'date' && (!arg || arg === '-u')) return t('Check system time');
  if ((bin === 'env' && !arg) || bin === 'printenv') return t('Check environment variables');
  if (bin === 'ip' && arg === 'route') return t('Check network routes');
  if (bin === 'which' || (bin === 'command' && arg === '-v')) {
    const tools = head.split(/\s+/).slice(1).filter(s => /^[a-z][\w.-]{0,24}$/i.test(s)).slice(0, 4);
    if (tools.length) return t('Locate {tools}', { tools: tools.join(', ') });
  }
  if (bin === 'ls') {
    const path = head.split(/\s+/).slice(1).find(s => !s.startsWith('-'));
    if (!path || path === '.' || path === './') return t('List current directory');
    if (/^[\w./~-]+$/.test(path)) return t('List {target}', { target: path });
  }
  if (/^(curl|wget)$/.test(bin)) {
    const target = hostsIn(head);
    if (target) return t('Request {target} ({tool})', { target, tool: bin });
  }
  if (['-e', '--eval', '-c'].includes(arg) && /^(node|python3?|deno|bun)$/.test(bin)) {
    const domains = [...command.matchAll(/\bdns\.(?:lookup|resolve\w*)\(\s*['"]([\w.-]+)['"]/g)];
    if (domains.length) return t('Resolve {target}', { target: domains.slice(0, 2).map(m => m[1]).join(', ') });
    if (/\b(?:fetch|urlopen|requests\.(?:get|post))\s*\(/.test(command)) {
      const target = hostsIn(command);
      if (target) return t('Request {target} ({tool})', { target, tool: bin === 'node' ? 'Node.js' : bin });
    }
    if (/\bnet\.(?:connect|createConnection)\s*\(/.test(command)) return t('Test connection');
    return run(bin + ' ' + arg);
  }
  if (bin === 'node' && arg === '--check' && /^[\w./-]+\.[cm]?js$/.test(next ?? '')) return run('node --check ' + next);
  if (/^(npm|pnpm|yarn|bun)$/.test(bin) && /^(run|test|build|lint|install|dev)$/.test(arg)) {
    const script = arg === 'run' && /^[\w.:-]{1,36}$/.test(next ?? '') ? ' ' + next : '';
    return run(bin + ' ' + arg + script);
  }
  if (bin === 'git' && /^[a-z-]{1,20}$/.test(arg ?? '')) return run(bin + ' ' + arg);
  if (/^(python3?|node|bun|bash|sh|ruby)$/.test(bin) && /^[\w./-]+\.(?:py|[cm]?js|ts|sh|rb)$/.test(arg ?? '')) {
    return run(bin + ' ' + arg);
  }
  return run(bin);
}
