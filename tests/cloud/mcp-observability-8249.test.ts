import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createLogger, extractRejectedField, sanitizeLogErrorMessage } from '../../src/infra/logger.ts';
import {
  httpRequestDurationSeconds,
  mcpToolOutcomesTotal,
  oauthTokenRevocationsTotal,
  recordMcpToolOutcome,
  recordOAuthTokenRevocation,
  renderPrometheusMetrics,
  resolveMcpCallerSource,
} from '../../src/observability/metrics.ts';
import { McpToolDispatcher } from '../../src/mcp/tool-dispatcher.ts';
import { parseConfig } from '../../src/infra/config.ts';
import { ToolInputError } from '../../shared/tool-input-error.ts';
import { DEFAULT_PAT_SCOPES, type AuthContext } from '../../src/contracts/auth.ts';

const testConfig = () => parseConfig({
  NODE_ENV: 'test', AUTH_MODE: 'dev', APP_PRODUCT: 'opengame', MODEL_GATEWAY_MODE: 'mock',
  APP_PUBLIC_ORIGIN: 'http://127.0.0.1:4173', DATABASE_URL: 'postgres://127.0.0.1:5432/openmotion',
  REDIS_URL: 'redis://127.0.0.1:6379', S3_ENDPOINT: 'http://127.0.0.1:9000',
  S3_BUCKET: 'openmotion-test', S3_ACCESS_KEY: 'test-access-key', S3_SECRET_KEY: 'test-secret-key',
});

const makeAuth = (authMethod: AuthContext['authMethod']): AuthContext => ({
  workspaceId: 'ws-8249', userId: 'user-8249', role: 'editor', scopes: [...DEFAULT_PAT_SCOPES],
  authMode: 'dev', authMethod, entry: 'mcp',
});

describe('OPEND-8249 MCP caller_source metrics and structured invalid_input logs', () => {
  it('splits internal_pilot vs external_mcp on route-less counters without polluting HTTP histograms', async () => {
    assert.equal(resolveMcpCallerSource('pilot_turn'), 'internal_pilot');
    assert.equal(resolveMcpCallerSource('oauth_bearer'), 'external_mcp');
    assert.equal(resolveMcpCallerSource('pat'), 'external_mcp');
    assert.deepEqual((httpRequestDurationSeconds as unknown as { labelNames: string[] }).labelNames, ['method', 'route', 'status']);
    assert.deepEqual((mcpToolOutcomesTotal as unknown as { labelNames: string[] }).labelNames, ['product', 'caller_source', 'outcome', 'failure_code']);
    assert.deepEqual((oauthTokenRevocationsTotal as unknown as { labelNames: string[] }).labelNames, ['reason']);

    recordMcpToolOutcome({ product: 'opengame', callerSource: 'external_mcp', outcome: 'error', failureCode: 'invalid_arguments' });
    recordMcpToolOutcome({ product: 'opengame', callerSource: 'internal_pilot', outcome: 'ok' });
    recordOAuthTokenRevocation('refresh_reuse');

    const body = await renderPrometheusMetrics();
    assert.match(body, /opengame_mcp_tool_outcomes_total\{product="opengame",caller_source="external_mcp",outcome="error",failure_code="invalid_input"\}\s+[1-9]/);
    assert.match(body, /opengame_mcp_tool_outcomes_total\{product="opengame",caller_source="internal_pilot",outcome="ok",failure_code="none"\}\s+[1-9]/);
    assert.match(body, /opengame_oauth_token_revocations_total\{reason="refresh_reuse"\}\s+[1-9]/);
    assert.equal(body.includes('rejected_field='), false);
    assert.equal(body.includes('error_message='), false);
  });

  it('extracts safe rejected_field, redacts native credentials, and honors skipMcpToolTracking', async () => {
    const err = new ToolInputError(
      `Bad field ${['Bearer ', 'tok12345678'].join('')} ${['og_ptt_', 'a1'].join('')} ${['om_gpt_', 'b2'].join('')} ${['sk-amr-', 'c3'].join('')}\nline2`,
      'aspectRatio', 'invalid_value',
    );
    assert.equal(extractRejectedField(err), 'aspectRatio');
    assert.equal(extractRejectedField({ invalid_field: 'client_secret' }), undefined);
    assert.equal(extractRejectedField({ invalid_field: ['og_ptt_', 'leaked'].join('') }), undefined);
    const sanitized = sanitizeLogErrorMessage(err);
    assert.doesNotMatch(sanitized, /tok12345678|og_ptt_a1|om_gpt_b2|sk-amr-c3|\n/);

    const records: Array<Record<string, unknown>> = [];
    const logger = createLogger({ level: 'info', sink: (_lvl, line) => { records.push(JSON.parse(line) as Record<string, unknown>); } });
    const dispatcher = new McpToolDispatcher(testConfig(), {}, { logger });
    const skipped = await dispatcher.dispatch('openmotion_get_project', { unexpectedKey: 'bad' }, {
      auth: makeAuth('session_cookie'), supportsMcpAppsUi: false, skipMcpToolTracking: true,
    });
    assert.equal(skipped.isError, true);
    assert.equal(records.some((entry) => entry.msg === 'mcp_tool_invalid_input'), false);

    const res = await dispatcher.dispatch('openmotion_get_project', { unexpectedKey: 'bad' }, {
      auth: makeAuth('oauth_bearer'), supportsMcpAppsUi: false, boundSessionId: '00000000-0000-4000-8000-000000008249',
    });
    assert.equal(res.isError, true);
    const warnLog = records.find((entry) => entry.msg === 'mcp_tool_invalid_input');
    assert.ok(warnLog);
    assert.equal(warnLog.event, 'invalid_input');
    assert.equal(warnLog.caller_source, 'external_mcp');
    assert.equal(warnLog.route, '/mcp');
    assert.equal(warnLog.failure_code, 'invalid_input');
    assert.equal(warnLog.session_id, '00000000-0000-4000-8000-000000008249');
    assert.equal(typeof warnLog.duration_ms, 'number');
  });
});
