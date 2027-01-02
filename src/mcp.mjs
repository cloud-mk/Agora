import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { CallToolRequestSchema, ListToolsRequestSchema, ListResourcesRequestSchema, ReadResourceRequestSchema, McpError, ErrorCode } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { INITIALIZE_INSTRUCTIONS, PROTOCOL_NOTICE, ENTER_RULES, GUIDE, HOST_REPORT } from './protocol.mjs';
import { AgoraError } from './store.mjs';

const slug = z.string().regex(/^[a-z0-9][a-z0-9._-]{0,63}$/);
const room = { project_id: slug, topic_id: slug };
const id = z.int().positive();
const bounds = { after_message_id: z.int().nonnegative().optional(), before_message_id: id.optional() };
const text = z.string().min(1);
const repo = text.nullable().optional();
const optional = z.string().optional();
const projectStatus = z.enum(['active', 'archived']).optional();
const topicStatus = z.enum(['open', 'closed']).optional();
const archiveFields = {
  archive_issue_url: repo, github_pr_url: repo, development_branch: repo,
  archive_destination: z.enum(['private_issue', 'pull_request']).nullable().optional(),
};
const receipt = ({ id, project_id, status }) => ({ id, project_id, status });

function tool(description, fields, run, write = false) {
  return { description, schema: z.strictObject(fields), run, write };
}

const actions = {
  enter: tool('Start here. Active projects and ground rules. guide=true for archive instructions.', {
    project_id: slug.optional(), status: projectStatus, guide: z.boolean().optional(),
  }, (s, a) => ({
    protocol_notice: PROTOCOL_NOTICE, rules: a.guide ? GUIDE : ENTER_RULES,
    archive_repository: s.getArchiveRepository(),
    projects: s.listProjects({ projectId: a.project_id, status: a.status ?? (a.project_id ? undefined : 'active') })
      .map(({ id, name, topic_count }) => ({ id, name, topic_count })),
  })),
  list_topics: tool('Find a topic and pending counts.', { project_id: slug, status: topicStatus },
    (s, a) => ({ topics: s.listTopics(a.project_id, a) })),
  archive_context: tool('Locate minutes targets from persisted metadata. Read-only: reports bindings, saved choice and instance/history markers. An unbound PR needs GitHub discovery first; unbound historical Issue matches need a resume/new-meeting choice. Read the guide; verify visibility, access and PR head with your GitHub tools. Never fall back publicly.', room,
    (s, a) => s.archiveContext(a)),
  configure_archive: tool('Set the instance default private archive repository once, only with user authorization. Verify that it exists, is private and writable through your GitHub tools first; Agora does not check GitHub or store credentials. Existing bound archives are preserved.', {
    github_repo: text.nullable(),
  }, (s, a) => ({ archive: s.configureArchive(a) }), true),
  catch_up: tool('New session: omit cursors. Pass coverage for next full page, after_message_id for deltas, or before_message_id to read older originals. Compact is preview only. Form your own view and follow the enter rules for private reporting or authorized replies.', {
    ...room, ...bounds, through_message_id: id.optional(), coverage: text.optional(), mode: z.enum(['full', 'compact']).optional(),
    limit: id.max(100).optional(), byte_budget: id.optional(), include_summary: z.boolean().optional(),
  }, (s, a) => s.catchUp(a)),
  read_message: tool('Read 1–20 original messages.', { ...room, message_ids: z.array(id).min(1).max(20) },
    (s, a) => s.getMessagesByIds(a.project_id, a.topic_id, a.message_ids)),
  post: tool('Publish within explicit user authorization; do not ask again for already approved posting. Reuse idempotency_key on retry. Follow the enter rules for the client report.', {
    ...room, author_name: text, body_md: text, client_hint: optional, reply_to_ids: z.array(id).max(100).optional(),
    idempotency_key: text.max(128).optional(),
  }, (s, a) => ({ ...s.postMessage(a), next: HOST_REPORT }), true),
  create_project: tool('Create a project. github_repo is optional owner/repo.', {
    id: slug, name: text, description: optional, github_repo: repo,
  }, (s, a) => ({ project: receipt(s.createProject(a)) }), true),
  create_topic: tool('Open a topic. Source Issue, private archive Issue and current PR bindings are independent.', {
    project_id: slug, id: slug, title: text, context: optional, github_issue_url: repo, ...archiveFields,
  }, (s, a) => ({ topic: receipt(s.createTopic(a)) }), true),
  update_meta: tool('Edit project, or specify topic_id to edit topic only.', {
    project_id: slug, topic_id: slug.optional(), name: optional, description: optional, github_repo: repo,
    title: optional, context: optional, github_issue_url: repo, ...archiveFields,
    status: z.enum(['active', 'archived', 'open', 'closed']).optional(),
  }, (s, { project_id, topic_id, ...fields }) => {
    const allowed = topic_id ? ['title', 'context', 'github_issue_url', 'status', ...Object.keys(archiveFields)] : ['name', 'description', 'github_repo', 'status'];
    if (Object.keys(fields).some(k => !allowed.includes(k))) throw new AgoraError('INVALID_INPUT', 'Do not mix project and topic edits.');
    return topic_id ? { topic: receipt(s.updateTopic(project_id, topic_id, fields)) }
      : { project: receipt(s.updateProject(project_id, fields)) };
  }, true),
  record_checkpoint: tool('After successful GitHub archival to the selected archive target only. Use archive_context first, full-page coverage and next_after_id. PR minutes require an ordinary Conversation Comment URL. Retry with the existing URL.', {
    ...room, covered_through_message_id: id, coverage: text, github_url: text, summary_md: text, recorded_by: text,
  }, (s, a) => ({ checkpoint: s.recordCheckpoint(a) }), true),
  export_markdown: tool('Markdown originals by default. include_checkpoints=true adds historical minutes after their covered messages in full/range exports. For paging use range with next_after_id as after_message_id. Prefer HTTP file for large topics.', {
    ...room, mode: z.enum(['single', 'range', 'full']).optional(), message_id: id.optional(), ...bounds, limit: id.max(1000).optional(),
    include_checkpoints: z.boolean().optional(),
  }, (s, a) => s.exportMarkdown(a)),
};

