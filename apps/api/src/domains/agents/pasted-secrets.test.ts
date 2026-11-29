import { describe, it, expect } from 'vitest';
import { findPastedSecrets, redactPastedSecrets, PASTED_SECRET_MARKER as M } from './pasted-secrets';

// Every value below is fake: made up to have the shape of a real one. They are
// put together at runtime so secret scanners (GitHub push protection) do not
// take the source for a leak.
const fake = (...parts: string[]): string => parts.join('');
const FAKE = {
  anthropic: fake('sk-ant-', 'api03-FAKEFAKEFAKEFAKE0000000000000000-FAKE'),
  openai: fake('sk-', 'proj-FAKEondisk0000000000000000000000000000000000001'),
  openrouter: fake('sk-', 'or-v1-FAKE00000000000000000000000000000000000000000000000000000001'),
  ghp: fake('ghp_', 'FAKEfake0000000000000000000000000000'),
  githubPat: fake('github_pat_', '11FAKE0000000000000000_FAKEfakeFAKEfake0000000000'),
  slackBot: fake('xo', 'xb-', '0000000000-0000000000000-FAKEfakeFAKEfake'),
  slackUser: fake('xo', 'xp-', '0000000000-0000000000-FAKEfake'),
  aws: fake('AKIA', 'FAKEFAKE00000000'),
  google: fake('AIza', 'SyFAKE-fake_FAKEfake0000000000000000'),
  stripeLive: fake('sk_', 'live_', 'FAKE0000000000000000000000'),
  stripeTest: fake('sk_', 'test_', 'FAKE0000000000000000000000'),
  stripeRestricted: fake('rk_', 'live_', 'FAKE0000000000000000000000'),
  jwt: fake('eyJhbGciOiJIUzI1NiJ9', '.eyJzdWIiOiJmYWtlLXVzZXIifQ', '.FAKEsignatureFAKE0000'),
};

describe('pasted secrets: provider key formats', () => {
  for (const [name, value] of Object.entries(FAKE)) {
    it(`removes a ${name} key wherever it sits in the text`, () => {
      const text = `Here it is: ${value} – use it for the import.`;
      const out = redactPastedSecrets(text);
      expect(out).not.toContain(value);
      expect(out).toBe(`Here it is: ${M} – use it for the import.`);
    });
  }

  it('removes a key inside a shell command and in quotes', () => {
    const out = redactPastedSecrets(`export ANTHROPIC_API_KEY="${FAKE.anthropic}"\ncurl -H 'x-api-key: ${FAKE.anthropic}' https://api.example.com`);
    expect(out).not.toContain('FAKEFAKE');
    expect(out).toContain(`export ANTHROPIC_API_KEY="${M}"`);
  });

  it('removes a PEM private key block whole, or to the end when it was cut off', () => {
    const pem = '-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjEAAAAAFAKEFAKE\nFAKEFAKEFAKE==\n-----END OPENSSH PRIVATE KEY-----';
    expect(redactPastedSecrets(`Deploy key:\n${pem}\nThanks`)).toBe(`Deploy key:\n${M}\nThanks`);
    expect(redactPastedSecrets('key:\n-----BEGIN RSA PRIVATE KEY-----\nMIIEFAKE\nFAKE')).toBe(`key:\n${M}`);
    expect(redactPastedSecrets('-----BEGIN PGP PRIVATE KEY BLOCK-----\nFAKE\n-----END PGP PRIVATE KEY BLOCK-----')).toBe(M);
  });

  it('removes the token of an Authorization header and a bare bearer token', () => {
    expect(redactPastedSecrets('curl -H "Authorization: Bearer abc123FAKEtoken456def" https://x.test'))
      .toBe(`curl -H "Authorization: Bearer ${M}" https://x.test`);
    expect(redactPastedSecrets('Authorization: Basic ZmFrZTpGQUtFZmFrZQ=='))
      .toBe(`Authorization: Basic ${M}`);
    expect(redactPastedSecrets('send it with Bearer 9f8FAKEe7d6c5b4a3FAKE'))
      .toBe(`send it with Bearer ${M}`);
  });
});

