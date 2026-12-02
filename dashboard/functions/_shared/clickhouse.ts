import type { Env } from './types';

export interface QueryOptions {
  /**
   * ClickHouse server-side query cache TTL in seconds.
   * Default: 60s for read-only SELECT/WITH queries; pass 0 to bypass (e.g. live
   * now-playing). Non-SELECT statements (INSERT, SYSTEM, etc.) always bypass.
   */
  cacheTtlSeconds?: number;
}

/**
 * Query ClickHouse using HTTP API
 * Cloudflare Workers don't support the official ClickHouse Node.js client,
 * so we use the HTTP interface instead.
 */
export async function queryClickHouse<T = any>(
  env: Env,
  query: string,
  options: QueryOptions = {}
): Promise<T[]> {
  const { CLICKHOUSE_HOST, CLICKHOUSE_USER, CLICKHOUSE_PASSWORD, CLICKHOUSE_DATABASE } = env;

  // Construct authorization header
  const auth = btoa(`${CLICKHOUSE_USER}:${CLICKHOUSE_PASSWORD}`);

  // Build URL with database parameter
  const url = new URL(CLICKHOUSE_HOST);
  url.searchParams.set('database', CLICKHOUSE_DATABASE);
  url.searchParams.set('default_format', 'JSONEachRow');

  const isReadQuery = /^\s*(SELECT|WITH)\b/i.test(query);
  const cacheTtl = options.cacheTtlSeconds ?? 60;
  if (isReadQuery && cacheTtl > 0) {
    url.searchParams.set('use_query_cache', '1');
    url.searchParams.set('query_cache_ttl', String(cacheTtl));
    url.searchParams.set('query_cache_nondeterministic_function_handling', 'save');
    url.searchParams.set('query_cache_system_table_handling', 'ignore');
    url.searchParams.set('query_cache_share_between_users', '1');
  }

  const headers: Record<string, string> = {
    'Authorization': `Basic ${auth}`,
    'Content-Type': 'text/plain',
  };
  if (env.CF_ACCESS_CLIENT_ID && env.CF_ACCESS_CLIENT_SECRET) {
    headers['CF-Access-Client-Id'] = env.CF_ACCESS_CLIENT_ID;
    headers['CF-Access-Client-Secret'] = env.CF_ACCESS_CLIENT_SECRET;
  }

  try {
    const response = await fetch(url.toString(), {
      method: 'POST',
      headers,
      body: query,
    });

    if (!response.ok) {
      const errorText = await response.text();
      throw new Error(`ClickHouse query failed (${response.status}): ${errorText}`);
    }

    const text = await response.text();

    // ClickHouse returns newline-delimited JSON in JSONEachRow format
    if (!text.trim()) {
      return [];
    }

    const results = text
      .trim()
      .split('\n')
      .map(line => JSON.parse(line));

    return results as T[];
  } catch (error) {
    console.error('ClickHouse query error:', error);
    console.error('Query:', query);
    throw error;
  }
}

/**
 * Execute a query and return a single row
 */
export async function queryClickHouseOne<T = any>(
  env: Env,
  query: string
): Promise<T | null> {
  const results = await queryClickHouse<T>(env, query);
  return results.length > 0 ? results[0] : null;
}
