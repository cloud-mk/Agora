import { randomBytes } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { backupDatabase, restoreDatabase, verifyIntegrity, requireExistingDatabase } from './backup.mjs';
import { createAgoraServer } from './http.mjs';
import { openStore } from './store.mjs';
import { previewCleanup } from './cleanup.mjs';

function parseFlags(args) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < args.length; i++) {
    const token = args[i];
    if (token === '--') {
      positional.push(...args.slice(i + 1));
      break;
    }
    if (token.startsWith('--')) {
      const key = token.slice(2);
      const next = args[i + 1];
      if (next !== undefined && !next.startsWith('--')) {
        flags[key] = next;
        i++;
      } else {
        flags[key] = true;
      }
    } else {
      positional.push(token);
    }
  }
  return { positional, flags };
}

function getDbPath(flags) {
  if (flags.db) return resolve(flags.db);
  const home = resolve(process.env.AGORA_HOME || process.cwd());
  return process.env.AGORA_DB
    ? resolve(process.env.AGORA_DB)
    : join(home, 'data', 'agora.sqlite');
}

function loadTokens() {
  const raw = [];
  if (process.env.AGORA_TOKENS) {
    raw.push(...process.env.AGORA_TOKENS.split(/[,\r\n]+/));
  }
  if (process.env.AGORA_TOKEN) {
    raw.push(process.env.AGORA_TOKEN);
  }
  if (process.env.AGORA_TOKEN_FILE) {
    const content = readFileSync(process.env.AGORA_TOKEN_FILE, 'utf8');
    raw.push(...content.split(/[,\r\n]+/));
  }
  return raw.map((s) => s.trim()).filter(Boolean);
}

function printUsage() {
  console.log(`Agora V1 CLI
Usage:
  node src/cli.mjs serve
  node src/cli.mjs token generate --out <new-file>
  node src/cli.mjs verify <db-or-backup>
  node src/cli.mjs oauth list
  node src/cli.mjs oauth revoke <client_id>
  node src/cli.mjs archive show
  node src/cli.mjs archive configure --repo <private-owner/repo|null>
  node src/cli.mjs archive target <project_id> <topic_id>
  node src/cli.mjs project list
  node src/cli.mjs project create <id> --name <name> [--description <md>] [--repo <owner/repo>]
  node src/cli.mjs project update <id> [--name <name>] [--description <md>] [--repo <owner/repo>] [--status active|archived]
  node src/cli.mjs project delete <id> --confirm <id>
  node src/cli.mjs topic list <project_id>
  node src/cli.mjs topic create <project_id> <topic_id> --title <title> [--context <md>] [--issue <url>]
  node src/cli.mjs topic update <project_id> <topic_id> [--title <title>] [--context <md>] [--issue <url>] [--status open|closed]
    Archive flags for topic create/update: --archive-issue <url|null> --pr <url|null> --branch <name|null> --archive-destination private_issue|pull_request|null
  node src/cli.mjs topic delete <project_id> <topic_id> --confirm <project_id>/<topic_id>
  node src/cli.mjs topic clear <project_id> <topic_id> [--dry-run | --confirm <project_id>/<topic_id>]
  node src/cli.mjs project clear <project_id> [--dry-run | --confirm <project_id>]
  node src/cli.mjs delete-all-projects [--dry-run | --confirm DELETE-ALL]
  node src/cli.mjs export <project> <topic> [--include-checkpoints] [--out <new-file>]
  node src/cli.mjs backup [--out <path>]
  node src/cli.mjs restore <backup_file> <new_data_dir>

Optional flag for DB commands: --db <path> (or set AGORA_HOME / AGORA_DB)`);
}

function openExistingStore(flags) {
  return openStore(requireExistingDatabase(getDbPath(flags)));
}