describe('pasted secrets: passwords and labelled values', () => {
  const cases: [string, string][] = [
    ['password: hunter2', `password: ${M}`],
    ['Password: sunshine', `Password: ${M}`],
    ['**Password:** Qwerty!2024', `**Password:** ${M}`],
    ['пароль: Тест-2024!', `пароль: ${M}`],
    ['Пароль від адмінки: kotik2024', `Пароль від адмінки: ${M}`],
    ['логін admin, пароль — Fake-Pass-77', `логін admin, ${'пароль — '}${M}`],
    ['pwd=FakePwd99', `pwd=${M}`],
    ['DB_PASSWORD=fake-db-pass', `DB_PASSWORD=${M}`],
    ['"password": "fake-json-pw-1"', `"password": "${M}"`],
    ['the staging password is Fake#Pass42.', `the staging password is ${M}.`],
    ['its unlock PIN is 482916', `its unlock PIN is ${M}`],
    ['pin: 0000', `pin: ${M}`],
    ['STRIPE_SECRET_KEY=FAKEFAKEfake00000000000', `STRIPE_SECRET_KEY=${M}`],
    ['api key: 4f9FAKEa8c7FAKE6b5d4e3', `api key: ${M}`],
    ['aws_secret_access_key = FAKEfake0000000000000000FAKEfake00000000', `aws_secret_access_key = ${M}`],
    ['Tester: qa.age@example.com / Sandbox-Pw-0042', `Tester: qa.age@example.com / ${M}`],
  ];
  for (const [text, expected] of cases) {
    it(`"${text}"`, () => expect(redactPastedSecrets(text)).toBe(expected));
  }

  it('removes only the password from a url with user:password@', () => {
    expect(redactPastedSecrets('DATABASE_URL is postgres://app:FakePass99@db.internal:5432/app'))
      .toBe(`DATABASE_URL is postgres://app:${M}@db.internal:5432/app`);
    expect(redactPastedSecrets('clone https://x-access-token:FAKEtoken000@git.example.com/acme/app.git'))
      .toBe(`clone https://x-access-token:${M}@git.example.com/acme/app.git`);
  });

  it('removes each secret of a multi-line paste and leaves the rest', () => {
    const text = 'Staging:\nurl: https://staging.example.com\nlogin: admin\npassword: Fake-Staging-1\ntoken: FAKEfake0000000000000000aaaa';
    expect(redactPastedSecrets(text)).toBe(`Staging:\nurl: https://staging.example.com\nlogin: admin\npassword: ${M}\ntoken: ${M}`);
    expect(findPastedSecrets(text)).toHaveLength(2);
  });
});

describe('pasted secrets: ordinary text stays as it is', () => {
  const untouched = [
    'Fix ORD-12 and ORD-57 before the release.',
    'Run 01JWSGCONN000000000000000A again, see commit a2f9ed4 and 67fb91c1d2e3f4a5b6c7d8e9f0a1b2c3d4e5f6a7.',
    'Request id 3f2c1b7e-9a4d-4c2b-8f1e-6d5a4c3b2a10 failed.',
    'The password field must be at least 12 characters.',
    'Reset password: the user clicks the link in the email.',
    'a password: one card with both fields',
    'the password is wrong, ask Olena to reset it',
    'Пароль: потрібно скинути через адмінку',
    'password: ${DB_PASSWORD} in docker-compose, and password=<your password> in the docs',
    'password: string; token: string;',
    'Password: [redacted]',
    'password: ********',
    'The token: it expires after an hour.',
    'tokens used: 15000',
    'Use SECRET_STRIPE_TEST, not a pasted key: api_key=SECRET_STRIPE_TEST',
    'token: process.env.GITHUB_TOKEN',
    'PWD=/home/user/acme',
    `${fake('pk_', 'test_', 'FAKE0000000000000000')} is the publishable key, fine to share`,
    'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIBCiuNM7r471LeGa8Xh9zMiGRpjx/sppllB443jqfPFb ci@example.com',
    'Bearer authentication is configured in nginx.',
    'Authorization: Bearer $TOKEN',
    'Use sk-learn for the model.',
    'git clone https://github.com/acme/app.git and open https://user@example.com/x',
    'Email olena@example.com: she knows the plan.',
    'pin the dependency to 1.2.3, pin: latest',
    'Commit: 4b93382 fix: ORD-53 Codex runs keep their session',
    '![screenshot](/api/files/01JWSGFILE000000000000000A/shot.png)',
  ];
  for (const text of untouched) {
    it(`"${text}"`, () => {
      expect(findPastedSecrets(text)).toEqual([]);
      expect(redactPastedSecrets(text)).toBe(text);
    });
  }
});