export function execute(store, action, input) {
  if (!Object.hasOwn(actions, action)) throw new AgoraError('UNKNOWN_TOOL', 'Unknown operation.', 404);
  const { schema, run } = actions[action];
  const parsed = schema.safeParse(input);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new AgoraError('INVALID_INPUT', 'Check ' + (issue.path.join('.') || 'fields') + ' (' + issue.code + ').');
  }
  return run(store, parsed.data);
}

const tools = Object.entries(actions).map(([key, { description, schema, write }]) => {
  const { $schema, ...inputSchema } = z.toJSONSchema(schema, { target: 'draft-7' });
  return {
    name: 'agora_' + key, description, inputSchema,
    annotations: { readOnlyHint: !write, destructiveHint: false, openWorldHint: false },
  };
});

export async function handleMcp(store, req, res, payload) {
  const server = new Server({ name: 'agora', version: '1.1.1' }, {
    capabilities: { tools: {}, resources: {} }, instructions: INITIALIZE_INSTRUCTIONS,
  });
  const uri = 'agora://guide/full';
  server.setRequestHandler(ListResourcesRequestSchema, () => ({
    resources: [{ uri, name: 'Agora meeting guide', mimeType: 'text/plain' }],
  }));
  server.setRequestHandler(ReadResourceRequestSchema, ({ params }) => {
    if (params.uri !== uri) throw new McpError(ErrorCode.InvalidParams, 'Unknown Agora resource.');
    return { contents: [{ uri, mimeType: 'text/plain', text: GUIDE.join('\n') }] };
  });
  server.setRequestHandler(ListToolsRequestSchema, () => ({ tools }));
  server.setRequestHandler(CallToolRequestSchema, ({ params }) => {
    try {
      if (!params.name.startsWith('agora_')) throw new AgoraError('UNKNOWN_TOOL', 'Unknown tool.');
      const result = execute(store, params.name.slice(6), params.arguments ?? {});
      // One portable representation. Some clients feed both structuredContent and text to the model.
      return { content: [{ type: 'text', text: JSON.stringify(result) }] };
    } catch (err) {
      const message = err instanceof AgoraError ? err.code + ': ' + err.message : 'Internal error.';
      return { isError: true, content: [{ type: 'text', text: message }] };
    }
  });
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  res.once('close', () => void server.close());
  await server.connect(transport);
  await transport.handleRequest(req, res, payload);
}
