import { describe, expect, it } from "vitest";

import type { HookEvent } from "@/lib/hook/payload";
import { buildRecord } from "@/lib/hook/spool-record";
import { isBroadGitAdd } from "@/lib/interventions/builtins";
import { buildCaptures } from "@/lib/interventions/capture";
import {
  broadProcessKillCause,
  isMergeAttempt,
  isWorkRecordingCommand,
  suppressesCommitSigning,
} from "@/lib/interventions/commands";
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
    // Piped in from PowerShell, or with something in between.
    [`"sh0rtPw!9x" | gh secret set DB_PASSWORD`, "sh0rtPw"],
    [`'hunter2' | docker login -u me --password-stdin`, "hunter2"],
    [`echo hunter2 | tr -d '\\n' | gh secret set NAME`, "hunter2"],
    [`echo hunter2 > /run/secrets/db_password`, "hunter2"],
    // The name in brackets, or as an argument.
    ["os.environ['DB_PASSWORD']='Tr0ub4dor&3'", "Tr0ub4dor", "&3"],
    ["process.env['API_KEY']='hunter2'", "hunter2"],
    ["$headers['X-Api-Key'] = 'hunter2'", "hunter2"],
    ["$headers.Add('X-Api-Key','hunter2')", "hunter2"],
    ["[Environment]::SetEnvironmentVariable('API_KEY','hunter2','User')", "hunter2"],
    ["${env:API_KEY}='hunter2'", "hunter2"],
    ["Set-Item -Path env:DB_PASSWORD -Value hunter2", "hunter2"],
    ["os.getenv('DB_PASSWORD', 'correcthorse')", "correcthorse"],
    ["const token = process.env.TOKEN || 'hunter2'", "hunter2"],
    // One-word names.
    ["curl -H 'apikey: hunter2' x", "hunter2"],
    [
      "OPENAI_APIKEY=hunter2 MASTERKEY=hunter3 x --authkey hunter4",
      "hunter2",
      "hunter3",
      "hunter4",
    ],
    ["curl 'https://x/y?apikey=hunter2'", "hunter2"],
    // The flag beside it is not the password.
    ["mysql -h db -P 3306 -u root -pTr0ub4dor3 app", "Tr0ub4dor3"],
    ["mysqldump -h db -P 3306 -p'hunter2' db", "hunter2"],
    // Settings written to a file, one to a line.
    [
      `cat > .env <<EOF\nMAIL_PASSWORD=${appPassword}\nDB_PASSWORD=Xk9&hunter2\nEOF\nls`,
      "abcd",
      "mnop",
      "hunter2",
    ],
    [`printf "%s" "MAIL_PASSWORD=${appPassword}" > .env`, "abcd", "mnop"],
    ["curl -H 'X-Api-Key: Xk9&hunter2;more' https://x", "Xk9", "hunter2", "more"],
    ["curl -ubob:hunter2 https://x", "hunter2"],
    ["curl -su bob:hunter2 https://x", "hunter2"],
    ["curl -b 'session=hunter2' https://x", "hunter2"],
    ["curl -H 'Authorization: SSWS hunter2' https://x", "hunter2"],
    [`curl -H 'Cookie: a="hunter2"; b=hunter3' https://x`, "hunter2", "hunter3"],
    ["psql postgresql://bob:hunter2@db:${PORT}/x", "hunter2"],
    [`{"url":"postgresql:\\/\\/bob:hunter2@db\\/x"}`, "hunter2"],
    ["curl https://bob:hunter2@[::1]:80/x", "hunter2"],
    ["ConvertTo-SecureString -AsPlainText 'hunter2' -Force", "hunter2"],
    // A name in one field and its value in the next.
    ['{"name":"DB_PASSWORD","value":"hunter2"}', "hunter2"],
    ["- name: DB_PASSWORD\n  value: hunter2", "hunter2"],
    // Tools that keep secrets.
    ["fly secrets set DATABASE=hunter2", "hunter2"],
    ["doppler secrets set STRIPE hunter2", "hunter2"],
    ["kubectl create secret generic db --from-literal=conn=hunter2", "hunter2"],
    ["aws ssm put-parameter --name /db/password --value hunter2 --type SecureString", "hunter2"],
    ["gh secret set NAME <<EOF\nhunter2\nEOF", "hunter2"],
    ['gh secret set NAME -b"hunter2"', "hunter2"],
    // Letters only, or digits only.
    ["setx DB_PASSWORD correcthorse", "correcthorse"],
    [`psql -c "ALTER USER bob WITH PASSWORD 'correcthorse'"`, "correcthorse"],
    ["npm config set //registry.example.org/:_authToken correcthorse", "correcthorse"],
    ["tool --password \\\n  hunter2", "hunter2"],
    ["DB_PASS=483920 PASSWORD=12 x --pass 483920", "483920", "12"],
    ['API_KEY=1234567 x {"token":"123456"}', "1234567", "123456"],
    ["aws configure set aws_secret_access_key abcdefgh/ijkl/mnop", "abcdefgh", "mnop"],
    // Inside a command that another one runs.
    [`bash -lc "curl -u bob:hunter2 https://x"`, "hunter2"],
    [`wsl -- bash -c 'PASSWORD=hunter2 npm start'`, "hunter2"],
    // Started by another program.
    ["docker exec db mysql -uroot -phunter2 -e 'select 1'", "hunter2"],
    ["docker exec cache redis-cli -a hunter2 FLUSHALL", "hunter2"],
    ["kubectl exec db-0 -- mysql -uroot -phunter2 -e 'show tables'", "hunter2"],
    ["timeout 10 sshpass -p hunter2 ssh h", "hunter2"],
    ["wsl -d Ubuntu -- sshpass -p hunter2 ssh h", "hunter2"],
    ["if ! sshpass -p hunter2 ssh h; then x; fi", "hunter2"],
    // The flag and its value in one word.
    ["gh secret set DB_PASSWORD --body=hunter2", "hunter2"],
    ["gh -R o/r secret set DB --body hunter2", "hunter2"],
    ["aws ssm put-parameter --name /db/password --value=hunter2", "hunter2"],
    ["az keyvault secret set --vault-name v --name n --value=hunter2", "hunter2"],
    // Names run together.
    ["SSHPASS='hunter2' sshpass -e ssh h", "hunter2"],
    ["DBPASS=hunter2 PASSCODE=hunter3 CREDS=hunter4 x", "hunter2", "hunter3", "hunter4"],
    // A quote inside the value.
    ["DB_PASSWORD='hunt'\\''er2secret' npm start", "hunt", "er2secret"],
    ["$env:DB_PASSWORD = 'hunt''er2secret'; npm start", "hunt", "er2secret"],
    [`DB_PASSWORD='hunt'"er2" npm start`, "hunt", "er2"],
    // Read by whatever comes next.
    ["echo hunter2 | sudo -S systemctl restart x", "hunter2"],
    ['ssh h "echo hunter2 | sudo -S systemctl restart x"', "hunter2"],
    ["echo bob:hunter2 | chpasswd", "hunter2"],
    ["echo hunter2 | sudo -u bob -S ls", "hunter2"],
    [`echo "mail_password: ${appPassword}" >> c.yml`, "abcd", "mnop"],
    ['"hunter2" | ConvertTo-SecureString -AsPlainText -Force', "hunter2"],
    ["printf 'DB_PASSWORD=%s\\n' hunter2 >> .env", "hunter2"],
    ["http -a bob:hunter2 https://x", "hunter2"],
    ["curl -u hunter2: https://x", "hunter2"],
    // Cut before its closing line.
    [join("-----BEGIN ", "PRIVATE KEY-----\n", fill(64), "\n", fill(30)), fill(30)],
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
    // A script inside quotes goes on after the value.
    [
      "bash -c 'export TOKEN='\\''hunter2'\\'' && git add -A'",
      `bash -c 'export TOKEN='\\''${HIDDEN}'\\'' && git add -A'`,
    ],
    [
      `ssh h 'cd /srv && DB_PASSWORD='"'"'hunter2'"'"' npm start && git add -A'`,
      `ssh h 'cd /srv && DB_PASSWORD='"'"'${HIDDEN}'"'"' npm start && git add -A'`,
    ],
    [
      'ssh -o StrictHostKeyChecking=no -o ConnectTimeout=10 -i ~/.ssh/id user@host "TOKEN=hunter2 git add -A"',
      `ssh -o StrictHostKeyChecking=no -o ConnectTimeout=10 -i ~/.ssh/id user@host "TOKEN=${HIDDEN} git add -A"`,
    ],
    [
      'tmux send-keys "TOKEN=hunter2 ./deploy && git add -A" Enter',
      `tmux send-keys "TOKEN=${HIDDEN} ./deploy && git add -A" Enter`,
    ],
    [
      "docker exec -i c bash <<'EOF'\nexport TOKEN=hunter2; git add -A\nEOF",
      `docker exec -i c bash <<'EOF'\nexport TOKEN=${HIDDEN}; git add -A\nEOF`,
    ],
    // The name is inside the inner quotes too.
    [
      "ssh h 'curl -H '\\''Authorization: Bearer hunter2abc'\\'' https://x' && git add -A",
      `ssh h 'curl -H '\\''Authorization: Bearer ${HIDDEN}'\\'' https://x' && git add -A`,
    ],
    [
      `ssh h 'echo '"'"'TOKEN=hunter2'"'"' >> .env' && git add -A`,
      `ssh h 'echo '"'"'TOKEN=${HIDDEN}'"'"' >> .env' && git add -A`,
    ],
    ["TOKEN='hunt'\\''er2' x && git add -A", `TOKEN='${HIDDEN}' x && git add -A`],
    ["sshpass -p hunter2 ssh -p 2222 h", `sshpass -p ${HIDDEN} ssh -p 2222 h`],
    [`cat /work/data/${fill(32)}/notes.txt`, `cat /work/data/${HIDDEN}/notes.txt`],
  ])("keeps the command around the value: %s", (command, want) => {
    expect(hideSecrets(command)).toBe(want);
  });

  it.each([
    "npm test -- --run",
    "cd ~/work/Http2Server && ls C:/Users/Me/Code/Utf8Reader/App2",
    "git commit -m 'auth: bump to v2.1.0 and tidy the readme' && git push",
    'gh pr create --title "auth: rotate key2 on login" --body "Pass: 12 tests"',
    "docker run --name mongo -p 27017:27017 mongo && docker run --name mysql -p3306:3306 mysql",
    "npm run auth:migrate && BYPASS=1 rg hasSymbolToStringTagKinda src",
    "echo hello | npx playwright test --grep login",
    "gh issue create --label secret --body 'Say what changed' && ssh mongo-host -p 2222",
    "echo '=== AUTHOR ===' && git log --format=%an",
    "git commit -m 'Checks PASS: Static and build pass (3m22s), tokens: input and output'",
    "npm view next-auth 5.0.0-beta.30",
    "git push origin feat/auth-token-v2:main",
    'echo "hello world" | node scripts/count-tokens.js',
    "ssh user@login.example.com -p 2222",
    "unzip -p archive.zip file.txt",
    '{"input_tokens":12345678,"output_tokens":98765432}',
    "const token = getToken(user)",
    "docker run -u node:node image",
    'rg "PASSWORD=" .env && git add -A && git commit -m x',
    'grep -rn "password=\'" src; git merge feature',
    "grep -i cookie: headers.txt; git add -A",
    'grep -c "-----BEGIN PRIVATE KEY-----" k.pem; git add -A',
    'git commit -m "don\'t log the token" && git push',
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
    "ls snapshots/web-admin-orders-20260102030405-01J8Z3K5M7N9P1Q3R5S7T9V1W3.png",
    "curl http://localhost:3000/admin/orders/cm1a2b3c4d5e6f7g8h9i0j1k2",
    "npx vitest run tests/claim-release-heartbeat-checkpoint-note.test.ts src/lib/Operations2.ts",
  ])("leaves an ordinary command alone: %s", (command) => {
    expect(hideSecrets(command)).toBe(command);
  });

  // The server's guards read the filtered command, so nothing they look for
  // may disappear with a value.
  it("leaves every guard's answer as it was", () => {
    const names = [
      'rg "PASSWORD=" .env',
      'grep -rn "TOKEN=" .github',
      'grep -rn "password=\'" src',
      "grep -i cookie: headers.txt",
      'grep -c "-----BEGIN PRIVATE KEY-----" k.pem',
      "PASSWORD=hunter2 npm test",
      "PASSWORD='hunter2",
      "echo hunter2 | gh secret set NAME",
      `curl -H "Authorization: Bearer ${long}" https://x`,
      "echo it's a token: x",
      `bash -c "TOKEN=hunter2 npm test"`,
      "docker exec db mysql -phunter2",
      "echo hunter2 | sudo -S ls",
      "git commit -m 'auth: bump to v2'",
    ];
    const guarded = [
      "git add -A",
      "git merge feature",
      "gh pr merge 12 --squash",
      "git commit --no-gpg-sign -m x",
      "taskkill /IM node.exe /F",
      "Stop-Process -Id 11204",
      "ls",
    ];
    const guards = [
      isBroadGitAdd,
      isMergeAttempt,
      broadProcessKillCause,
      isWorkRecordingCommand,
      suppressesCommitSigning,
    ];
    for (const name of names) {
      for (const then of guarded) {
        for (const command of [`${name} && ${then}`, `${name}; ${then}`, `${name}\n${then}`]) {
          const filtered = hideSecrets(command);
          for (const guard of guards) {
            expect([filtered, guard(filtered)]).toEqual([filtered, guard(command)]);
          }
        }
        // The same, as a script another program runs.
        for (const command of [
          `ssh -o ConnectTimeout=10 -o BatchMode=yes -i ~/.ssh/id me@host "TOKEN=hunter2 x && ${then}"`,
          `bash -c 'TOKEN='\\''hunter2'\\'' x && ${then}'`,
          `ssh h 'curl -H '\\''X-Api-Key: hunter2'\\'' https://x' && ${then}`,
          `ssh h 'echo '\\''TOKEN=hunter2'\\'' >> .env' && ${then}`,
          `sh <<EOF\nTOKEN=hunter2 x\n${then}\nEOF`,
        ]) {
          const filtered = hideSecrets(command);
          for (const guard of guards) {
            expect([filtered, guard(filtered)]).toEqual([filtered, guard(command)]);
          }
        }
      }
    }
  });

  it("knows a random run of any common alphabet from ordinary names", () => {
    let seed = 7;
    const next = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
    const upper = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";
    const digits = "0123456789";
    for (const alphabet of [
      upper + upper.toLowerCase() + digits,
      upper + upper.toLowerCase() + digits + "-_",
      upper + upper.toLowerCase() + digits + "+/",
      upper.toLowerCase() + digits,
      upper + "234567",
      "0123456789abcdef",
    ]) {
      let missed = 0;
      for (let i = 0; i < 1000; i += 1) {
        const value = Array.from({ length: 32 }, () => alphabet[next(alphabet.length)]).join("");
        if (hideSecrets(`tool ${value} run`).includes(value)) missed += 1;
      }
      expect([alphabet.slice(-4), missed <= 50 ? "few" : missed]).toEqual([
        alphabet.slice(-4),
        "few",
      ]);
    }
  });

  it.each([
    "password token=secret: ://a:b eyJ ",
    "://a:",
    "token='",
    'token="\\',
    'token="',
    "a1B2c3D4e5F6g7H8",
    "-----BEGIN PRIVATE KEY-----\nAAAA\n\ncookie: a",
    "'\\''",
    "token='\"'\"'",
    "sudo -S ",
    "mysql ",
    "echo a | ",
    "docker login ",
    "gh secret set ",
    "gh secret set A b ",
    "-----BEGIN PRIVATE KEY-----",
    "a-",
    "Cookie: ",
    "\\",
    "key=",
    "token=<",
    "token=[",
    "token=$(",
    "eyJ",
    "<<<",
    "<<EOF\n",
    "pwd=/",
    "authorization:<",
    "secret_path=/a",
    "${a:-",
    "'\"",
    "curl -u ",
    "name:",
  ])("stays fast on a long command: %s", (piece) => {
    const text = piece.repeat(Math.ceil(500_000 / piece.length));
    const start = performance.now();
    hideSecrets(text);
    expect(performance.now() - start).toBeLessThan(3_000);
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
    const read = buildRecord({ event, now: 0, paths: ["https://app:hunter2@db/x"] });
    expect(read?.paths).toEqual([`https://app:${HIDDEN}@db/x`]);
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

    // A one-letter value grows when it is hidden. The ingest refuses the whole
    // batch for a field over its limit.
    const growing = "PASSWORD=x ".repeat(180);
    const [grown] = buildCaptures(
      [{ ...finding, messages: { plain: growing, prominent: "" } } as InterventionFinding],
      { sessionId: "s", overriddenEntryIds: ["entry"], overrideReason: growing.slice(0, 1000) },
    );
    expect(grown?.message).toHaveLength(2000);
    expect(grown?.overrideReason).toHaveLength(1000);
  });
});