describe('pasted secrets: quoted, multi-line and Markdown-labelled passwords', () => {
  const cases: [string, string][] = [
    ['password: "sunshine"', `password: "${M}"`],
    ["password: 'sunshine'", `password: '${M}'`],
    ['password: "Fake42 second half"', `password: "${M}"`],
    ['password:\nFake-Pass-77', `password:\n${M}`],
    ['**Password:**\nFake-Pass-77\nThanks', `**Password:**\n${M}\nThanks`],
    ['password:\n`Fake-Pass-77`', `password:\n\`${M}\``],
    ['`password`: `Fake-Pass-77`', `\`password\`: \`${M}\``],
    ['**password**: Fake-Pass-77', `**password**: ${M}`],
    ['__password__: Fake-Pass-77', `__password__: ${M}`],
    ['пароль Fake-Pass-77', `пароль ${M}`],
    ['Пароль від адмінки Fake-Pass-77', `Пароль від адмінки ${M}`],
    ['пароль від staging сайту kotik2024', `пароль від staging сайту ${M}`],
    ['логін-пароль: admin / Fake-Pass-77', `логін-пароль: admin / ${M}`],
    ['логін/пароль admin Fake-Pass-77', `логін/пароль admin ${M}`],
    ['логін-пароль admin:qwerty', `логін-пароль admin:${M}`],
    ['Password: **Fake-77**', `Password: **${M}**`],
  ];
  for (const [text, expected] of cases) {
    it(JSON.stringify(text), () => expect(redactPastedSecrets(text)).toBe(expected));
  }
});

describe('pasted secrets: an explicit label overrides the identifier exemption', () => {
  const hex = '0123456789abcdef0123456789abcdef';
  const uuid = '3f2c1b7e-9a4d-4c2b-8f1e-6d5a4c3b2a10';
  it('a hex key in an assignment, also inside an .env code fence', () => {
    expect(redactPastedSecrets(`API_KEY=${hex}`)).toBe(`API_KEY=${M}`);
    expect(redactPastedSecrets(`\`\`\`env\nAPP_ENV=staging\nAPI_KEY=${hex}\n\`\`\``)).toBe(`\`\`\`env\nAPP_ENV=staging\nAPI_KEY=${M}\n\`\`\``);
  });
  it('a uuid after a token label', () => {
    expect(redactPastedSecrets(`token: ${uuid}`)).toBe(`token: ${M}`);
    expect(redactPastedSecrets(`the access token is ${uuid}`)).toBe(`the access token is ${M}`);
  });
  it('a standalone sha or uuid in prose, or after a label with words in between, stays', () => {
    for (const text of [`Request id ${uuid} failed.`, `see ${hex}`, `token id for request: ${uuid}`, 'token: 01JWSGXK5N7Q0000000000000A']) {
      expect(redactPastedSecrets(text)).toBe(text);
    }
  });
});

describe('pasted secrets: placeholders are whole placeholders, not prefixes', () => {
  const removed: [string, string][] = [
    ['postgres://user:%40FakePass42@db/app', `postgres://user:${M}@db/app`],
    ['PASSWORD=REAL_PASSWORD_123', `PASSWORD=${M}`],
    ['password: $ecretPass1', `password: ${M}`],
    ['password: <Fake-Pass-77', `password: ${M}`],
    ['password=HELLO_WORLD', `password=${M}`],
  ];
  for (const [text, expected] of removed) {
    it(`removes ${JSON.stringify(text)}`, () => expect(redactPastedSecrets(text)).toBe(expected));
  }
  const kept = [
    'password: $DB_PASSWORD',
    'password: ${DB_PASSWORD:-postgres}',
    'password=<your password>',
    'password: %DB_PASSWORD%',
    'password: {{ secrets.DB_PASSWORD }}',
    'password: ***',
    'password: [redacted]',
    'password: [ask Olena]',
    'password: process.env.DB_PASSWORD',
    'token = os.environ["API_TOKEN"]',
    'password: DB_PASSWORD',
    'PASSWORD=SECRET_DB_PASSWORD',
    'use SECRET_STRIPE_TEST for the key',
    'postgres://user:${DB_PASSWORD}@db/app',
    'postgres://user:<password>@db/app',
  ];
  for (const text of kept) {
    it(`keeps ${JSON.stringify(text)}`, () => expect(redactPastedSecrets(text)).toBe(text));
  }
});

describe('pasted secrets: error messages, type expressions and prose about passwords stay', () => {
  const kept = [
    'password: invalid',
    'Password: incorrect, try again',
    'password: wrong',
    'token: expired',
    'password: required',
    'api key: missing',
    'Пароль: невірний',
    'пароль: неправильний',
    'password: string[]',
    'password: string | null',
    'password?: string;',
    'token: Promise<string>',
    'secret: Record<string, string>',
    'password: Optional[str] = None',
    'password: string; token: string | undefined;',
    'пароль від адмінки в 1Password',
    'пароль адміністратора змінено вчора',
    'пароль 12 символів',
    'пароль змінили 10.12.2024',
    'пароль 10.12.2024',
    'New password:\nRequirements',
  ];
  for (const text of kept) {
    it(JSON.stringify(text), () => expect(redactPastedSecrets(text)).toBe(text));
  }
});

