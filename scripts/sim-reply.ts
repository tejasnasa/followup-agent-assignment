import { readFileSync } from "node:fs";
import path from "node:path";

import { config } from "dotenv";

const root = process.cwd();
config({ path: path.join(root, ".env.local"), quiet: true });
config({ path: path.join(root, ".env"), quiet: true });

const { getDb, getPool } = await import("../db/index");
const { ingestAndClassifyReply } = await import("../lib/classify");
const { loadSeedPlanFromFixtures } = await import("../lib/fixtures");
const {
  buildSampleReplyMessage,
  parseSampleReplies,
  parseSimReplyInput,
} = await import("../lib/inbound");

function getArg(args: string[], name: string): string | undefined {
  const prefix = `${name}=`;
  const eq = args.find((arg) => arg.startsWith(prefix));
  if (eq) return eq.slice(prefix.length);
  const index = args.indexOf(name);
  if (index !== -1 && index + 1 < args.length) return args[index + 1];
  return undefined;
}

function usage(): string {
  return [
    "Usage:",
    "  npm run sim:reply -- --sample 1[,2,...]",
    "  npm run sim:reply -- --json '{\"from\":\"...\",\"subject\":\"...\",\"body\":\"...\"}'",
    "  npm run sim:reply -- --json-file reply.json",
    "  npm run sim:reply -- --from a@b.test --subject \"Re: ...\" --body \"...\" [--in-reply-to <id>] [--references \"<id> ...\"] [--message-id <id>] [--uid 123] [--received-at ISO]",
    "  npm run sim:reply -- --raw-file message.eml",
  ].join("\n");
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  if (args.includes("--help") || args.includes("-h") || args.length === 0) {
    console.log(usage());
    return;
  }

  const db = getDb();
  const results: unknown[] = [];

  const sampleArg = getArg(args, "--sample");
  if (sampleArg !== undefined) {
    const numbers = sampleArg
      .split(",")
      .map((part) => Number(part.trim()))
      .filter((value) => Number.isInteger(value) && value > 0);
    if (numbers.length === 0) throw new Error("--sample expects one or more sample reply numbers");

    const fixtures = parseSampleReplies(
      readFileSync(path.join(root, "data", "sample_replies.md"), "utf8"),
    );
    const plan = loadSeedPlanFromFixtures(root);
    for (const number of numbers) {
      const fixture = fixtures.find((item) => item.number === number);
      if (!fixture) throw new Error(`Sample reply #${number} was not found`);
      const input = await parseSimReplyInput(buildSampleReplyMessage(fixture, plan));
      results.push(await ingestAndClassifyReply(db, input));
    }
  } else {
    let payload: Record<string, unknown>;
    const jsonFile = getArg(args, "--json-file");
    const jsonInline = getArg(args, "--json");
    if (jsonFile !== undefined) {
      payload = JSON.parse(readFileSync(path.resolve(root, jsonFile), "utf8")) as Record<
        string,
        unknown
      >;
    } else if (jsonInline !== undefined) {
      payload = JSON.parse(jsonInline) as Record<string, unknown>;
    } else {
      payload = {};
      const from = getArg(args, "--from");
      if (from !== undefined) payload.from = from;
      const to = getArg(args, "--to");
      if (to !== undefined) payload.to = to;
      const subject = getArg(args, "--subject");
      if (subject !== undefined) payload.subject = subject;
      const body = getArg(args, "--body");
      if (body !== undefined) payload.body = body;
      const messageId = getArg(args, "--message-id");
      if (messageId !== undefined) payload.messageId = messageId;
      const inReplyTo = getArg(args, "--in-reply-to");
      if (inReplyTo !== undefined) payload.inReplyTo = inReplyTo;
      const references = getArg(args, "--references");
      if (references !== undefined) payload.references = references;
      const uid = getArg(args, "--uid");
      if (uid !== undefined) payload.uid = Number(uid);
      const receivedAt = getArg(args, "--received-at");
      if (receivedAt !== undefined) payload.receivedAt = receivedAt;
      const rawFile = getArg(args, "--raw-file");
      if (rawFile !== undefined) {
        payload.raw = readFileSync(path.resolve(root, rawFile), "utf8");
      }
    }
    const input = await parseSimReplyInput(payload);
    results.push(await ingestAndClassifyReply(db, input));
  }

  console.log(JSON.stringify(results.length === 1 ? results[0] : results, null, 2));
}

try {
  await main();
} catch (error) {
  console.error(`sim:reply failed: ${error instanceof Error ? error.message : String(error)}`);
  if (process.argv.slice(2).length === 0) console.error(usage());
  process.exitCode = 1;
} finally {
  await getPool().end();
}
