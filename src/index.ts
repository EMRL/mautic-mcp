#!/usr/bin/env node

/**
 * Mautic MCP server
 *
 * Fork of mantic-MCP with Mautic 4-compatible reporting and configurable
 * tool access. Supports the original tool registry for full-access use.
 */

import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  ErrorCode,
  McpError,
} from '@modelcontextprotocol/sdk/types.js';
import axios from 'axios';

import { MauticApiClient } from './api/client.js';
import { allToolDefinitions, dispatchTool } from './tools/index.js';
import { loadInstances, type AccessMode } from './config/instances.js';

const { registry, legacy } = loadInstances(process.env);

// The original nine reporting tools, validated against Mautic 4.
const REPORTING_TOOLS = new Set([
  'list_emails',
  'get_email',
  'get_email_stats',
  'get_email_activity',
  'get_email_click_activity',
  'get_email_unsubscribe_activity',
  'get_email_monthly_report',
  'list_reports',
  'get_report',
]);

// Additional GET-only tools using the legacy Mautic API.
// Read-only does not mean anonymous: some tools return contact/submission data.
// Mautic 7-specific tools are excluded until tested for compatibility.
const ADDITIONAL_READ_ONLY_TOOLS = new Set([
  // Contacts
  'get_contact',
  'search_contacts',

  // Campaigns
  'list_campaigns',
  'get_campaign',
  'get_campaign_contacts',

  // Forms
  'list_forms',
  'get_form',
  'get_form_submissions',

  // Segments
  'list_segments',
  'get_segment_contacts',

  // Content
  'list_assets',
  'get_asset',
  'list_pages',
  'list_sms',

  // Business entities
  'list_companies',
  'get_contact_notes',
  'list_tags',
  'list_categories',

  // Additional contact data
  'list_stages',
  'list_contact_fields',
  'get_contact_activity',

  // Integrations
  'list_webhooks',
]);

const READ_ONLY_TOOLS = new Set([
  ...REPORTING_TOOLS,
  ...ADDITIONAL_READ_ONLY_TOOLS,
]);

function isToolAllowed(name: string, mode: AccessMode): boolean {
  switch (mode) {
    case 'full':
      return true;
    case 'readonly':
      return READ_ONLY_TOOLS.has(name);
    case 'reporting':
      return REPORTING_TOOLS.has(name);
  }
}

const discovery = 'list_mautic_instances';
const instances = Array.from(registry.values());
const availableTools = allToolDefinitions.flatMap(tool => {
  const ids = instances.filter(item => isToolAllowed(tool.name, item.accessMode)).map(item => item.id);
  if (!ids.length) return [];
  if (legacy) return [tool];
  const { properties, required = [] } = tool.inputSchema;
  return [{
    ...tool,
    inputSchema: {
      ...tool.inputSchema,
      properties: {
        ...properties,
        instance: { type: 'string', enum: ids, description: 'Mautic instance ID from ' + discovery },
      },
      required: instances.length > 1 ? [...required, 'instance'] : required,
    },
  }];
});

if (!legacy) {
  availableTools.push({
    name: discovery,
    description: 'List enabled Mautic instances and effective access modes.',
    inputSchema: { type: 'object', properties: {} },
  });
}

class MauticServer {
  private server: Server;


  constructor() {
    this.server = new Server(
      {
        name: 'mautic-server',
        version: '2.0.0',
      },
      {
        capabilities: {
          tools: {},
        },
      }
    );

    this.setupToolHandlers();

    this.server.onerror = (error) => console.error('[MCP Error]', error);
    process.on('SIGINT', async () => {
      await this.server.close();
      process.exit(0);
    });
  }

  private setupToolHandlers() {
    this.server.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: availableTools,
    }));

    this.server.setRequestHandler(CallToolRequestSchema, async (request) => {
      const { name, arguments: args = {} } = request.params;
      if (!legacy && name === discovery) {
        const entries = instances.map(({ id, name, accessMode }) => ({ id, name, accessMode }));
        return { content: [{ type: 'text', text: JSON.stringify(entries) }] };
      }

      const { instance, ...payload } = args;
      const id = instance === undefined && instances.length === 1 ? instances[0].id : instance;
      const target = typeof id === 'string' ? registry.get(id) : undefined;
      if (!target) {
        throw new McpError(ErrorCode.InvalidParams, 'Specify an enabled Mautic instance ID.');
      }
      if (!allToolDefinitions.some(tool => tool.name === name) || !isToolAllowed(name, target.accessMode)) {
        throw new McpError(ErrorCode.InvalidRequest, 'Tool unavailable for ' + target.id);
      }

      try {
        const result = await dispatchTool(name, target.client, payload);
        if (legacy) return result;
        return {
          ...result,
          content: [{ type: 'text', text: 'Mautic instance: ' + target.id }, ...result.content],
        };
      } catch (error) {
        if (!legacy) {
          let message = 'Mautic request failed';
          if (axios.isAxiosError(error)) {
            if (error.response) message += ' (HTTP ' + error.response.status + ')';
          } else if (error instanceof McpError || (error instanceof Error && error.constructor === Error)) {
            // Tool validation and report integrity errors are authored locally.
            message = error.message;
          }
          return { isError: true, content: [{ type: 'text', text: target.id + ': ' + message }] };
        }
        if (error instanceof McpError) {
          throw error;
        }
        if (axios.isAxiosError(error)) {
          const message = MauticApiClient.extractErrorMessage(error);
          return {
            content: [{ type: 'text', text: `Mautic API Error: ${message}` }],
            isError: true,
          };
        }
        throw new McpError(ErrorCode.InternalError, `Unexpected error: ${error}`);
      }
    });
  }

  async run() {
    const transport = new StdioServerTransport();
    await this.server.connect(transport);
    console.error(`EMRL Mautic MCP server running on stdio (instances: ${registry.size})`);
  }
}

const server = new MauticServer();
server.run().catch(console.error);