describe('pasted secrets: a key split across lines', () => {
  it('takes the continuation with the key', () => {
    const [head, tail] = [FAKE.anthropic.slice(0, 24), FAKE.anthropic.slice(24)];
    expect(redactPastedSecrets(`key:\n${head}\n${tail}\nThanks`)).toBe(`key:\n${M}\nThanks`);
    const gh = FAKE.ghp;
    expect(redactPastedSecrets(`${gh.slice(0, 12)}\n${gh.slice(12)}`)).toBe(M);
  });
  it('leaves an ordinary next line', () => {
    expect(redactPastedSecrets(`${FAKE.ghp}\nThanks, Olena`)).toBe(`${M}\nThanks, Olena`);
    expect(redactPastedSecrets(`${FAKE.ghp}\nORD-12`)).toBe(`${M}\nORD-12`);
  });
});

describe('pasted secrets: query tokens in urls', () => {
  // Deliberate: a token in a query string is often a real credential (a share
  // link, a signed download), so it goes too.
  it('removes the token of a share link', () => {
    expect(redactPastedSecrets('https://example.com/share?token=Abc123def456ghi789'))
      .toBe(`https://example.com/share?token=${M}`);
    expect(redactPastedSecrets('https://x.test/a?api_key=FAKEfake00000000000&page=2'))
      .toBe(`https://x.test/a?api_key=${M}&page=2`);
  });
});

describe('pasted secrets: code where a value would be stays', () => {
  const kept = [
    'password: hashedPassword,',
    'const user = { email, password: hashedPassword };',
    'password: req.body.password',
    'password: z.string().min(8)',
    'password: { type: String, required: true }',
    'password: this.password',
    'this.password = hashed;',
    'this.password = password;',
    'password: Joi.string().required()',
    'password: faker.internet.password()',
    'password: [required, minLength(8)]',
    "password: ['', [required, minLength(8)]],",
    'const password = await bcrypt.hash(input, 10);',
  ];
  for (const text of kept) {
    it(`keeps ${JSON.stringify(text)}`, () => expect(redactPastedSecrets(text)).toBe(text));
  }
  it('a password in code is still a quoted string, and a bracket that closes nothing is punctuation', () => {
    expect(redactPastedSecrets('this.password = "Fake-Code-Pw-1";')).toBe(`this.password = "${M}";`);
    expect(redactPastedSecrets('(password: hunter2)')).toBe(`(password: ${M})`);
    expect(redactPastedSecrets('password: Fake(Pw)42.')).toBe(`password: ${M}.`);
  });
});

