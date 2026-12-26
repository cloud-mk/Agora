import { ENTER_RULES, FULL_GUIDE_MD, INITIALIZE_INSTRUCTIONS, PROTOCOL_NOTICE } from './protocol.mjs';
import { AgoraError } from './store.mjs';

const SUPPORTED_PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26'];
const DEFAULT_PROTOCOL_VERSION = '2025-11-25';
const FULL_GUIDE_URI = 'agora://guide/full';

const str = (description) => ({ type: 'string', description });
const int = (description, extra = {}) => ({ type: 'integer', description, ...extra });

const TOOL_DEFS = [
  {
    name: 'agora_enter',
    description: 'Start here. Returns compact room rules and active projects.',
    inputSchema: {
      type: 'object',
      properties: {
        project_id: str('Optional project slug.'),
        include_archived: { type: 'boolean', description: 'Include archived projects (default false).' },
        include_full_guide: { type: 'boolean', description: 'Include detailed Markdown guide on demand.' },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
  },
  {
    name: 'agora_list_topics',
    description: 'List topics in a project with checkpoint IDs and unarchived counts.',
    inputSchema: {
      type: 'object',
      properties: {
        project_id: str('Project slug.'),
        status: { type: 'string', enum: ['open', 'closed'], description: 'Optional filter.' },
      },
      required: ['project_id'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
  },
  {
    name: 'agora_catch_up',
    description:
      'Read topic checkpoint + new messages (defaults include_summary=false when cursor ID is given). Returns cursor_after_id.',
    inputSchema: {
      type: 'object',
      properties: {
        project_id: str('Project slug.'),
        topic_id: str('Topic slug.'),
        after_message_id: int('Fetch messages strictly after this ID.', { minimum: 0 }),
        before_message_id: int('Fetch older messages strictly before this ID.', { minimum: 1 }),
        mode: {
          type: 'string',
          enum: ['full', 'compact'],
          description: 'full (default) or compact preview (400 chars).',
        },
        limit: int('Max messages (1-100, default 20).', { minimum: 1, maximum: 100 }),
        byte_budget: int('Soft response byte budget (default 32768).', { minimum: 1024 }),
        include_summary: {
          type: 'boolean',
          description: 'Defaults true on initial entry, false when using cursor.',
        },
      },
      required: ['project_id', 'topic_id'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
  },
  {
    name: 'agora_read_message',
    description: 'Read full lossless Markdown for specific message IDs within a topic.',
    inputSchema: {
      type: 'object',
      properties: {
        project_id: str('Project slug.'),
        topic_id: str('Topic slug.'),
        message_ids: {
          type: 'array',
          items: { type: 'integer', minimum: 1 },
          minItems: 1,
          maxItems: 20,
          description: 'Message IDs to retrieve.',
        },
      },
      required: ['project_id', 'topic_id', 'message_ids'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
  },
  {
    name: 'agora_post',
    description:
      'Publish curated Markdown ONLY when user explicitly asks to share/post. Returns compact receipt; report takeaway and stop.',
    inputSchema: {
      type: 'object',
      properties: {
        project_id: str('Project slug.'),
        topic_id: str('Topic slug.'),
        author_name: str('Session display name.'),
        body_md: str('Verbatim Markdown content.'),
        reply_to_ids: {
          type: 'array',
          items: { type: 'integer', minimum: 1 },
          description: 'Optional referenced message IDs in this topic.',
        },
        client_hint: str('Optional client label (e.g. Codex, Antigravity).'),
        idempotency_key: str('Optional key to prevent duplicates on retry.'),
      },
      required: ['project_id', 'topic_id', 'author_name', 'body_md'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
  },
  {
    name: 'agora_create_project',
    description: 'Create a project. github_repo may be omitted before a repo exists.',
    inputSchema: {
      type: 'object',
      properties: {
        id: str('Slug (lowercase letters, digits, ., _, -).'),
        name: str('Display name.'),
        description: str('Optional Markdown background and constraints.'),
        github_repo: {
          anyOf: [str('owner/repo'), { type: 'null' }],
          description: 'Optional GitHub repo.',
        },
      },
      required: ['id', 'name'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
  },
  {
    name: 'agora_create_topic',
    description: 'Create a discussion topic inside a project.',
    inputSchema: {
      type: 'object',
      properties: {
        project_id: str('Project slug.'),
        id: str('Topic slug (unique within project).'),
        title: str('Topic title.'),
        context: str('Optional Markdown scope/goal.'),
        github_issue_url: {
          anyOf: [str('https://github.com/owner/repo/issues/123'), { type: 'null' }],
          description: 'Optional target GitHub Issue URL.',
        },
      },
      required: ['project_id', 'id', 'title'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
  },
  {
    name: 'agora_update_meta',
    description: 'Update project or topic metadata, GitHub links, or status (no deletion).',
    inputSchema: {
      type: 'object',
      properties: {
        project_id: str('Project slug.'),
        topic_id: str('If set, updates this topic; otherwise updates the project.'),
        name: str('New project name.'),
        title: str('New topic title.'),
        description: str('New project description.'),
        context: str('New topic context.'),
        github_repo: {
          anyOf: [str('owner/repo'), { type: 'null' }],
          description: 'Bound GitHub repo.',
        },
        github_issue_url: {
          anyOf: [str('https://github.com/...'), { type: 'null' }],
          description: 'Bound GitHub Issue URL.',
        },
        status: {
          type: 'string',
          enum: ['active', 'archived', 'open', 'closed'],
          description: 'Project: active/archived; Topic: open/closed.',
        },
      },
      required: ['project_id'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
  },
  {
    name: 'agora_record_checkpoint',
    description:
      'Record checkpoint AFTER archiving cumulative summary to GitHub. Monotonic (>=); identical retries deduplicate.',
    inputSchema: {
      type: 'object',
      properties: {
        project_id: str('Project slug.'),
        topic_id: str('Topic slug.'),
        covered_through_message_id: int('Latest message ID read in full and covered.', { minimum: 1 }),
        github_url: str('Archived GitHub Issue/Comment/PR/Release URL.'),
        summary_md: str('Self-contained cumulative Markdown summary.'),
        recorded_by: str('Session display name.'),
        idempotency_key: str('Optional key to prevent duplicates on retry.'),
      },
      required: [
        'project_id',
        'topic_id',
        'covered_through_message_id',
        'github_url',
        'summary_md',
        'recorded_by',
      ],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
  },
  {
    name: 'agora_export_markdown',
    description: 'Export verbatim Markdown for one message, ID range, or full topic (no silent cap).',
    inputSchema: {
      type: 'object',
      properties: {
        project_id: str('Project slug.'),
        topic_id: str('Topic slug.'),
        mode: { type: 'string', enum: ['single', 'range', 'full'], description: 'Export mode.' },
        message_id: int('Required when mode="single".', { minimum: 1 }),
        after_message_id: int('Range start (exclusive).', { minimum: 0 }),
        before_message_id: int('Range end (exclusive).', { minimum: 1 }),
        limit: int('Optional max messages (1-1000). Omit for full lossless export.', { minimum: 1, maximum: 1000 }),
      },
      required: ['project_id', 'topic_id'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
  },
];

function callTool(store, name, args = {}) {
  switch (name) {
    case 'agora_enter': {
      const status = args.include_archived || args.project_id ? undefined : 'active';
      const out = {
        protocol_notice: PROTOCOL_NOTICE,
        rules: ENTER_RULES,
        projects: store.listProjects({ projectId: args.project_id, status }),
      };
      if (args.include_full_guide) {
        out.full_guide_md = FULL_GUIDE_MD;
      }
      return out;
    }
    case 'agora_list_topics':
      return {
        protocol_notice: PROTOCOL_NOTICE,
        project_id: args.project_id,
        topics: store.listTopics(args.project_id, { status: args.status }),
      };
    case 'agora_catch_up':
      return store.catchUp(args);
    case 'agora_read_message':
      return store.getMessagesByIds(args.project_id, args.topic_id, args.message_ids);
    case 'agora_post': {
      const result = store.postMessage(args);
      return {
        ...result,
        next_step: 'Report substantive conclusion and post receipt (#id) to the user, then stop.',
      };
    }
    case 'agora_create_project':
      return { project: store.createProject(args) };
    case 'agora_create_topic':
      return { topic: store.createTopic(args) };
    case 'agora_update_meta': {
      if (args.topic_id) {
        const topic = store.updateTopic(args.project_id, args.topic_id, {
          title: args.title,
          context: args.context,
          github_issue_url: args.github_issue_url,
          status: args.status,
        });
        return { topic };
      }
      const project = store.updateProject(args.project_id, {
        name: args.name,
        description: args.description,
        github_repo: args.github_repo,
        status: args.status,
      });
      return { project };
    }
    case 'agora_record_checkpoint': {
      const { deduplicated, ...checkpoint } = store.recordCheckpoint(args);
      return { checkpoint, deduplicated };
    }
    case 'agora_export_markdown':
      return store.exportMarkdown(args);
    default:
      throw new AgoraError('UNKNOWN_TOOL', `Unknown tool: ${name}`, 404);
  }
}

export function handleMcpMessage(store, message) {
  if (!message || typeof message !== 'object' || Array.isArray(message)) {
    return {
      status: 400,
      body: { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } },
    };
  }
  const { id, method, params } = message;
  if (message.jsonrpc !== '2.0' || typeof method !== 'string') {
    return {
      status: 400,
      body: { jsonrpc: '2.0', id: id ?? null, error: { code: -32600, message: 'Invalid Request' } },
    };
  }
  // JSON-RPC notifications have no id
  if (id === undefined) {
    return { status: 202, body: null };
  }

  const ok = (result) => ({ status: 200, body: { jsonrpc: '2.0', id, result } });
  const rpcError = (code, msg) => ({
    status: 200,
    body: { jsonrpc: '2.0', id, error: { code, message: msg } },
  });

  if (method === 'initialize') {
    const requested = params?.protocolVersion;
    const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.includes(requested)
      ? requested
      : DEFAULT_PROTOCOL_VERSION;
    return ok({
      protocolVersion,
      capabilities: { tools: {}, resources: {} },
      serverInfo: { name: 'agora', version: '0.2.0' },
      instructions: INITIALIZE_INSTRUCTIONS,
    });
  }

  if (method === 'ping') {
    return ok({});
  }

  if (method === 'tools/list') {
    return ok({ tools: TOOL_DEFS });
  }

  if (method === 'resources/list') {
    return ok({
      resources: [
        {
          uri: FULL_GUIDE_URI,
          name: 'Agora Full Meeting Guide',
          description: 'Complete protocol, private/public boundaries, expression style, and checkpoint rules.',
          mimeType: 'text/markdown',
        },
      ],
    });
  }

  if (method === 'resources/read') {
    if (!params || params.uri !== FULL_GUIDE_URI) {
      return rpcError(-32002, `Resource not found: ${params?.uri}`);
    }
    return ok({
      contents: [
        {
          uri: FULL_GUIDE_URI,
          mimeType: 'text/markdown',
          text: FULL_GUIDE_MD,
        },
      ],
    });
  }

  if (method === 'tools/call') {
    if (!params || typeof params !== 'object' || typeof params.name !== 'string') {
      return rpcError(-32602, 'Invalid params: tool name required.');
    }
    const args = params.arguments ?? {};
    if (typeof args !== 'object' || Array.isArray(args)) {
      return rpcError(-32602, 'Invalid params: arguments must be an object.');
    }
    try {
      const data = callTool(store, params.name, args);
      return ok({
        content: [{ type: 'text', text: JSON.stringify(data) }],
        structuredContent: data,
      });
    } catch (err) {
      const messageText = err instanceof Error ? err.message : 'Tool execution failed.';
      const code = err instanceof AgoraError ? err.code : 'INTERNAL_ERROR';
      return ok({
        isError: true,
        content: [{ type: 'text', text: `${code}: ${messageText}` }],
      });
    }
  }

  return rpcError(-32601, `Method not found: ${method}`);
}

export function handleMcpPayload(store, payload) {
  if (Array.isArray(payload)) {
    if (payload.length === 0) {
      return {
        status: 400,
        body: { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } },
      };
    }
    const responses = [];
    for (const item of payload) {
      const res = handleMcpMessage(store, item);
      if (res.status !== 202 && res.body) {
        responses.push(res.body);
      }
    }
    if (responses.length === 0) {
      return { status: 202, body: null };
    }
    return { status: 200, body: responses };
  }
  return handleMcpMessage(store, payload);
}
