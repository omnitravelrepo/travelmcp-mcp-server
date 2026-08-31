'use strict';
/**
 * travelMCP hosted MCP server.
 *
 * Exposes the OmniTravel directory (MCP servers, agent skills, APIs for travel)
 * as MCP tools over Streamable HTTP, so Claude, Cursor and any MCP client can
 * query it directly.
 *
 * Read-only. No auth. Consumes the public JSON API on the same host, which
 * keeps this process decoupled from the directory's database schema.
 *
 *   POST /mcp   JSON-RPC over Streamable HTTP (stateless mode)
 *   GET  /mcp   405, no server-initiated streams in stateless mode
 *   GET  /health
 */
require('dotenv').config();
const express = require('express');
const { z } = require('zod');
const { McpServer } = require('@modelcontextprotocol/sdk/server/mcp.js');
const { StreamableHTTPServerTransport } = require('@modelcontextprotocol/sdk/server/streamableHttp.js');

const PORT = Number(process.env.MCP_PORT || 3200);
const API = (process.env.API_BASE || 'http://127.0.0.1:3100') + '/tm-api/v1';
const SITE = process.env.SITE_URL || 'https://omnitravel.ai';

async function apiGet(path) {
  const r = await fetch(API + path, { headers: { accept: 'application/json' } });
  if (!r.ok) throw new Error(`directory API returned ${r.status}`);
  return r.json();
}

function textResult(obj) {
  return { content: [{ type: 'text', text: JSON.stringify(obj, null, 2) }] };
}

function errorResult(message) {
  return { isError: true, content: [{ type: 'text', text: message }] };
}

function buildServer() {
  const server = new McpServer(
    { name: 'travelmcp-directory', version: '1.0.0' },
    {
      instructions:
        'Directory of MCP servers, agent skills and APIs for the travel industry, ' +
        'published by OmniTravel. Use search_travel_tools to find tools by topic ' +
        '(hotel ID mapping, room type mapping, rates, scraping, browser automation), ' +
        'get_tool_details for the full record including setup documentation, and ' +
        'list_categories to see how the directory is organised.'
    }
  );

  server.registerTool(
    'search_travel_tools',
    {
      title: 'Search travel MCP tools',
      description:
        'Search the OmniTravel directory of MCP servers, agent skills and APIs for travel technology. ' +
        'Returns matching tools with their tagline, category, author and URL. ' +
        'Typo-tolerant full-text search.',
      inputSchema: {
        query: z.string().optional().describe('Search phrase, for example "hotel id mapping" or "browser automation"'),
        category: z.string().optional().describe('Category slug filter, for example "hotel-id-mapping" or "web-scraping"'),
        type: z.enum(['mcp_server', 'agent_skill', 'client', 'api']).optional().describe('Restrict to one kind of listing'),
        limit: z.number().int().min(1).max(50).optional().describe('Maximum results, default 10')
      },
      annotations: { readOnlyHint: true, openWorldHint: true }
    },
    async ({ query, category, type, limit }) => {
      try {
        const p = new URLSearchParams();
        if (query) p.set('q', query);
        if (category) p.set('category', category);
        if (type) p.set('type', type);
        p.set('limit', String(limit || 10));
        const data = await apiGet('/listings?' + p.toString());
        if (!data.listings.length) {
          return textResult({ total: 0, message: 'No listings matched. Try a broader query or call list_categories.' });
        }
        return textResult({
          total: data.total,
          returned: data.listings.length,
          listings: data.listings.map(l => ({
            slug: l.slug, name: l.name, type: l.type_label, author: l.author,
            tagline: l.tagline, category: l.category_name, official: l.official, url: l.url
          }))
        });
      } catch (e) {
        return errorResult('Could not reach the directory: ' + e.message);
      }
    }
  );

  server.registerTool(
    'get_tool_details',
    {
      title: 'Get a listing in full',
      description:
        'Fetch one directory listing by slug, including its full description, install snippet ' +
        'and setup documentation. Use the slug returned by search_travel_tools.',
      inputSchema: {
        slug: z.string().describe('Listing slug, for example "room-matching-api"')
      },
      annotations: { readOnlyHint: true, openWorldHint: true }
    },
    async ({ slug }) => {
      try {
        const data = await apiGet('/listings/' + encodeURIComponent(slug));
        return textResult(data.listing);
      } catch (e) {
        if (String(e.message).includes('404')) {
          return errorResult(`No listing with slug "${slug}". Use search_travel_tools to find valid slugs.`);
        }
        return errorResult('Could not reach the directory: ' + e.message);
      }
    }
  );

  server.registerTool(
    'list_categories',
    {
      title: 'List directory categories',
      description:
        'List every category in the directory with its slug and how many listings it holds. ' +
        'Travel-specific categories such as hotel ID mapping and room type mapping are marked as pinned.',
      inputSchema: {},
      annotations: { readOnlyHint: true, openWorldHint: true }
    },
    async () => {
      try {
        const data = await apiGet('/categories');
        return textResult({
          count: data.count,
          categories: data.categories.map(c => ({
            slug: c.slug, name: c.name, listings: c.listing_count, pinned: c.pinned
          }))
        });
      } catch (e) {
        return errorResult('Could not reach the directory: ' + e.message);
      }
    }
  );

  return server;
}

const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '1mb' }));

app.use((req, res, next) => {
  res.set('Access-Control-Allow-Origin', '*');
  res.set('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.set('Access-Control-Allow-Headers', 'Content-Type, mcp-session-id, mcp-protocol-version');
  res.set('Access-Control-Expose-Headers', 'mcp-session-id');
  if (req.method === 'OPTIONS') return res.status(204).end();
  next();
});

// Stateless: a fresh server and transport per request, which is the simplest
// correct pattern behind a plain reverse proxy.
app.post('/mcp', async (req, res) => {
  try {
    const server = buildServer();
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    res.on('close', () => { transport.close(); server.close(); });
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  } catch (e) {
    console.error('[mcp] request failed:', e);
    if (!res.headersSent) {
      res.status(500).json({ jsonrpc: '2.0', error: { code: -32603, message: 'Internal server error' }, id: null });
    }
  }
});

app.get('/mcp', (req, res) => {
  res.status(405).json({ jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed. This server is stateless, use POST.' }, id: null });
});

app.get('/health', (req, res) => res.json({ ok: true, api: API, site: SITE }));

app.listen(PORT, '127.0.0.1', () => {
  console.log(`travelMCP MCP server listening on 127.0.0.1:${PORT}/mcp (directory API: ${API})`);
});