describe('pasted secrets: leaks closed', () => {
  // Provider-like values put together at runtime, so push protection does not take the source for a leak.
  const telegram = fake('12345', '6789:', 'AAFakeFakeFakeFakeFakeFakeFake00000');
  const sendgrid = fake('S', 'G.', 'FAKEfakeFAKEfake0000', '.', 'FAKEfakeFAKEfake0000FAKEfakeFAKEfake0000abc');
  const slackPath = fake('T00000000/', 'B00000000/', 'FAKEfakeFAKEfake00000000');
  const discordPath = fake('123456789012345678/', 'FAKEfakeFAKEfake0000FAKEfake');
  const cases: [string, string][] = [
    // Markdown credential tables: the column under a password header.
    [
      '| Service | Login | Password |\n|---|---|---|\n| Admin | admin | Fake-Pass-77 |\n| FTP | ftp | **Ftp-Pw-9** |\n\nAfter the table: Fake',
      `| Service | Login | Password |\n|---|---|---|\n| Admin | admin | ${M} |\n| FTP | ftp | **${M}** |\n\nAfter the table: Fake`,
    ],
    ['| Логін | Пароль |\n| --- | --- |\n| admin | Тест-2024! |', `| Логін | Пароль |\n| --- | --- |\n| admin | ${M} |`],
    ['| Pass |\n|:--|\n| `hunter22` |', `| Pass |\n|:--|\n| \`${M}\` |`],
    // Command lines.
    ['mysql --password=FakePw42 -u root', `mysql --password=${M} -u root`],
    ['mysql --password FakePw42 -u root', `mysql --password ${M} -u root`],
    ['mysql -u root -pFakePw42 app', `mysql -u root -p${M} app`],
    ['curl -u admin:FakePw42 https://x.test', `curl -u admin:${M} https://x.test`],
    ["sshpass -p 'FakePw42' ssh root@host", `sshpass -p '${M}' ssh root@host`],
    ['tool --db-password=hunter22', `tool --db-password=${M}`],
    // Credential labels without a password word.
    ['доступи: admin / Fake-Pass-77', `доступи: admin / ${M}`],
    ['доступи: admin / qwerty', `доступи: admin / ${M}`],
    ['creds: admin/FakePw42', `creds: admin/${M}`],
    ['credentials: admin:FakePw42', `credentials: admin:${M}`],
    ['login: admin pass: FakePw42', `login: admin pass: ${M}`],
    // Telegram bot tokens, labelled or not.
    [`bot token ${telegram}`, `bot token ${M}`],
    [`TELEGRAM_BOT_TOKEN=${telegram}`, `TELEGRAM_BOT_TOKEN=${M}`],
    [`use ${telegram} for the bot`, `use ${M} for the bot`],
    // Short labels.
    ['pw: FakePw42', `pw: ${M}`],
    ['pass: FakePw42', `pass: ${M}`],
    ['passcode: 482916', `passcode: ${M}`],
    ['пін-код 4821', `пін-код ${M}`],
    // Webhook urls and SendGrid keys.
    [`notify https://hooks.slack.com/services/${slackPath} on deploy`, `notify https://hooks.slack.com/services/${M} on deploy`],
    [`https://discord.com/api/webhooks/${discordPath}`, `https://discord.com/api/webhooks/${M}`],
    [`SENDGRID_API_KEY=${sendgrid}`, `SENDGRID_API_KEY=${M}`],
    [`key ${sendgrid} for mail`, `key ${M} for mail`],
    // A remark and a longer label before the colon.
    ['password (prod): FakePw42', `password (prod): ${M}`],
    ['password for the prod database: FakePw42', `password for the prod database: ${M}`],
    // An email in a Ukrainian line is where to log in; the password after it goes.
    ['пароль від пошти olena@kdn.agency Qwerty!23', `пароль від пошти olena@kdn.agency ${M}`],
    ['пароль olena@kdn.agency Qwerty!23', `пароль olena@kdn.agency ${M}`],
  ];
  for (const [text, expected] of cases) {
    it(JSON.stringify(text), () => expect(redactPastedSecrets(text)).toBe(expected));
  }
});

describe('pasted secrets: a password policy is not a password (ORD-74)', () => {
  for (const text of [
    'Password policy: 12-character minimum',
    'password: 8-64 characters',
    'Password length: 12 chars max',
    'password: 16 characters long',
  ]) {
    it(`keeps "${text}"`, () => expect(redactPastedSecrets(text)).toBe(text));
  }

  it('still removes a number that is the password, and a value that only starts with digits', () => {
    expect(redactPastedSecrets('password: 482913')).toBe(`password: ${M}`);
    expect(redactPastedSecrets('password: 12-Fake-Pass')).toBe(`password: ${M}`);
  });
});

describe('pasted secrets: small false positives', () => {
  const kept = [
    'password: ORD-57',
    'db_password: !vault |',
    'Password: !Ref DbPassword',
    'password: ENC[AES256_GCM,data:abcd,iv:xyz=,tag:t==,type:str]',
    'Пароль: обов’язковий',
    'Пароль: обовʼязковий',
    'Password manager — v2.0-beta',
    'user@example.com / ORD-1234567',
    'Pass: 125',
    'Pass: everything works',
    'credentials: read/write',
    'mysql -u root -p app',
    'curl -u "$USER:$PASS" https://x.test',
    'use the --password flag, or docker login --password-stdin',
    'пін-код 4 цифри',
    '| Login | Notes |\n|---|---|\n| admin | Fake-Pass-77 is in the vault |',
    '| Password |\n|---|\n| [redacted] |\n| ******** |\n| required |',
  ];
  for (const text of kept) {
    it(`keeps ${JSON.stringify(text)}`, () => expect(redactPastedSecrets(text)).toBe(text));
  }
});

/**
 * Adversarial input for every family of rules: the label or prefix each rule
 * starts from, followed by text built to make a regex backtrack (repeated
 * delimiters, alternating separators, long runs of label-like text). Each
 * text is 2–50 KB; a rule that is not linear blows the budget by orders of
 * magnitude (the old type-annotation regex took 16 s on 150 characters).
 * The limits are about four times what a laptop needs, so a slow shared CI
 * runner passes while a super-linear rule still fails by far.
 */
