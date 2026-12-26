import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { backupDatabase, restoreDatabase, verifyDatabase } from './backup.mjs';
import { createAgoraServer } from './http.mjs';
import { openStore } from './store.mjs';

function parseFlags(args) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < args.length; i++) {
    const token = args[i];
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
  console.log(`Agora CLI (v0.2.0)
Usage:
  node src/cli.mjs serve
  node src/cli.mjs token generate
  node src/cli.mjs project list
  node src/cli.mjs project create <id> --name <name> [--description <md>] [--repo <owner/repo>]
  node src/cli.mjs project update <id> [--name <name>] [--description <md>] [--repo <owner/repo>] [--status active|archived]
  node src/cli.mjs project delete <id> --confirm <id>
  node src/cli.mjs topic list <project_id>
  node src/cli.mjs topic create <project_id> <topic_id> --title <title> [--context <md>] [--issue <url>]
  node src/cli.mjs topic update <project_id> <topic_id> [--title <title>] [--context <md>] [--issue <url>] [--status open|closed]
  node src/cli.mjs topic delete <project_id> <topic_id> --confirm <project_id>/<topic_id>
  node src/cli.mjs export <project_id> <topic_id> [--out <file.md>]
  node src/cli.mjs verify
  node src/cli.mjs backup [--out <path>]
  node src/cli.mjs restore <backup_file> <new_data_dir>

Optional flag for DB commands: --db <path> (or set AGORA_HOME / AGORA_DB)`);
}

function main() {
  const [cmd, sub, ...rest] = process.argv.slice(2);
  if (!cmd || cmd === '--help' || cmd === '-h') {
    printUsage();
    process.exit(0);
  }

  if (cmd === 'token' && sub === 'generate') {
    console.log(randomBytes(32).toString('hex'));
    return;
  }

  if (cmd === 'serve') {
    const { flags } = parseFlags(sub ? [sub, ...rest] : rest);
    const dbPath = getDbPath(flags);
    const host = process.env.AGORA_HOST || '127.0.0.1';
    const port = Number(process.env.AGORA_PORT || 4140);
    const tokens = loadTokens();
    if (tokens.length === 0) {
      console.error('Error: Set AGORA_TOKEN, AGORA_TOKENS, or AGORA_TOKEN_FILE before starting.');
      process.exit(1);
    }
    const store = openStore(dbPath);
    const server = createAgoraServer(store, { tokens });
    server.listen(port, host, () => {
      console.error(`[agora] listening on http://${host}:${port} (db: ${dbPath})`);
    });
    const shutdown = () => {
      server.close(() => {
        store.close();
        process.exit(0);
      });
    };
    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);
    return;
  }

  if (cmd === 'verify') {
    const { flags } = parseFlags(sub ? [sub, ...rest] : rest);
    const dbPath = getDbPath(flags);
    const report = verifyDatabase(dbPath);
    console.log(JSON.stringify(report, null, 2));
    if (!report.ok) process.exit(1);
    return;
  }

  if (cmd === 'export') {
    const args = sub ? [sub, ...rest] : rest;
    const { positional, flags } = parseFlags(args);
    const [pid, tid] = positional;
    if (!pid || !tid) {
      throw new Error('Usage: export <project_id> <topic_id> [--out <file.md>]');
    }
    const store = openStore(getDbPath(flags));
    try {
      const result = store.exportMarkdown({ project_id: pid, topic_id: tid, mode: 'full' });
      if (flags.out) {
        const outFile = resolve(flags.out);
        mkdirSync(dirname(outFile), { recursive: true });
        writeFileSync(outFile, result.markdown, 'utf8');
        console.log(
          JSON.stringify({ exported_path: outFile, message_count: result.message_count }, null, 2),
        );
      } else {
        process.stdout.write(result.markdown);
      }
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

  if (cmd === 'project') {
    const { positional, flags } = parseFlags(rest);
    const store = openStore(getDbPath(flags));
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
    const store = openStore(getDbPath(flags));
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
        });
        console.log(JSON.stringify(topic, null, 2));
      } else if (sub === 'update') {
        const [pid, tid] = positional;
        if (!pid || !tid) throw new Error('Usage: topic update <project_id> <topic_id> [options]');
        const topic = store.updateTopic(pid, tid, {
          title: flags.title,
          context: flags.context,
          github_issue_url: flags.issue === 'null' ? null : flags.issue,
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
  main();
} catch (err) {
  console.error(`[agora] error: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
}
