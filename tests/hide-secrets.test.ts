import { describe, expect, it } from "vitest";

import type { HookEvent } from "@/lib/hook/payload";
import { buildRecord } from "@/lib/hook/spool-record";
import { buildCaptures } from "@/lib/interventions/capture";
import type { InterventionFinding } from "@/lib/interventions/types";
import { HIDDEN, hideSecrets } from "@/lib/telemetry/hide-secrets";

// Every value is invented, and joined at run time so that no scanner reads
// this file as holding a real one.
//
// What a green run means: the shapes listed here are hidden, and the listed
// ordinary commands are untouched. It does not mean that no secret can get
// through — a short password passed as a bare argument to an unknown tool
// looks like any other word.
const fill = (n: number) => "a1B2c3D4e5F6g7H8".repeat(8).slice(0, n);
const hex = (n: number) => "3f9a0c7be1d24856".repeat(8).slice(0, n);
const join = (...parts: string[]) => parts.join("");
const bot = join("1234567890", ":AA", fill(33));
const appPassword = "abcd efgh ijkl mnop";
const long = fill(20);

describe("hideSecrets", () => {
  it.each([
    ["model key", join("sk-", "ant-", fill(40))],
    ["project model key", join("sk-", "proj-", fill(20), "_", fill(20), "-", fill(9))],
    ["payment key", join("sk_", "live_", fill(24))],
    ["mail key", join("re", "_", fill(8), "_", fill(24))],
    ["code host token", join("gh", "p_", fill(36))],
    ["code host fine-grained token", join("github", "_pat_", fill(60))],
    ["file store token", join("vercel", "_blob_rw_", fill(30))],
    ["database password", join("npg", "_", fill(12))],
    ["bot token", bot],
    ["signed token", join("eyJ", fill(20), ".eyJ", fill(30), ".", fill(43))],
    [
      "private key",
      join("-----BEGIN ", "PRIVATE KEY-----\n", fill(64), "\n-----END ", "PRIVATE KEY-----"),
    ],
    [
      "private key block",
      join("-----BEGIN PGP ", "PRIVATE KEY BLOCK-----\n", fill(64), "\n-----END PGP ").concat(
        "PRIVATE KEY BLOCK-----",
      ),
    ],
    ["app password", appPassword],
    ["random mixed text", fill(40)],
    ["random base64", join(fill(20), "/", fill(10), "+", fill(12), "=")],
    ["random hex", hex(64)],
  ])("hides a %s wherever it appears", (name, secret) => {
    expect(hideSecrets(`tool '${secret}' | cat`)).toBe(`tool '${HIDDEN}' | cat`);
    // An escaped newline leaves a letter touching the value. Four short words
    // are only a credential when they are the whole of a quoted string.
    if (name === "app password") return;
    expect(hideSecrets(`{"out":"line\\n${secret}"}`)).not.toContain(secret.slice(-12));
  });

  it.each([
    // The password half of an address.
    ["DATABASE_URL=postgresql://app:hunter2@db:5432/x npm test", "hunter2"],
    ["psql 'postgresql://app:p@ss@db:5432/x'", "p@ss", "ss@"],
    ["psql 'postgresql://app:pa/ss@db/x'", "pa/ss"],
    ["psql 'postgresql://app:$ecret1@db/x'", "ecret1"],
    ["redis-cli -u redis://:hunter2@h:6379", "hunter2"],
    [`curl https://api.example.com/bot${bot}/getMe`, bot.slice(-20)],
    // Request headers.
    [`curl -H "Authorization: Bearer ${long}" https://x`, long],
    [`curl -H "Authorization: Bearer abc:def:${long}" https://x`, "abc", long],
    ["curl -H 'Authorization: hunter2' https://x", "hunter2"],
    ["curl -H 'X-Api-Key: hunter2' https://x", "hunter2"],
    ["curl -H 'Cookie: sid=hunter2; other=hunter3' https://x", "hunter2", "hunter3"],
    ["curl -H 'X-Auth-Token: correcthorse' https://x", "correcthorse"],
    ["curl 'https://x/y?key=hunter2&page=2'", "hunter2"],
    ["curl -u bob:hunter2 https://x", "hunter2"],
    ["curl --user 'bob:hun ter2' https://x", "hun", "ter2"],
    // A name, then the value, in every way it gets written.
    ["PASSWORD=hunter2 npm start", "hunter2"],
    ["AUTH_SECRET=longenough npm start", "longenough"],
    [`MAIL_PASSWORD="${appPassword}" npm start`, "abcd", "mnop"],
    [`MAIL_PASSWORD='${appPassword}`, "abcd", "mnop"],
    ['PASSWORD="hun;ter|2&more" x', "hun", "ter", "more"],
    ['PASSWORD="hun\\"ter2" x', "hun", "ter2"],
    ["PASSWORD='$ecretvalue' x", "ecretvalue"],
    ["PASSWORD=hunt'er2more' x", "hunt", "er2more"],
    ["PASSWORD=${PASSWORD:-hunter2} x", "hunter2"],
    ["PASSWORD=$(echo hunter2) x", "hunter2"],
    ["SECRET_VALUE=hunter2 API_KEY_PROD=hunter3 x", "hunter2", "hunter3"],
    ["DB_PASS=hunter2 dbPwd=hunter3 SIGNING_KEY=hunter4 x", "hunter2", "hunter3", "hunter4"],
    ['NEXTAUTH_SECRET="hunter2" x', "hunter2"],
    ["{ password: hash, totpSecret: hunter2 }", "hunter2"],
    [`psql -c "update a set \\"totpSecret\\"='hunter2'"`, "hunter2"],
    ["mail_pw=hunter2 tok='hunter3' x", "hunter2", "hunter3"],
    [`curl https://hooks.example.com/services/T01/B02/${fill(24)}`, long],
    ["$env:MY_TOKEN = 'hunter2'; x", "hunter2"],
    ['echo {"api_key": "hunter2"}', "hunter2"],
    ['curl -d "{\\"password\\":\\"hunter2\\",\\"clientSecret\\":\\"hunter3\\"}"', "hunter2", "3"],
    ["tool --password correcthorse run", "correcthorse"],
    ["tool --api-key=hunter2 -Token hunter3 run", "hunter2", "hunter3"],
    [`setx API_KEY ${long}`, long],
    ["sshpass -p hunter2 ssh h", "hunter2"],
    ["mysql -u root -phunter2 db", "hunter2"],
    ["docker login -u me -p hunter2 ghcr.io", "hunter2"],
    ["ConvertTo-SecureString 'hunter2' -AsPlainText -Force", "hunter2"],
    // The value first, then the tool that takes it.
    ["echo hunter2 | vercel env add DB production", "hunter2"],
    ["printf '%s' 'hun ter2' | gh secret set NAME", "hun", "ter2"],
    ["gh secret set NAME --body hunter2", "hunter2"],
    ["gh secret set NAME <<< 'hunter2'", "hunter2"],
  ])("hides a value in a place that names it: %s", (command, ...values) => {
    const out = hideSecrets(command);
    expect(out).toContain(HIDDEN);
    for (const value of values) expect(out).not.toContain(value);
    // The hook and the ingest both run it.
    expect(hideSecrets(out)).toBe(out);
  });

  it.each([
    ["A=1 API_KEY=hunter2 tool run && next", `A=1 API_KEY=${HIDDEN} tool run && next`],
    [
      `curl -H "Authorization: Bearer ${long}" https://x`,
      `curl -H "Authorization: Bearer ${HIDDEN}" https://x`,
    ],
    [
      "psql postgresql://app:hunter2@db:5432/x -c 'select 1'",
      `psql postgresql://app:${HIDDEN}@db:5432/x -c 'select 1'`,
    ],
  ])("keeps the command around the value: %s", (command, want) => {
    expect(hideSecrets(command)).toBe(want);
  });

  it.each([
    "npm test -- --run",
    "cd ~/work/4kView/2dApp && ls C:/Users/Me/Code/2dView/App2",
    "echo '=== AUTHOR ===' && git log --format=%an",
    "git commit -m 'Checks PASS: Static and build pass (3m22s), tokens: input and output'",
    "npm view next-auth 5.0.0-beta.30",
    "tool -InputTokens 100 -OutputTokens 5",
    "TOKEN=$OTHER_TOKEN tool run",
    'curl -H "Authorization: Bearer $TOKEN" https://x',
    'curl -H "Authorization: Bearer ${TOKEN}" -H "X-Api-Key: $KEY" https://x',
    "psql postgresql://app:$PW@db:5432/x",
    "API_KEY=<your-api-key> tool run",
    "TOKEN=$(cat token.txt) tool run",
    "tool --password-stdin < pw.txt",
    "tool --token-file /run/secrets/token",
    "PWD=/work/app OLDPWD=/work tool run",
    "grep -rn 'token count' src",
    "git commit -m 'Ask for the password before saving'",
    "https://example.com:8080/a@b",
    "docker run -u 1000:1000 -p 8080:80 image",
    "cat src/lib/auth/tokens.ts",
    "node -e 'const maxTokens=4096'",
    `git show ${hex(40)}`,
    `printf ${"B".repeat(64)}`,
    `docker pull image@sha256:${hex(64)}`,
    "cat /tmp/0f1e2d3c-4b5a-4968-8776-a5b4c3d2e1f0/tasks/0f1e2d3c-4b5a-4968-8776-a5b4c3d2e1f0.txt",
    "npx vitest run tests/claim-release-heartbeat-checkpoint-note.test.ts src/lib/Operations2.ts",
  ])("leaves an ordinary command alone: %s", (command) => {
    expect(hideSecrets(command)).toBe(command);
  });

  it.each([
    "password token=secret: ://a:b eyJ ",
    "://a:",
    "token='",
    'token="\\',
    "a1B2c3D4e5F6g7H8",
    "echo a | ",
    "docker login ",
    "gh secret set ",
    "-----BEGIN PRIVATE KEY-----",
    "a-",
    "Cookie: ",
    "\\",
  ])("stays fast on a long command: %s", (piece) => {
    const start = performance.now();
    hideSecrets(piece.repeat(Math.ceil(500_000 / piece.length)));
    expect(performance.now() - start).toBeLessThan(2_000);
  });

  it("is applied before a record is cut, so half a secret is never kept", () => {
    const event = {
      eventType: "PostToolUse",
      sessionId: "s",
      tool: "Bash",
      command: `${"x ".repeat(2030)} API_KEY=${fill(100)}`,
    } as HookEvent;
    const record = buildRecord({ event, now: 0 });
    expect(record?.command).toContain(HIDDEN);
    expect(record?.command).not.toContain(fill(8));
  });

  it("covers everything a finding is recorded with, before it is cut", () => {
    const finding = {
      id: "entry",
      phase: "pre",
      level: "block-overridable",
      messages: { plain: `ran TOKEN=${fill(12)}`, prominent: "" },
    } as unknown as InterventionFinding;
    const [capture] = buildCaptures([finding], {
      sessionId: "s",
      command: `${"x ".repeat(90)}'${join("sk-", "ant-", fill(60))}'`,
      overriddenEntryIds: ["entry"],
      overrideReason: `it needs PASSWORD=${fill(12)}`,
    });
    expect(JSON.stringify(capture)).not.toContain(fill(8));
    expect(capture?.command).toContain(HIDDEN);
    expect(capture?.overrideReason).toBe(`it needs PASSWORD=${HIDDEN}`);
  });
});