describe('pasted secrets: bounded work', () => {
  const families = [
    'password: ', 'password ', 'DB_PASSWORD=', 'token: ', 'api key is ', '**Password:** ', 'password (prod): ',
    'пароль від ', 'пароль ', 'логін-пароль: ', 'доступи: ', 'пін-код ',
    'olena@example.com / ', 'postgres://', 'Authorization: Bearer ', 'Bearer ', 'https://x.test/a?token=',
    'sk-ant-', 'ghp_', 'SG.', '123456789:', 'hooks.slack.com/services/', 'eyJhbGciOi.eyJzdWIi.',
    '-----BEGIN RSA PRIVATE KEY-----\n', '| Login | Password |\n|---|---|\n| ', 'mysql -u root ', 'curl -u ', 'sshpass ', '--password ',
  ];
  const generators: ((n: number) => string)[] = [
    (n) => 'a<b>|'.repeat(n / 5),
    (n) => '<'.repeat(n),
    (n) => '[]'.repeat(n / 2),
    (n) => '[a|'.repeat(n / 3),
    (n) => 'a|'.repeat(n / 2),
    (n) => ' \t'.repeat(n / 2) + '!',
    (n) => 'a_'.repeat(n / 2),
    (n) => 'a-'.repeat(n / 2),
    (n) => 'a.'.repeat(n / 2) + '1',
    (n) => 'a@'.repeat(n / 2),
    (n) => 'a:'.repeat(n / 2),
    (n) => '/a'.repeat(n / 2),
    (n) => ').'.repeat(n / 2),
    (n) => 'password '.repeat(n / 9),
    (n) => 'password: '.repeat(n / 10),
    (n) => 'пароль від '.repeat(n / 11),
    (n) => '**'.repeat(n / 2),
    (n) => '"\''.repeat(n / 2),
    (n) => 'x'.repeat(n),
    (n) => 'password:\n'.repeat(n / 10),
    (n) => '| a '.repeat(n / 4),
    (n) => '|---'.repeat(n / 4) + '\n',
    (n) => 'mysql -p '.repeat(n / 9),
    (n) => 'a/b:c,d '.repeat(n / 8),
    (n) => 'secret_'.repeat(n / 7),
    (n) => '0'.repeat(n),
    (n) => 'eyJa.'.repeat(n / 5),
    (n) => 'sk-'.repeat(n / 3),
  ];
  const sizes = [2_000, 10_000, 50_000];

  it('stays linear on adversarial input for every family of rules', () => {
    let total = 0;
    let slowest = { ms: 0, family: '', generator: -1, size: 0 };
    families.forEach((family, f) => {
      generators.forEach((gen, g) => {
        const size = sizes[(f + g) % sizes.length]!;
        const text = (family + gen(size)).slice(0, size);
        const t0 = performance.now();
        redactPastedSecrets(text);
        const ms = performance.now() - t0;
        total += ms;
        if (ms > slowest.ms) slowest = { ms, family, generator: g, size };
      });
    });
    expect(total, `slowest: ${JSON.stringify(slowest)}`).toBeLessThan(8_000);
    expect(slowest.ms, `slowest: ${JSON.stringify(slowest)}`).toBeLessThan(1_000);
  });

  it('the type-annotation case that took 16 s is instant', () => {
    const t0 = performance.now();
    expect(redactPastedSecrets(`password: ${'a<b>|'.repeat(27)}a<b>!`)).toBe(`password: ${M}`);
    expect(redactPastedSecrets(`password: ${'a<b>|'.repeat(5000)}a<b>!`)).not.toBe('');
    expect(performance.now() - t0).toBeLessThan(200);
  });

  it('handles 200 KB of label-heavy text quickly', () => {
    const parts = [
      'password: x '.repeat(5000),
      'token=abc '.repeat(5000),
      `${'a'.repeat(50_000)}`,
      'password:\n'.repeat(5000),
      'пароль '.repeat(5000),
      `${FAKE.ghp}\n`.repeat(500),
    ];
    const text = parts.join('\n').slice(0, 200_000);
    const t0 = performance.now();
    redactPastedSecrets(text);
    expect(performance.now() - t0).toBeLessThan(2_000);
  });
  it('is idempotent on its own marker', () => {
    expect(redactPastedSecrets(`password: ${M}`)).toBe(`password: ${M}`);
  });
});