function main() {
  const [cmd, sub, ...rest] = process.argv.slice(2);
  if (!cmd || cmd === '--help' || cmd === '-h') {
    printUsage();
    process.exit(0);
  }

  if (cmd === 'token' && sub === 'generate') {
    const { flags } = parseFlags(rest);
    const token = randomBytes(32).toString('hex');
    if (typeof flags.out !== 'string') throw new Error('Use --out <new-file> to avoid printing credentials.');
    writeFileSync(flags.out, token + '\n', { flag: 'wx', mode: 0o600 });
    return;
  }

  if (cmd === 'verify') {
    if (!sub) throw new Error('Specify a database or snapshot path.');
    verifyIntegrity(resolve(sub));
    console.log('OK');
    return;
  }

  if (cmd === 'serve') {
    const { flags } = parseFlags(sub ? [sub, ...rest] : rest);
    const dbPath = getDbPath(flags);
    const host = process.env.AGORA_HOST || '127.0.0.1';
    const port = Number(process.env.AGORA_PORT || 4140);
    const tokens = loadTokens();
    if (!['127.0.0.1', '::1', 'localhost'].includes(host)) throw new Error('Use a loopback listener behind HTTPS.');
    const store = openStore(dbPath);
    const server = createAgoraServer(store, {
      tokens, publicUrl: process.env.AGORA_PUBLIC_URL || (host === '127.0.0.1' ? undefined :
        'http://' + (host === '::1' ? '[::1]' : host) + ':' + port),
    });
    server.listen(port, host, () => {
      console.error(`[agora] listening on http://${host}:${port} (db: ${dbPath})`);
    });
    let closing = false;
    const shutdown = () => {
      if (closing) return;
      closing = true;
      setTimeout(() => {
        server.closeAllConnections();
        process.exit(1);
      }, 5000).unref();
      server.close(() => {
        store.close();
        process.exit(0);
      });
    };
    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);
    return;
  }

  if (cmd === 'archive') {
    const { positional, flags } = parseFlags(rest);
    if (!((sub === 'show' && positional.length === 0) || (sub === 'configure' && positional.length === 0 && typeof flags.repo === 'string') ||
          (sub === 'target' && positional.length === 2))) throw new Error('Usage: archive show | archive configure --repo <private-owner/repo|null> | archive target <project> <topic>');
    const store = openExistingStore(flags);
    try {
      const result = sub === 'show' ? { github_repo: store.getArchiveRepository(), verification_required: true }
        : sub === 'configure' ? store.configureArchive({ github_repo: flags.repo === 'null' ? null : flags.repo })
          : store.archiveContext({ project_id: positional[0], topic_id: positional[1] });
      console.log(JSON.stringify(result, null, 2));
    } finally { store.close(); }
    return;
  }

  if (cmd === 'oauth') {
    const { positional, flags } = parseFlags(rest);
    if (!((sub === 'list' && positional.length === 0) || (sub === 'revoke' && positional.length === 1))) {
      throw new Error('Usage: oauth list | oauth revoke <client_id> [--db <path>]');
    }
    const store = openExistingStore(flags);
    try {
      console.log(JSON.stringify(sub === 'list' ? { clients: store.oauth.listClients() }
        : store.oauth.revokeClient(positional[0]), null, 2));
    } finally { store.close(); }
    return;
  }

  if (cmd === 'export') {
    const { positional, flags } = parseFlags(sub ? [sub, ...rest] : rest);
    if (positional.length !== 2 || flags.out === true ||
        (flags['include-checkpoints'] !== undefined && flags['include-checkpoints'] !== true)) {
      throw new Error('Usage: export <project> <topic> [--include-checkpoints] [--out <new-file>]');
    }
    const store = openExistingStore(flags);
    try {
      const [project_id, topic_id] = positional;
      const { markdown } = store.exportMarkdown({ project_id, topic_id, include_checkpoints: flags['include-checkpoints'] === true });
      if (flags.out) writeFileSync(flags.out, markdown, { flag: 'wx', mode: 0o600 });
      else process.stdout.write(markdown);
    } finally {
      store.close();
    }
    return;
  }

  if (cmd === 'backup') {
    const { flags } = parseFlags(sub ? [sub, ...rest] : rest);
    const dbPath = getDbPath(flags);
    const home = resolve(process.env.AGORA_HOME || process.cwd());
    const outPath = flags.out ? resolve(flags.out) : join(home, 'backup', 'agora.sqlite');
    const result = backupDatabase(dbPath, outPath);
    console.log(JSON.stringify(result, null, 2));
    return;
  }

  if (cmd === 'restore') {
    const args = sub ? [sub, ...rest] : rest;
    const { positional } = parseFlags(args);
    if (positional.length !== 2) {
      throw new Error('Usage: restore <backup_file> <new_data_dir>');
    }
    const result = restoreDatabase(positional[0], positional[1]);
    console.log(JSON.stringify(result, null, 2));
    return;
  }

  if (((cmd === 'project' || cmd === 'topic') && sub === 'clear') || ['delete-all-projects', 'clear-all'].includes(cmd)) {
    const all = ['delete-all-projects', 'clear-all'].includes(cmd);
    const { positional, flags } = parseFlags(all ? (sub ? [sub, ...rest] : rest) : rest);
    const count = all ? 0 : cmd === 'topic' ? 2 : 1;
    if (positional.length !== count || Object.keys(flags).some(k => !['db', 'confirm', 'dry-run'].includes(k)) ||
        (flags['dry-run'] !== undefined && flags['dry-run'] !== true) || flags.db === true ||
        (flags['dry-run'] && flags.confirm !== undefined)) {
      throw new Error('Use topic clear <project> <topic>, project clear <project>, or delete-all-projects, with --dry-run or an exact --confirm.');
    }
    const expected = all ? 'DELETE-ALL' : positional.join('/');
    if (!flags['dry-run'] && flags.confirm !== expected) throw new Error(`Safety check failed. Pass --confirm ${expected}, or preview with --dry-run. No data deleted.`);
    const dbPath = getDbPath(flags);
    if (flags['dry-run']) {
      console.log(JSON.stringify(previewCleanup(dbPath, all ? undefined : positional[0], cmd === 'topic' ? positional[1] : undefined), null, 2));
      return;
    }
    const store = openExistingStore(flags);
    try {
      const dryRun = flags['dry-run'] === true;
      console.log(JSON.stringify(all ? store.deleteAllProjects(dryRun) : cmd === 'topic'
        ? store.clearTopic(...positional, dryRun) : store.clearProject(positional[0], dryRun), null, 2));
    } finally { store.close(); }
    return;
  }

  if (cmd === 'project') {
    const { positional, flags } = parseFlags(rest);
    const store = openExistingStore(flags);
    try {
      if (sub === 'list') {
        console.log(JSON.stringify(store.listProjects(), null, 2));
      } else if (sub === 'create') {
        const [id] = positional;
        if (!id || !flags.name) {
          throw new Error('Usage: project create <id> --name <name> [--description <md>] [--repo <owner/repo>]');
        }
        const project = store.createProject({
          id,
          name: flags.name,
          description: flags.description || '',
          github_repo: flags.repo || null,
        });
        console.log(JSON.stringify(project, null, 2));
      } else if (sub === 'update') {
        const [id] = positional;
        if (!id) throw new Error('Usage: project update <id> [options]');
        const project = store.updateProject(id, {
          name: flags.name,
          description: flags.description,
          github_repo: flags.repo === 'null' ? null : flags.repo,
          status: flags.status,
        });
        console.log(JSON.stringify(project, null, 2));
      } else if (sub === 'delete') {
        const [id] = positional;
        if (!id || flags.confirm !== id) {
          throw new Error(`Safety check failed. Pass --confirm ${id || '<id>'} to delete local Agora data (GitHub archives are unaffected).`);
        }
        console.log(JSON.stringify(store.deleteProject(id), null, 2));
      } else {
        throw new Error(`Unknown project subcommand: ${sub}`);
      }
    } finally {
      store.close();
    }
    return;
  }

  if (cmd === 'topic') {
    const { positional, flags } = parseFlags(rest);
    const store = openExistingStore(flags);
    try {
      if (sub === 'list') {
        const [pid] = positional;
        if (!pid) throw new Error('Usage: topic list <project_id>');
        console.log(JSON.stringify(store.listTopics(pid), null, 2));
      } else if (sub === 'create') {
        const [pid, tid] = positional;
        if (!pid || !tid || !flags.title) {
          throw new Error('Usage: topic create <project_id> <topic_id> --title <title> [--context <md>] [--issue <url>]');
        }
        const topic = store.createTopic({
          project_id: pid,
          id: tid,
          title: flags.title,
          context: flags.context || '',
          github_issue_url: flags.issue || null,
          archive_issue_url: flags['archive-issue'] === 'null' ? null : flags['archive-issue'],
          github_pr_url: flags.pr === 'null' ? null : flags.pr,
          development_branch: flags.branch === 'null' ? null : flags.branch,
          archive_destination: flags['archive-destination'] === 'null' ? null : flags['archive-destination'],
        });
        console.log(JSON.stringify(topic, null, 2));
      } else if (sub === 'update') {
        const [pid, tid] = positional;
        if (!pid || !tid) throw new Error('Usage: topic update <project_id> <topic_id> [options]');
        const topic = store.updateTopic(pid, tid, {
          title: flags.title,
          context: flags.context,
          github_issue_url: flags.issue === 'null' ? null : flags.issue,
          archive_issue_url: flags['archive-issue'] === 'null' ? null : flags['archive-issue'],
          github_pr_url: flags.pr === 'null' ? null : flags.pr,
          development_branch: flags.branch === 'null' ? null : flags.branch,
          archive_destination: flags['archive-destination'] === 'null' ? null : flags['archive-destination'],
          status: flags.status,
        });
        console.log(JSON.stringify(topic, null, 2));
      } else if (sub === 'delete') {
        const [pid, tid] = positional;
        const expected = `${pid}/${tid}`;
        if (!pid || !tid || flags.confirm !== expected) {
          throw new Error(`Safety check failed. Pass --confirm ${expected} to delete local topic data (GitHub archives are unaffected).`);
        }
        console.log(JSON.stringify(store.deleteTopic(pid, tid), null, 2));
      } else {
        throw new Error(`Unknown topic subcommand: ${sub}`);
      }
    } finally {
      store.close();
    }
    return;
  }

  printUsage();
  process.exit(1);
}

try {
  process.umask(0o077);
  main();
} catch (err) {
  console.error(`[agora] error: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
}