describe('pasted secrets: a split-key head does not take the .env lines after it', () => {
  const kept = [
    'AWS_ACCESS_KEY_ID=AKIA\nAWS_SECRET_ACCESS_KEY=\nAWS_REGION=eu-central-1',
    'GITHUB_TOKEN=ghp_your_token_here\nNODE_ENV=development',
    'NPM_TOKEN=npm_\nREGISTRY=https://registry.npmjs.org',
  ];
  for (const text of kept) {
    it(`keeps ${JSON.stringify(text)}`, () => expect(redactPastedSecrets(text)).toBe(text));
  }
  it('a whole key stops at the next NAME= line', () => {
    expect(redactPastedSecrets(`AWS_ACCESS_KEY_ID=${FAKE.aws}\nAWS_SECRET_ACCESS_KEY=\nAWS_REGION=eu-central-1`))
      .toBe(`AWS_ACCESS_KEY_ID=${M}\nAWS_SECRET_ACCESS_KEY=\nAWS_REGION=eu-central-1`);
    expect(redactPastedSecrets(`${FAKE.ghp.slice(0, 12)}\n${FAKE.ghp.slice(12)}\nNODE_ENV=development`))
      .toBe(`${M}\nNODE_ENV=development`);
  });
  it('a continuation may end in base64 padding', () => {
    expect(redactPastedSecrets(`${FAKE.anthropic.slice(0, 24)}\nQUJDREVGR0hJSktMTU5PUA==\nThanks`)).toBe(`${M}\nThanks`);
  });
});

describe('pasted secrets: a PEM BEGIN without a key after it is text', () => {
  const kept = [
    'Support keys that start with -----BEGIN OPENSSH PRIVATE KEY-----, add support\nfor ed25519 too.\nAnd the rest of the spec.',
    'Parse files that start with\n-----BEGIN OPENSSH PRIVATE KEY-----\nand show an error for any other header.',
  ];
  for (const text of kept) {
    it(`keeps ${JSON.stringify(text)}`, () => expect(redactPastedSecrets(text)).toBe(text));
  }
  it('a block cut off before its END stops at its last key line', () => {
    expect(redactPastedSecrets('key:\n-----BEGIN RSA PRIVATE KEY-----\nMIIEFAKEFAKE\nFAKEFAKE==\n\nThe rest of the spec stays.'))
      .toBe(`key:\n${M}\n\nThe rest of the spec stays.`);
  });
  it('an encrypted block with its headers goes whole', () => {
    const pem = '-----BEGIN RSA PRIVATE KEY-----\nProc-Type: 4,ENCRYPTED\nDEK-Info: AES-128-CBC,FAKE\n\nMIIEFAKE\n-----END RSA PRIVATE KEY-----';
    expect(redactPastedSecrets(`${pem}\nThanks`)).toBe(`${M}\nThanks`);
  });
});

describe('pasted secrets: GitHub Actions expressions, subscripts and other code stay', () => {
  const kept = [
    'password: ${{ secrets.DB_PASSWORD }}',
    'env:\n  DB_PASSWORD: ${{ secrets.DB_PASSWORD }}\n  API_TOKEN: ${{ secrets.API_TOKEN }}',
    'password = request.form["password"]',
    "password = data['password']",
    "password = $_POST['password']",
    'let password = std::env::var("PASSWORD")',
    "Authorization: Basic ${btoa(user + ':' + pass)}",
    'password: ${user.password}',
    'password: PasswordHash',
    '| Login | Password |\n|---|---|\n| admin | see 1Password |',
    '| Login | Password |\n|---|---|\n| admin | Bitwarden |',
  ];
  for (const text of kept) {
    it(`keeps ${JSON.stringify(text)}`, () => expect(redactPastedSecrets(text)).toBe(text));
  }
  it('the values next to them still go', () => {
    expect(redactPastedSecrets('| Login | Password |\n|---|---|\n| admin | see 1Password |\n| ftp | Ftp-Pw-9 |'))
      .toBe(`| Login | Password |\n|---|---|\n| admin | see 1Password |\n| ftp | ${M} |`);
    expect(redactPastedSecrets('Authorization: Basic ZmFrZTpGQUtFZmFrZQ==')).toBe(`Authorization: Basic ${M}`);
    expect(redactPastedSecrets('password: Sunshine2024')).toBe(`password: ${M}`);
  });
});

describe('pasted secrets: a line longer than the cap', () => {
  const long = 'lorem ipsum '.repeat(400);
  it('still loses its provider keys', () => {
    expect(redactPastedSecrets(`${long}${FAKE.ghp} ${long}`)).toBe(`${long}${M} ${long}`);
  });
  it('does not stop the rules on the lines around it', () => {
    expect(redactPastedSecrets(`password: Fake-Pass-77\n${long}\npassword:\nFake-Pass-78`))
      .toBe(`password: ${M}\n${long}\npassword:\n${M}`);
  });
});

/**
 * Runs of every character that a quantifier in the module takes, after every
 * label. A quadratic rule passes the 2–50 KB test above when its constant is
 * small (`password a___…y` took 250 ms at 20 KB and 16 s at 156 KB), so these
 * also run at 1 MB against a total budget.
 */
describe('pasted secrets: bounded work on runs of quantified characters', () => {
  const RUN_CHARS = ['_', '|', '-', '.', '@', '/', '"', "'", '`', ' ', '\t', 'a', 'Z', '0', 'я', ':', '=', '*', '(', '<', '['];
  const LABELS = [
    'password', 'Password', 'DB_PASSWORD', 'db-pass', 'pw', 'pass', 'passcode', 'pin', 'PIN-code', 'пароль', 'пін-код',
    'token', 'api key', 'API_KEY', 'secret', 'client secret', 'SECRET_X', 'ключ', 'токен', 'access token',
    'creds', 'доступи', 'логін-пароль', '--password', '--api-token', 'mysql -u root -p', 'sshpass -p', 'curl -u',
    'Authorization: Basic', 'Bearer', 'olena@example.com /', 'postgres://u', '?token=', 'sk-ant-', 'ghp_', 'AKIA',
    '-----BEGIN RSA PRIVATE KEY-----\n', '| Password |\n|---|\n|',
  ];
  const shapes: ((label: string, c: string, n: number) => string)[] = [
    (label, c, n) => `${label} a${c.repeat(n)}y`,
    (label, c, n) => `${label}${c.repeat(n)}:`,
    (label, c, n) => `${label}: ${c.repeat(n)}`,
    (label, c, n) => `${label} ${`a${c}`.repeat(n / 2)}=`,
    (label, c, n) => `${label}${c}`.repeat(Math.ceil(n / (label.length + 1))),
  ];

  it('stays linear for every label, character and shape', () => {
    let total = 0;
    let slowest = { ms: 0, label: '', c: '', shape: -1, size: 0 };
    LABELS.forEach((label, l) => {
      RUN_CHARS.forEach((c, ci) => {
        shapes.forEach((shape, s) => {
          // Under the line cap every rule reads the line; over it, the provider-key rules.
          const size = (l + ci + s) % 2 ? 3_900 : 20_000;
          const text = shape(label, c, size).slice(0, size + label.length + 2);
          const t0 = performance.now();
          redactPastedSecrets(text);
          const ms = performance.now() - t0;
          total += ms;
          if (ms > slowest.ms) slowest = { ms, label, c, shape: s, size };
        });
      });
    });
    expect(slowest.ms, `slowest: ${JSON.stringify(slowest)}`).toBeLessThan(400);
    expect(total, `slowest: ${JSON.stringify(slowest)}`).toBeLessThan(12_000);
  });

  it('handles 1 MB inputs within a total budget', () => {
    const MB = 1_000_000;
    const lines = (make: (i: number) => string): string => {
      let out = '';
      for (let i = 0; out.length < MB; i++) out += `${make(i)}\n`;
      return out;
    };
    const cases: [string, string][] = [
      // Lines just under the cap, so every rule reads each of them.
      ...RUN_CHARS.map((c): [string, string] => [
        `lines of ${JSON.stringify(c)} runs after labels`,
        lines((i) => shapes[i % shapes.length]!(LABELS[i % LABELS.length]!, c, 3_900).slice(0, 4_000)),
      ]),
      // One line far over the cap.
      ...RUN_CHARS.map((c): [string, string] => [`one line of ${JSON.stringify(c)}`, `password a${c.repeat(MB)}y`]),
      // A header as wide as the cap over a megabyte of short rows.
      ['wide table, short rows', `${'| Password '.repeat(370)}|\n${'|---'.repeat(370)}|\n${'| x |\n'.repeat(MB / 6)}`],
      ['table of password columns', `${'|pw'.repeat(1_300)}\n${'|-'.repeat(1_300)}\n${'|\n'.repeat(MB / 2)}`],
      ['label-heavy prose', lines((i) => `${LABELS[i % LABELS.length]}: value-${i} for the ${'prod '.repeat(i % 7)}db`)],
      ['PEM BEGIN lines', lines((i) => (i % 2 ? '-----BEGIN RSA PRIVATE KEY-----' : 'MIIEFAKE'))],
      ['split-key heads', lines((i) => (i % 3 ? 'AKIAFAKEFAKE00000000' : 'ABCDEFGH_ijkl0123'))],
    ];
    let total = 0;
    const timings: Record<string, number> = {};
    for (const [name, text] of cases) {
      const t0 = performance.now();
      redactPastedSecrets(text);
      const ms = performance.now() - t0;
      timings[name] = Math.round(ms);
      total += ms;
    }
    const slowest = Object.entries(timings).sort((a, b) => b[1] - a[1]).slice(0, 3);
    expect(Math.max(...Object.values(timings)), `slowest: ${JSON.stringify(slowest)}`).toBeLessThan(2_000);
    expect(total, `slowest: ${JSON.stringify(slowest)}`).toBeLessThan(20_000);
  });
});
